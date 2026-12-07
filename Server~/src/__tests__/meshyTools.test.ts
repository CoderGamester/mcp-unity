import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { McpUnityError } from '../utils/errors.js';
import { registerMeshyGenerateModelTool, registerMeshyImportModelTool } from '../tools/meshyTools.js';

const mockSendRequest = jest.fn<(request: any) => Promise<any>>();
const mockLogger = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockServerTool = jest.fn();
const mockServer = { tool: mockServerTool };
const mockFetch = jest.fn<typeof fetch>();
const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function getHandler(): (params: any) => Promise<any> {
  return mockServerTool.mock.calls[0][3] as (params: any) => Promise<any>;
}

describe('Meshy Tools', () => {
  let projectPath: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    globalThis.fetch = mockFetch;
    process.env.MESHY_API_KEY = 'test-key';
    projectPath = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-unity-meshy-'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    delete process.env.MESHY_API_KEY;
    await fs.rm(projectPath, { recursive: true, force: true });
  });

  describe('meshy_generate_model', () => {
    it('starts a text-to-3d task with the latest model', async () => {
      registerMeshyGenerateModelTool(mockServer as any, mockLogger as any);
      mockFetch.mockResolvedValue(jsonResponse({ result: 'task-1' }));

      const result = await getHandler()({ prompt: 'a wooden chest', texture: true });

      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.meshy.ai/openapi/v2/text-to-3d');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer test-key');
      expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/^mcp-unity\/\d+\.\d+\.\d+/);
      expect(JSON.parse(init.body as string)).toEqual({
        prompt: 'a wooden chest',
        ai_model: 'latest',
        should_texture: true,
        target_formats: ['fbx']
      });
      expect(result.data).toEqual({ taskId: 'task-1', taskType: 'text-to-3d' });
    });

    it('starts an image-to-3d task when imageUrl is given', async () => {
      registerMeshyGenerateModelTool(mockServer as any, mockLogger as any);
      mockFetch.mockResolvedValue(jsonResponse({ result: 'task-2' }));

      const result = await getHandler()({ imageUrl: 'https://example.com/chest.png', texture: false });

      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.meshy.ai/openapi/v1/image-to-3d');
      expect(JSON.parse(init.body as string)).toEqual({
        image_url: 'https://example.com/chest.png',
        ai_model: 'latest',
        should_texture: false,
        target_formats: ['fbx']
      });
      expect(result.data).toEqual({ taskId: 'task-2', taskType: 'image-to-3d' });
    });

    it('requires exactly one of prompt or imageUrl', async () => {
      registerMeshyGenerateModelTool(mockServer as any, mockLogger as any);

      await expect(getHandler()({})).rejects.toThrow(McpUnityError);
      await expect(getHandler()({ prompt: 'a', imageUrl: 'b' })).rejects.toThrow(McpUnityError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('fails with a clear error when MESHY_API_KEY is missing', async () => {
      delete process.env.MESHY_API_KEY;
      registerMeshyGenerateModelTool(mockServer as any, mockLogger as any);

      await expect(getHandler()({ prompt: 'a wooden chest' })).rejects.toThrow('MESHY_API_KEY is not set');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('surfaces Meshy API errors', async () => {
      registerMeshyGenerateModelTool(mockServer as any, mockLogger as any);
      mockFetch.mockResolvedValue(jsonResponse({ message: 'Insufficient credits' }, 402));

      await expect(getHandler()({ prompt: 'a wooden chest' })).rejects.toThrow('HTTP 402): Insufficient credits');
    });
  });

  describe('meshy_import_model', () => {
    it('downloads the FBX into Assets and refreshes the AssetDatabase', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: projectPath, sendRequest: mockSendRequest } as any, mockLogger as any);
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ status: 'SUCCEEDED', progress: 100, output: { model_urls: { fbx: 'https://assets.meshy.ai/chest.fbx' } } }))
        .mockResolvedValueOnce(new Response('fbx-bytes'));
      mockSendRequest.mockResolvedValue({ success: true, type: 'text' });

      const result = await getHandler()({ taskId: 'task-1', taskType: 'text-to-3d', waitSeconds: 0 });

      expect(mockFetch.mock.calls[0][0]).toBe('https://api.meshy.ai/openapi/v2/tasks/task-1');
      expect(mockFetch.mock.calls[1][0]).toBe('https://assets.meshy.ai/chest.fbx');
      expect(await fs.readFile(path.join(projectPath, 'Assets/Meshy/task-1.fbx'), 'utf8')).toBe('fbx-bytes');
      expect(mockSendRequest).toHaveBeenCalledWith({ method: 'execute_menu_item', params: { menuPath: 'Assets/Refresh' } });
      expect(result.data).toEqual({ taskId: 'task-1', status: 'SUCCEEDED', assetPath: 'Assets/Meshy/task-1.fbx' });
    });

    it('reads image-to-3d tasks from their own endpoint', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: projectPath, sendRequest: mockSendRequest } as any, mockLogger as any);
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ status: 'SUCCEEDED', model_urls: { fbx: 'https://assets.meshy.ai/chest.fbx' } }))
        .mockResolvedValueOnce(new Response('fbx-bytes'));
      mockSendRequest.mockResolvedValue({ success: true, type: 'text' });

      await getHandler()({ taskId: 'task-2', taskType: 'image-to-3d', assetPath: 'Assets/Models/Chest.fbx', waitSeconds: 0 });

      expect(mockFetch.mock.calls[0][0]).toBe('https://api.meshy.ai/openapi/v1/image-to-3d/task-2');
      expect(await fs.readFile(path.join(projectPath, 'Assets/Models/Chest.fbx'), 'utf8')).toBe('fbx-bytes');
    });

    it('returns progress while the task is still running', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: projectPath, sendRequest: mockSendRequest } as any, mockLogger as any);
      mockFetch.mockResolvedValue(jsonResponse({ status: 'IN_PROGRESS', progress: 42 }));

      const result = await getHandler()({ taskId: 'task-1', taskType: 'text-to-3d', waitSeconds: 0 });

      expect(result.data).toEqual({ taskId: 'task-1', status: 'IN_PROGRESS', progress: 42 });
      expect(mockSendRequest).not.toHaveBeenCalled();
    });

    it('reports failed tasks', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: projectPath, sendRequest: mockSendRequest } as any, mockLogger as any);
      mockFetch.mockResolvedValue(jsonResponse({ status: 'FAILED', task_error: { message: 'Prompt rejected' } }));

      await expect(getHandler()({ taskId: 'task-1', taskType: 'text-to-3d', waitSeconds: 0 })).rejects.toThrow('FAILED: Prompt rejected');
    });

    it('rejects asset paths outside the Assets folder', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: projectPath, sendRequest: mockSendRequest } as any, mockLogger as any);

      await expect(getHandler()({ taskId: 'task-1', taskType: 'text-to-3d', assetPath: 'Assets/../ProjectSettings/x.fbx' }))
        .rejects.toThrow('inside the Assets folder');
      await expect(getHandler()({ taskId: 'task-1', taskType: 'text-to-3d', assetPath: 'Assets/Chest.obj' }))
        .rejects.toThrow('inside the Assets folder');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('requires a known Unity project folder', async () => {
      registerMeshyImportModelTool(mockServer as any, { unityProjectPath: undefined, sendRequest: mockSendRequest } as any, mockLogger as any);

      await expect(getHandler()({ taskId: 'task-1', taskType: 'text-to-3d' })).rejects.toThrow('MCP_UNITY_SETTINGS_PATH');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
