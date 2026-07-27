import type Database from 'better-sqlite3';
import type { ProviderKind, ProviderProfile } from '../../../shared/contracts/provider.types';

interface ProviderProfileRow {
  id: number;
  providerPreset: ProviderKind;
  baseUrl: string;
  model: string;
  summaryModel: string;
  translationProviderPreset: ProviderKind;
  translationBaseUrl: string;
  translationModel: string;
  apiKeyRef: string;
  translationApiKeyRef: string;
  chatProviderPreset: ProviderKind;
  chatBaseUrl: string;
  chatModel: string;
  chatApiKeyRef: string;
  chatSupportsImages: number;
  isActive: number;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveProviderProfile extends ProviderProfile {
  apiKeyRef: string;
  translationApiKeyRef: string;
  chatApiKeyRef: string;
}

interface SaveProviderTaskProfileParams {
  providerKind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKeyRef: string;
}

interface SaveChatProviderTaskProfileParams extends SaveProviderTaskProfileParams {
  supportsImages: boolean;
}

export interface SaveProviderProfileParams {
  summary?: SaveProviderTaskProfileParams;
  translation?: SaveProviderTaskProfileParams;
  chat?: SaveChatProviderTaskProfileParams;
  providerKind?: ProviderKind;
  baseUrl?: string;
  summaryModel?: string;
  translationModel?: string;
  /** Compatibility input for tests and callers predating migration 020. */
  model?: string;
  apiKeyRef?: string;
}

export class ProviderProfileStore {
  constructor(private readonly db: Database.Database) {}

  findActive(): ProviderProfile | undefined {
    const profile = this.findActiveWithSecret();
    return profile ? omitSecretReference(profile) : undefined;
  }

  findActiveWithSecret(): ActiveProviderProfile | undefined {
    const row = this.db
      .prepare('SELECT * FROM ai_provider_profile WHERE isActive = 1 LIMIT 1')
      .get() as ProviderProfileRow | undefined;
    return row ? toActiveProviderProfile(row) : undefined;
  }

  saveActive(params: SaveProviderProfileParams): ProviderProfile {
    const now = new Date().toISOString();
    const existing = this.findActiveWithSecret();
    const { summary, translation, chat } = resolveTaskProfiles(params, existing);

    if (existing) {
      this.db
        .prepare(`
          UPDATE ai_provider_profile
          SET providerPreset = ?, baseUrl = ?, model = ?,
              summaryModel = ?, translationProviderPreset = ?,
              translationBaseUrl = ?, translationModel = ?,
              chatProviderPreset = ?, chatBaseUrl = ?, chatModel = ?,
              chatSupportsImages = ?, apiKeyRef = ?, translationApiKeyRef = ?,
              chatApiKeyRef = ?, updatedAt = ?
          WHERE id = ?
        `)
        .run(
          summary.providerKind,
          summary.baseUrl,
          summary.model,
          summary.model,
          translation.providerKind,
          translation.baseUrl,
          translation.model,
          chat.providerKind,
          chat.baseUrl,
          chat.model,
          chat.supportsImages ? 1 : 0,
          summary.apiKeyRef,
          translation.apiKeyRef,
          chat.apiKeyRef,
          now,
          existing.id,
        );
      return omitSecretReference({
        ...existing,
        providerKind: summary.providerKind,
        baseUrl: summary.baseUrl,
        model: summary.model,
        summaryModel: summary.model,
        translationProviderKind: translation.providerKind,
        translationBaseUrl: translation.baseUrl,
        translationModel: translation.model,
        chatProviderKind: chat.providerKind,
        chatBaseUrl: chat.baseUrl,
        chatModel: chat.model,
        chatSupportsImages: chat.supportsImages,
        apiKeyRef: summary.apiKeyRef,
        translationApiKeyRef: translation.apiKeyRef,
        chatApiKeyRef: chat.apiKeyRef,
        updatedAt: now,
      });
    }

    const result = this.db
      .prepare(`
        INSERT INTO ai_provider_profile
          (providerKind, providerPreset, baseUrl, model, summaryModel,
           translationProviderPreset, translationBaseUrl, translationModel,
           chatProviderPreset, chatBaseUrl, chatModel, chatSupportsImages,
           apiKeyRef, translationApiKeyRef, chatApiKeyRef,
           isActive, createdAt, updatedAt)
        VALUES ('openai-compatible', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `)
      .run(
        summary.providerKind,
        summary.baseUrl,
        summary.model,
        summary.model,
        translation.providerKind,
        translation.baseUrl,
        translation.model,
        chat.providerKind,
        chat.baseUrl,
        chat.model,
        chat.supportsImages ? 1 : 0,
        summary.apiKeyRef,
        translation.apiKeyRef,
        chat.apiKeyRef,
        now,
        now,
      );

    return {
      id: Number(result.lastInsertRowid),
      providerKind: summary.providerKind,
      baseUrl: summary.baseUrl,
      model: summary.model,
      summaryModel: summary.model,
      translationProviderKind: translation.providerKind,
      translationBaseUrl: translation.baseUrl,
      translationModel: translation.model,
      chatProviderKind: chat.providerKind,
      chatBaseUrl: chat.baseUrl,
      chatModel: chat.model,
      chatSupportsImages: chat.supportsImages,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
  }
}

function toActiveProviderProfile(row: ProviderProfileRow): ActiveProviderProfile {
  return {
    id: row.id,
    providerKind: row.providerPreset,
    baseUrl: row.baseUrl,
    model: row.model,
    summaryModel: row.summaryModel,
    translationProviderKind: row.translationProviderPreset,
    translationBaseUrl: row.translationBaseUrl,
    translationModel: row.translationModel,
    chatProviderKind: row.chatProviderPreset,
    chatBaseUrl: row.chatBaseUrl,
    chatModel: row.chatModel,
    chatSupportsImages: row.chatSupportsImages === 1,
    apiKeyRef: row.apiKeyRef,
    translationApiKeyRef: row.translationApiKeyRef,
    chatApiKeyRef: row.chatApiKeyRef,
    isActive: row.isActive === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function omitSecretReference(profile: ActiveProviderProfile): ProviderProfile {
  return {
    id: profile.id,
    providerKind: profile.providerKind,
    baseUrl: profile.baseUrl,
    model: profile.model,
    summaryModel: profile.summaryModel,
    translationProviderKind: profile.translationProviderKind,
    translationBaseUrl: profile.translationBaseUrl,
    translationModel: profile.translationModel,
    chatProviderKind: profile.chatProviderKind,
    chatBaseUrl: profile.chatBaseUrl,
    chatModel: profile.chatModel,
    chatSupportsImages: profile.chatSupportsImages,
    isActive: profile.isActive,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

function resolveTaskProfiles(
  params: SaveProviderProfileParams,
  existing: ActiveProviderProfile | undefined,
): {
  summary: SaveProviderTaskProfileParams;
  translation: SaveProviderTaskProfileParams;
  chat: SaveChatProviderTaskProfileParams;
} {
  if (params.summary && params.translation) {
    return {
      summary: params.summary,
      translation: params.translation,
      chat: params.chat ?? (existing
        ? {
            providerKind: existing.chatProviderKind,
            baseUrl: existing.chatBaseUrl,
            model: existing.chatModel,
            apiKeyRef: existing.chatApiKeyRef,
            supportsImages: existing.chatSupportsImages,
          }
        : {
            ...params.summary,
            supportsImages: false,
          }),
    };
  }
  const summaryModel = params.summaryModel ?? params.model;
  const translationModel = params.translationModel ?? params.model;
  if (
    !params.providerKind
    || !params.baseUrl
    || !summaryModel
    || !translationModel
    || !params.apiKeyRef
  ) {
    throw new Error('Summary, Translation, and Article Chat Provider routes are required.');
  }
  return {
    summary: {
      providerKind: params.providerKind,
      baseUrl: params.baseUrl,
      model: summaryModel,
      apiKeyRef: params.apiKeyRef,
    },
    translation: {
      providerKind: params.providerKind,
      baseUrl: params.baseUrl,
      model: translationModel,
      apiKeyRef: params.apiKeyRef,
    },
    chat: {
      providerKind: params.providerKind,
      baseUrl: params.baseUrl,
      model: summaryModel,
      apiKeyRef: params.apiKeyRef,
      supportsImages: false,
    },
  };
}
