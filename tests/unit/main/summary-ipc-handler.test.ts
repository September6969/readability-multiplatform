import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { SUMMARY_IPC_CHANNELS } from '../../../src/shared/contracts/summary.ipc';

const captured = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, request?: unknown) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, request?: unknown) => unknown,
    ) => {
      captured.handlers.set(channel, handler);
    },
  },
}));

import { registerSummaryIpcHandlers } from '../../../src/main/ipc/summary.handler';
import type { SummaryServices } from '../../../src/main/services';

function createAuthorizedWindow(): {
  mainWindow: BrowserWindow;
  event: IpcMainInvokeEvent;
} {
  const mainFrame = {};
  const webContents = { mainFrame };
  return {
    mainWindow: {
      isDestroyed: () => false,
      webContents,
    } as unknown as BrowserWindow,
    event: { sender: webContents, senderFrame: mainFrame } as IpcMainInvokeEvent,
  };
}

function register(providerService: {
  save?: (request: unknown) => unknown;
  testConnection?: (request?: unknown) => Promise<unknown>;
}): IpcMainInvokeEvent {
  const { mainWindow, event } = createAuthorizedWindow();
  registerSummaryIpcHandlers(
    () => mainWindow,
    {
      providerService: {
        getActiveProfile: vi.fn(),
        save: providerService.save ?? vi.fn(),
        testConnection: providerService.testConnection ?? vi.fn(),
      },
      summaryService: {
        subscribe: vi.fn(),
      },
    } as unknown as SummaryServices,
  );
  return event;
}

function invoke(channel: string, event: unknown, request?: unknown): unknown {
  const handler = captured.handlers.get(channel);
  if (!handler) throw new Error(`Expected handler for ${channel}`);
  return handler(event, request);
}

beforeEach(() => {
  captured.handlers.clear();
});

describe('Provider IPC handlers', () => {
  it('accepts the three-route save contract and forwards no secret data back itself', () => {
    const request = {
      summary: {
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'summary-model',
        apiKey: 'summary-key',
      },
      translation: {
        providerKind: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'translation-model',
        apiKey: 'translation-key',
      },
      chat: {
        providerKind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'chat-model',
        apiKey: 'chat-key',
        supportsImages: true,
      },
    };
    const publicProfile = {
      id: 1,
      providerKind: 'openai',
      baseUrl: request.summary.baseUrl,
      model: request.summary.model,
      summaryModel: request.summary.model,
      translationProviderKind: 'deepseek',
      translationBaseUrl: request.translation.baseUrl,
      translationModel: request.translation.model,
      chatProviderKind: 'anthropic',
      chatBaseUrl: request.chat.baseUrl,
      chatModel: request.chat.model,
      chatSupportsImages: true,
      isActive: true,
      createdAt: 'created',
      updatedAt: 'updated',
    };
    const save = vi.fn(() => publicProfile);
    const event = register({ save });

    expect(invoke(SUMMARY_IPC_CHANNELS.providerSave, event, request)).toEqual({
      ok: true,
      data: publicProfile,
    });
    expect(save).toHaveBeenCalledWith(request);
  });

  it('rejects malformed Chat capability input before it reaches ProviderService', () => {
    const save = vi.fn();
    const event = register({ save });

    const result = invoke(SUMMARY_IPC_CHANNELS.providerSave, event, {
      summary: {
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'summary-model',
      },
      translation: {
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'translation-model',
      },
      chat: {
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'chat-model',
        supportsImages: 'yes',
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'SUMMARY_INVALID_REQUEST' },
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('validates and forwards a Chat image capability connection test', async () => {
    const testConnection = vi.fn().mockResolvedValue({
      ok: true,
      message: 'Article Chat image input test succeeded.',
    });
    const event = register({ testConnection });

    await expect(invoke(SUMMARY_IPC_CHANNELS.providerTest, event, {
      task: 'chat',
      capability: 'image',
    })).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        message: 'Article Chat image input test succeeded.',
      },
    });
    expect(testConnection).toHaveBeenCalledWith({
      task: 'chat',
      capability: 'image',
    });
  });
});
