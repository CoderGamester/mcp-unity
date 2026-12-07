import * as z from 'zod';
import { promises as fs } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { Logger } from '../utils/logger.js';
import { McpUnity } from '../unity/mcpUnity.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpUnityError, ErrorType } from '../utils/errors.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const MESHY_API_BASE_URL = 'https://api.meshy.ai/openapi';
const MESHY_USER_AGENT = `mcp-unity/${createRequire(import.meta.url)('../../package.json').version}`;
const API_REQUEST_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const POLL_INTERVAL_MS = 5000;
const DEFAULT_ASSET_FOLDER = 'Assets/Meshy';

const TASK_ENDPOINTS = {
  'text-to-3d': { create: '/v2/text-to-3d', get: (id: string) => `/v2/tasks/${id}` },
  'image-to-3d': { create: '/v1/image-to-3d', get: (id: string) => `/v1/image-to-3d/${id}` }
} as const;

type MeshyTaskType = keyof typeof TASK_ENDPOINTS;

const generateToolName = 'meshy_generate_model';
const generateToolDescription =
  'Starts a Meshy text-to-3D or image-to-3D generation task and returns its task id. ' +
  'Requires MESHY_API_KEY in the MCP server environment. Generation takes a few minutes; ' +
  'call meshy_import_model with the returned taskId and taskType to import the model into the project.';
const generateParamsSchema = z.object({
  prompt: z.string().max(800).optional().describe('Text describing the model to generate (up to 800 characters). Use this or imageUrl.'),
  imageUrl: z.string().optional().describe('Public image URL or base64 data URI (JPG, PNG or WebP) to turn into a 3D model. Use this or prompt.'),
  texture: z.boolean().default(true).describe('Whether to generate textures (true) or only the untextured mesh (false)')
});

const importToolName = 'meshy_import_model';
const importToolDescription =
  'Waits for a Meshy generation task, downloads the finished model as FBX into the Unity project and refreshes the AssetDatabase. ' +
  'If the task is still running when waitSeconds runs out, returns its progress; call again with the same taskId. ' +
  'Use add_asset_to_scene with the returned asset path to place the model in the scene.';
const importParamsSchema = z.object({
  taskId: z.string().describe('The task id returned by meshy_generate_model'),
  taskType: z.enum(['text-to-3d', 'image-to-3d']).describe('The taskType returned by meshy_generate_model'),
  assetPath: z.string().optional().describe(`Project-relative .fbx path to save the model to (defaults to "${DEFAULT_ASSET_FOLDER}/<taskId>.fbx")`),
  waitSeconds: z.number().int().min(0).max(300).default(45).describe('How long to wait for the task to finish before returning its progress')
});

/**
 * Registers the Meshy generation tool with the MCP server
 *
 * @param server The MCP server instance to register with
 * @param logger The logger instance for diagnostic information
 */
export function registerMeshyGenerateModelTool(server: McpServer, logger: Logger) {
  logger.info(`Registering tool: ${generateToolName}`);

  server.tool(
    generateToolName,
    generateToolDescription,
    generateParamsSchema.shape,
    async (params: any) => {
      try {
        logger.info(`Executing tool: ${generateToolName}`, params);
        const result = await generateToolHandler(params);
        logger.info(`Tool execution successful: ${generateToolName}`);
        return result;
      } catch (error) {
        logger.error(`Tool execution failed: ${generateToolName}`, error);
        throw error;
      }
    }
  );
}

/**
 * Registers the Meshy import tool with the MCP server
 *
 * @param server The MCP server instance to register with
 * @param mcpUnity The McpUnity instance to communicate with Unity
 * @param logger The logger instance for diagnostic information
 */
export function registerMeshyImportModelTool(server: McpServer, mcpUnity: McpUnity, logger: Logger) {
  logger.info(`Registering tool: ${importToolName}`);

  server.tool(
    importToolName,
    importToolDescription,
    importParamsSchema.shape,
    async (params: any) => {
      try {
        logger.info(`Executing tool: ${importToolName}`, params);
        const result = await importToolHandler(mcpUnity, params);
        logger.info(`Tool execution successful: ${importToolName}`);
        return result;
      } catch (error) {
        logger.error(`Tool execution failed: ${importToolName}`, error);
        throw error;
      }
    }
  );
}

async function generateToolHandler(params: any): Promise<CallToolResult> {
  const { prompt, imageUrl } = params;
  const texture = params.texture ?? true;

  if (!prompt === !imageUrl) {
    throw new McpUnityError(ErrorType.VALIDATION, "Provide exactly one of 'prompt' or 'imageUrl'");
  }

  const taskType: MeshyTaskType = prompt ? 'text-to-3d' : 'image-to-3d';
  const body = prompt
    ? { prompt, ai_model: 'latest', should_texture: texture, target_formats: ['fbx'] }
    : { image_url: imageUrl, ai_model: 'latest', should_texture: texture, target_formats: ['fbx'] };

  const response = await meshyRequest('POST', TASK_ENDPOINTS[taskType].create, body);
  const taskId = response.id ?? response.result;
  if (typeof taskId !== 'string' || !taskId) {
    throw new McpUnityError(ErrorType.TOOL_EXECUTION, 'Meshy did not return a task id');
  }

  return {
    content: [{
      type: 'text',
      text: `Started Meshy ${taskType} task ${taskId}. Call ${importToolName} with taskId "${taskId}" and taskType "${taskType}" to import the model when it is ready.`
    }],
    data: { taskId, taskType }
  };
}

async function importToolHandler(mcpUnity: McpUnity, params: any): Promise<CallToolResult> {
  const { taskId, taskType } = params;
  const waitSeconds = params.waitSeconds ?? 45;
  if (!(taskType in TASK_ENDPOINTS)) {
    throw new McpUnityError(ErrorType.VALIDATION, `Unsupported taskType: ${taskType}`);
  }

  const projectPath = mcpUnity.unityProjectPath;
  if (!projectPath) {
    throw new McpUnityError(
      ErrorType.VALIDATION,
      'The Unity project folder is unknown. Set MCP_UNITY_SETTINGS_PATH to the project\'s ProjectSettings/McpUnitySettings.json, ' +
      'and run the MCP server on the same machine as the Unity Editor.'
    );
  }

  const assetPath = (params.assetPath ?? `${DEFAULT_ASSET_FOLDER}/${taskId}.fbx`).replace(/\\/g, '/');
  const assetsRoot = path.resolve(projectPath, 'Assets');
  const filePath = path.resolve(projectPath, assetPath);
  if (!filePath.startsWith(assetsRoot + path.sep) || path.extname(filePath).toLowerCase() !== '.fbx') {
    throw new McpUnityError(ErrorType.VALIDATION, `assetPath must be an .fbx path inside the Assets folder: ${assetPath}`);
  }

  const deadline = Date.now() + waitSeconds * 1000;
  let task = await meshyRequest('GET', TASK_ENDPOINTS[taskType as MeshyTaskType].get(taskId));
  while ((task.status === 'PENDING' || task.status === 'IN_PROGRESS') && Date.now() + POLL_INTERVAL_MS <= deadline) {
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    task = await meshyRequest('GET', TASK_ENDPOINTS[taskType as MeshyTaskType].get(taskId));
  }

  if (task.status === 'PENDING' || task.status === 'IN_PROGRESS') {
    return {
      content: [{
        type: 'text',
        text: `Meshy task ${taskId} is ${task.status} (${task.progress ?? 0}% done). Call ${importToolName} again to keep waiting.`
      }],
      data: { taskId, status: task.status, progress: task.progress ?? 0 }
    };
  }

  if (task.status !== 'SUCCEEDED') {
    throw new McpUnityError(
      ErrorType.TOOL_EXECUTION,
      `Meshy task ${taskId} ended with status ${task.status}: ${task.task_error?.message || 'no error message'}`
    );
  }

  const modelUrl = (task.output?.model_urls ?? task.model_urls)?.fbx;
  if (!modelUrl) {
    throw new McpUnityError(ErrorType.TOOL_EXECUTION, `Meshy task ${taskId} has no FBX model to download`);
  }

  const download = await fetch(modelUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!download.ok) {
    throw new McpUnityError(ErrorType.TOOL_EXECUTION, `Failed to download the Meshy model (HTTP ${download.status})`);
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.from(await download.arrayBuffer()));

  const refresh = await mcpUnity.sendRequest({
    method: 'execute_menu_item',
    params: { menuPath: 'Assets/Refresh' }
  });
  if (!refresh.success) {
    throw new McpUnityError(
      ErrorType.TOOL_EXECUTION,
      `Saved the model to ${assetPath}, but refreshing the AssetDatabase failed: ${refresh.message || 'unknown error'}`
    );
  }

  return {
    content: [{
      type: 'text',
      text: `Imported Meshy model to ${assetPath}. Use add_asset_to_scene with assetPath "${assetPath}" to place it in the scene.`
    }],
    data: { taskId, status: task.status, assetPath }
  };
}

async function meshyRequest(method: 'GET' | 'POST', endpoint: string, body?: unknown): Promise<any> {
  const apiKey = process.env.MESHY_API_KEY?.trim();
  if (!apiKey) {
    throw new McpUnityError(
      ErrorType.VALIDATION,
      'MESHY_API_KEY is not set. Add it to the env of the mcp-unity server in your MCP client configuration (get a key at https://www.meshy.ai/api).'
    );
  }

  const response = await fetch(`${MESHY_API_BASE_URL}${endpoint}`, {
    method,
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': MESHY_USER_AGENT
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS)
  });

  const text = await response.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }

  if (!response.ok) {
    throw new McpUnityError(
      ErrorType.TOOL_EXECUTION,
      `Meshy API request failed (HTTP ${response.status}): ${json.message || response.statusText}`
    );
  }

  return json;
}
