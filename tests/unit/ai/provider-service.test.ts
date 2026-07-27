import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderProfileStore } from '../../../src/main/ai/stores/ProviderProfileStore';
import { ProviderService } from '../../../src/main/ai/services/ProviderService';
import { SecretStore, type SafeStorageBackend } from '../../../src/main/ai/stores/SecretStore';
import type { SummaryProvider } from '../../../src/main/ai/provider/SummaryProvider';
import { DatabaseManager } from '../../../src/main/database/DatabaseManager';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const encryptedBackend: SafeStorageBackend = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`encrypted:${value}`),
  decryptString: (value) => value.toString('utf8').replace(/^encrypted:/, ''),
  getSelectedStorageBackend: () => 'gnome_libsecret',
};

function createService(backend: SafeStorageBackend = encryptedBackend): {
  databaseManager: DatabaseManager;
  databasePath: string;
  service: ProviderService;
  requestProvider: SummaryProvider;
  secretFilePath: string;
} {
  const directory = mkdtempSync(path.join(tmpdir(), 'shale-provider-test-'));
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, 'shale.db');
  const secretFilePath = path.join(directory, 'ai-secrets.json');
  const databaseManager = new DatabaseManager(databasePath);
  databaseManager.runMigrations();
  const requestProvider: SummaryProvider = {
    async *stream() {
      yield '';
    },
    testConnection: vi.fn().mockResolvedValue(undefined),
    testImageConnection: vi.fn().mockResolvedValue(undefined),
  };
  const service = new ProviderService(
    new ProviderProfileStore(databaseManager.getDb()),
    new SecretStore(secretFilePath, backend, 'linux'),
    requestProvider,
  );
  return { databaseManager, databasePath, service, requestProvider, secretFilePath };
}

describe('ProviderService', () => {
  it('reloads a securely persisted GPT configuration after reopening the app', async () => {
    const {
      databaseManager,
      databasePath,
      service,
      requestProvider,
      secretFilePath,
    } = createService();
    const saved = service.save({
      providerKind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4-mini',
      apiKey: 'sk-test-key',
    });

    expect(saved).toMatchObject({
      providerKind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4-mini',
      hasApiKey: true,
      keyStorageMode: 'secure',
    });

    databaseManager.close();
    const reopenedDatabaseManager = new DatabaseManager(databasePath);
    try {
      reopenedDatabaseManager.runMigrations();
      const reopenedService = new ProviderService(
        new ProviderProfileStore(reopenedDatabaseManager.getDb()),
        new SecretStore(secretFilePath, encryptedBackend, 'linux'),
        requestProvider,
      );

      expect(reopenedService.getActiveProfile()).toMatchObject({
        model: 'gpt-5.4-mini',
        hasApiKey: true,
        keyStorageMode: 'secure',
      });

      await reopenedService.testConnection();
      expect(requestProvider.testConnection).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'sk-test-key',
        model: 'gpt-5.4-mini',
      }));
    } finally {
      reopenedDatabaseManager.close();
    }
  });

  it('accepts provider-specific model IDs instead of a GPT-only allowlist', () => {
    const { databaseManager, service } = createService();

    try {
      expect(service.save({
        providerKind: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-v4-flash',
        apiKey: 'sk-test-key',
      })).toMatchObject({
        providerKind: 'deepseek',
        model: 'deepseek-v4-flash',
      });
    } finally {
      databaseManager.close();
    }
  });

  it('persists and tests distinct Summary and Translation Provider routes', async () => {
    const { databaseManager, service, requestProvider } = createService();

    try {
      expect(service.save({
        summary: {
          providerKind: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-summary-model',
          apiKey: 'sk-summary-key',
        },
        translation: {
          providerKind: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-translation-model',
          apiKey: 'sk-translation-key',
        },
      })).toMatchObject({
        providerKind: 'openai',
        model: 'gpt-summary-model',
        summaryModel: 'gpt-summary-model',
        translationProviderKind: 'deepseek',
        translationBaseUrl: 'https://api.deepseek.com',
        translationModel: 'deepseek-translation-model',
        hasSummaryApiKey: true,
        hasTranslationApiKey: true,
      });

      await expect(service.testConnection()).resolves.toMatchObject({ ok: true });
      expect(requestProvider.testConnection).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          providerKind: 'openai',
          model: 'gpt-summary-model',
          apiKey: 'sk-summary-key',
        }),
      );
      expect(requestProvider.testConnection).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          providerKind: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-translation-model',
          apiKey: 'sk-translation-key',
        }),
      );
    } finally {
      databaseManager.close();
    }
  });

  it('persists and tests an independent Article Chat route and image capability', async () => {
    const { databaseManager, service, requestProvider } = createService();

    try {
      expect(service.save({
        summary: {
          providerKind: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-summary-model',
          apiKey: 'sk-summary-key',
        },
        translation: {
          providerKind: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-translation-model',
          apiKey: 'sk-translation-key',
        },
        chat: {
          providerKind: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-chat-model',
          apiKey: 'sk-chat-key',
          supportsImages: true,
        },
      })).toMatchObject({
        chatProviderKind: 'anthropic',
        chatBaseUrl: 'https://api.anthropic.com',
        chatModel: 'claude-chat-model',
        chatSupportsImages: true,
        hasChatApiKey: true,
      });

      await expect(service.testConnection({
        task: 'chat',
        capability: 'text',
      })).resolves.toMatchObject({
        message: 'Article Chat Provider connection succeeded.',
      });
      expect(requestProvider.testConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providerKind: 'anthropic',
          model: 'claude-chat-model',
          apiKey: 'sk-chat-key',
        }),
      );

      await expect(service.testConnection({
        task: 'chat',
        capability: 'image',
      })).resolves.toMatchObject({
        message: 'Article Chat image input test succeeded.',
      });
      expect(requestProvider.testImageConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          providerKind: 'anthropic',
          model: 'claude-chat-model',
          apiKey: 'sk-chat-key',
          image: expect.objectContaining({
            mimeType: 'image/png',
            bytes: expect.any(Uint8Array),
          }),
        }),
      );
    } finally {
      databaseManager.close();
    }
  });

  it('deletes only secret references no longer used by any of the three routes', () => {
    const { databaseManager, service, secretFilePath } = createService();

    try {
      service.save({
        summary: {
          providerKind: 'openai',
          baseUrl: 'https://summary.example/v1',
          model: 'summary-model',
          apiKey: 'summary-key',
        },
        translation: {
          providerKind: 'deepseek',
          baseUrl: 'https://translation.example/v1',
          model: 'translation-model',
          apiKey: 'translation-key',
        },
        chat: {
          providerKind: 'anthropic',
          baseUrl: 'https://chat.example/v1',
          model: 'chat-model',
          apiKey: 'chat-key',
          supportsImages: false,
        },
      });
      expect(Object.keys(readStoredSecrets(secretFilePath))).toHaveLength(3);

      service.save({
        summary: {
          providerKind: 'openai',
          baseUrl: 'https://shared.example/v1',
          model: 'summary-model-v2',
          apiKey: 'shared-key',
        },
        translation: {
          providerKind: 'openai',
          baseUrl: 'https://shared.example/v1',
          model: 'translation-model-v2',
          apiKey: 'shared-key',
        },
        chat: {
          providerKind: 'openai',
          baseUrl: 'https://shared.example/v1',
          model: 'chat-model-v2',
          apiKey: 'shared-key',
          supportsImages: true,
        },
      });

      expect(Object.keys(readStoredSecrets(secretFilePath))).toHaveLength(1);
    } finally {
      databaseManager.close();
    }
  });

  it('rejects unsafe model IDs and requires a new key when changing provider type or host', () => {
    const { databaseManager, service } = createService();

    try {
      expect(() => service.save({
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'bad model id',
        apiKey: 'sk-test-key',
      })).toThrow('Enter a valid provider model ID.');

      service.save({
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5.4-mini',
        apiKey: 'sk-test-key',
      });
      expect(() => service.save({
        providerKind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
      })).toThrow('A new API key is required');

      expect(() => service.save({
        providerKind: 'openai',
        baseUrl: 'https://proxy.example/v1',
        model: 'gpt-5.4-mini',
      })).toThrow('A new API key is required');

      expect(service.save({
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/compatible/v1',
        model: 'gpt-5.4',
      })).toMatchObject({
        baseUrl: 'https://api.openai.com/compatible/v1',
        model: 'gpt-5.4',
      });
    } finally {
      databaseManager.close();
    }
  });

  it('reloads an explicitly allowed plaintext configuration after reopening the app', async () => {
    const basicTextBackend: SafeStorageBackend = {
      ...encryptedBackend,
      getSelectedStorageBackend: () => 'basic_text',
    };
    const {
      databaseManager,
      databasePath,
      service,
      requestProvider,
      secretFilePath,
    } = createService(basicTextBackend);

    const saved = service.save({
      providerKind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4-mini',
      apiKey: 'sk-test-key',
    });
    expect(saved).toMatchObject({ hasApiKey: true, keyStorageMode: 'insecure' });

    databaseManager.close();
    const reopenedDatabaseManager = new DatabaseManager(databasePath);
    try {
      reopenedDatabaseManager.runMigrations();
      const reopenedService = new ProviderService(
        new ProviderProfileStore(reopenedDatabaseManager.getDb()),
        new SecretStore(secretFilePath, basicTextBackend, 'linux'),
        requestProvider,
      );

      expect(reopenedService.getActiveProfile()).toMatchObject({
        hasApiKey: true,
        keyStorageMode: 'insecure',
      });
      await reopenedService.testConnection();
      expect(requestProvider.testConnection).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'sk-test-key',
      }));
    } finally {
      reopenedDatabaseManager.close();
    }
  });
});

function readStoredSecrets(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
    secrets: Record<string, unknown>;
  };
  return parsed.secrets;
}
