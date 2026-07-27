import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  isProviderKind,
  isValidProviderModel,
  type ProviderConnectionTestRequest,
  type ProviderConnectionTestResult,
  type ProviderKind,
  type ProviderProfile,
  type ProviderTask,
  type SaveProviderRequest,
} from '../../../shared/contracts/provider.types';
import { SUMMARY_ERROR_CODES, SummaryError } from '../../../shared/errors/summary.errors';
import { ProviderProfileStore } from '../stores/ProviderProfileStore';
import { SecretStore } from '../stores/SecretStore';
import type { TextGenerationProvider } from '../provider/TextGenerationProvider';
import {
  elapsedProviderMilliseconds,
  logProviderConfigCompleted,
  logProviderConfigFailed,
  logProviderConnectionCompleted,
  logProviderConnectionFailed,
  logProviderSecretCleanupFailed,
  PROVIDER_LOG_ERROR_CODES,
  type ProviderConfigStage,
  type ProviderConnectionStage,
  type ProviderOperationLogger,
} from './ProviderLogging';

const BUILT_IN_IMAGE_CAPABILITY_TEST_BYTES = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));

export class ProviderService {
  constructor(
    private readonly profileStore: ProviderProfileStore,
    private readonly secretStore: SecretStore,
    private readonly provider: TextGenerationProvider,
    private readonly logger?: ProviderOperationLogger,
  ) {}

  getActiveProfile(): ProviderProfile | undefined {
    const profile = this.profileStore.findActiveWithSecret();
    return profile ? this.toPublicProfile(profile) : undefined;
  }

  save(request: SaveProviderRequest): ProviderProfile {
    const startedAt = performance.now();
    let stage: ProviderConfigStage = 'validate';
    const newlyStoredSecretReferences: string[] = [];
    try {
      const validatedRoutes = validateProviderRequest(request);
      stage = 'profileLookup';
      const existing = this.profileStore.findActiveWithSecret();
      const routes = resolveChatRoute(validatedRoutes, existing);
      stage = 'key';
      const tasks: ProviderTask[] = ['summary', 'translation', 'chat'];
      const apiKeyReferences: Partial<Record<ProviderTask, string>> = {};
      const secretWrites = new Map<string, string>();
      const suppliedCredentialReferences = new Map<string, string>();

      for (const task of tasks) {
        const route = routes[task];
        apiKeyReferences[task] = reusableKeyReference(existing, task, route);
        const suppliedKey = route.apiKey?.trim();
        if (!suppliedKey) continue;
        const credentialIdentity = `${credentialScope(route)}\u0000${suppliedKey}`;
        let reference = suppliedCredentialReferences.get(credentialIdentity);
        if (!reference) {
          reference = randomUUID();
          suppliedCredentialReferences.set(credentialIdentity, reference);
          secretWrites.set(reference, suppliedKey);
        }
        apiKeyReferences[task] = reference;
      }

      for (const task of tasks) {
        if (apiKeyReferences[task]) continue;
        const route = routes[task];
        const reusableTask = tasks.find((candidate) =>
          apiKeyReferences[candidate]
          && hasSameCredentialScope(route, routes[candidate]));
        if (reusableTask) apiKeyReferences[task] = apiKeyReferences[reusableTask];
      }

      const summaryApiKeyRef = apiKeyReferences.summary;
      const translationApiKeyRef = apiKeyReferences.translation;
      const chatApiKeyRef = apiKeyReferences.chat;
      if (!summaryApiKeyRef || !translationApiKeyRef || !chatApiKeyRef) {
        throw new SummaryError(
          SUMMARY_ERROR_CODES.SUMMARY_KEY_MISSING,
          'A new API key is required for each Provider whose type or host changed.',
          false,
        );
      }

      try {
        for (const [reference, apiKey] of secretWrites) {
          this.secretStore.save(reference, apiKey);
          newlyStoredSecretReferences.push(reference);
        }
        stage = 'profileSave';
        const profile = this.profileStore.saveActive({
          summary: {
            providerKind: routes.summary.providerKind,
            baseUrl: routes.summary.baseUrl,
            model: routes.summary.model,
            apiKeyRef: summaryApiKeyRef,
          },
          translation: {
            providerKind: routes.translation.providerKind,
            baseUrl: routes.translation.baseUrl,
            model: routes.translation.model,
            apiKeyRef: translationApiKeyRef,
          },
          chat: {
            providerKind: routes.chat.providerKind,
            baseUrl: routes.chat.baseUrl,
            model: routes.chat.model,
            apiKeyRef: chatApiKeyRef,
            supportsImages: routes.chat.supportsImages,
          },
        });
        const retainedReferences = new Set([
          summaryApiKeyRef,
          translationApiKeyRef,
          chatApiKeyRef,
        ]);
        const obsoleteReferences = existing
          ? new Set([
              existing.apiKeyRef,
              existing.translationApiKeyRef,
              existing.chatApiKeyRef,
            ])
          : new Set<string>();
        for (const reference of obsoleteReferences) {
          if (retainedReferences.has(reference)) continue;
          try {
            this.secretStore.delete(reference);
          } catch {
            logProviderSecretCleanupFailed(this.logger, {
              providerId: profile.id,
              durationMs: elapsedProviderMilliseconds(startedAt),
              stage: 'cleanup',
              errorCode: PROVIDER_LOG_ERROR_CODES.secretCleanupFailed,
            });
          }
        }
        stage = 'key';
        const hasSummaryApiKey = this.secretStore.has(summaryApiKeyRef);
        const hasTranslationApiKey = this.secretStore.has(translationApiKeyRef);
        const hasChatApiKey = this.secretStore.has(chatApiKeyRef);
        const result: ProviderProfile = {
          ...profile,
          keyStorageMode: this.secretStore.getStorageMode(),
          hasApiKey: hasSummaryApiKey,
          hasSummaryApiKey,
          hasTranslationApiKey,
          hasChatApiKey,
        };
        logProviderConfigCompleted(this.logger, {
          providerId: profile.id,
          durationMs: elapsedProviderMilliseconds(startedAt),
          success: true,
        });
        return result;
      } catch (error) {
        for (const reference of newlyStoredSecretReferences) {
          try {
            this.secretStore.delete(reference);
          } catch (rollbackError) {
            stage = 'key';
            throw rollbackError;
          }
        }
        throw error;
      }
    } catch (error) {
      logProviderConfigFailed(this.logger, {
        durationMs: elapsedProviderMilliseconds(startedAt),
        success: false,
        stage,
        errorCode: toConfigErrorCode(stage, error),
      });
      throw error;
    }
  }

  async testConnection(
    request?: ProviderConnectionTestRequest,
  ): Promise<ProviderConnectionTestResult> {
    const startedAt = performance.now();
    let stage: ProviderConnectionStage = 'profile';
    let providerId: number | undefined;
    try {
      const profile = this.profileStore.findActiveWithSecret();
      if (!profile) {
        throw new SummaryError(
          SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_NOT_CONFIGURED,
          'Configure a Summary provider before testing the connection.',
          false,
        );
      }

      providerId = profile.id;
      if (request?.capability === 'image' && request.task !== 'chat') {
        throw new SummaryError(
          SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
          'Image capability tests are available only for Article Chat.',
          false,
        );
      }
      const selectedTasks: ProviderTask[] = request
        ? [request.task]
        : ['summary', 'translation', 'chat'];
      const routes = selectedTasks.map((task) => getProfileRoute(profile, task));
      const distinctRoutes = [...new Map(routes.map((route) => [
        [
          route.providerKind,
          route.baseUrl,
          route.model,
          route.apiKeyRef,
        ].join('\u0000'),
        route,
      ])).values()];
      for (const route of distinctRoutes) {
        stage = 'key';
        const apiKey = this.secretStore.read(route.apiKeyRef);
        stage = 'request';
        const connectionRequest = {
          providerKind: route.providerKind,
          baseUrl: route.baseUrl,
          model: route.model,
          apiKey,
        };
        if (request?.capability === 'image') {
          if (!profile.chatSupportsImages) {
            throw new SummaryError(
              SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
              'Enable image input for the Article Chat model before testing it.',
              false,
            );
          }
          if (!this.provider.testImageConnection) {
            throw new SummaryError(
              SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_REQUEST_FAILED,
              'The selected provider adapter cannot test image input.',
              false,
            );
          }
          await this.provider.testImageConnection({
            ...connectionRequest,
            image: {
              mimeType: 'image/png',
              bytes: BUILT_IN_IMAGE_CAPABILITY_TEST_BYTES,
            },
          });
        } else {
          await this.provider.testConnection(connectionRequest);
        }
      }
      const result: ProviderConnectionTestResult = {
        ok: true,
        message: request?.capability === 'image'
          ? 'Article Chat image input test succeeded.'
          : request
            ? `${providerTaskLabel(request.task)} Provider connection succeeded.`
            : distinctRoutes.length === 1
              ? 'Provider connection succeeded.'
              : 'Summary, Translation, and Article Chat Provider connections succeeded.',
      };
      logProviderConnectionCompleted(this.logger, {
        providerId,
        durationMs: elapsedProviderMilliseconds(startedAt),
        success: true,
      });
      return result;
    } catch (error) {
      logProviderConnectionFailed(this.logger, {
        durationMs: elapsedProviderMilliseconds(startedAt),
        success: false,
        stage,
        errorCode: toConnectionErrorCode(stage, error),
        ...(providerId === undefined ? {} : { providerId }),
      });
      throw error;
    }
  }

  private toPublicProfile(profile: NonNullable<ReturnType<ProviderProfileStore['findActiveWithSecret']>>): ProviderProfile {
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
      keyStorageMode: this.secretStore.getStorageMode(),
      hasApiKey: this.secretStore.has(profile.apiKeyRef),
      hasSummaryApiKey: this.secretStore.has(profile.apiKeyRef),
      hasTranslationApiKey: this.secretStore.has(profile.translationApiKeyRef),
      hasChatApiKey: this.secretStore.has(profile.chatApiKeyRef),
    };
  }
}

function toConfigErrorCode(
  stage: ProviderConfigStage,
  error: unknown,
): typeof PROVIDER_LOG_ERROR_CODES[keyof typeof PROVIDER_LOG_ERROR_CODES] {
  if (stage === 'validate') return PROVIDER_LOG_ERROR_CODES.invalidRequest;
  if (stage === 'profileLookup') return PROVIDER_LOG_ERROR_CODES.profileLookupFailed;
  if (stage === 'profileSave') return PROVIDER_LOG_ERROR_CODES.profileSaveFailed;

  if (error instanceof SummaryError) {
    if (error.code === SUMMARY_ERROR_CODES.SUMMARY_KEY_MISSING) {
      return PROVIDER_LOG_ERROR_CODES.keyMissing;
    }
  }
  return PROVIDER_LOG_ERROR_CODES.keyStorageUnavailable;
}

function toConnectionErrorCode(
  stage: ProviderConnectionStage,
  error: unknown,
): typeof PROVIDER_LOG_ERROR_CODES[keyof typeof PROVIDER_LOG_ERROR_CODES] {
  if (stage === 'profile') {
    if (
      error instanceof SummaryError
      && error.code === SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_NOT_CONFIGURED
    ) {
      return PROVIDER_LOG_ERROR_CODES.providerNotConfigured;
    }
    return PROVIDER_LOG_ERROR_CODES.profileLookupFailed;
  }

  if (stage === 'key') {
    if (
      error instanceof SummaryError
      && error.code === SUMMARY_ERROR_CODES.SUMMARY_KEY_MISSING
    ) {
      return PROVIDER_LOG_ERROR_CODES.keyMissing;
    }
    return PROVIDER_LOG_ERROR_CODES.keyStorageUnavailable;
  }

  if (error instanceof SummaryError) {
    switch (error.code) {
      case SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_AUTH:
        return PROVIDER_LOG_ERROR_CODES.providerAuth;
      case SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_REQUEST_FAILED:
        return PROVIDER_LOG_ERROR_CODES.providerRequestFailed;
      case SUMMARY_ERROR_CODES.SUMMARY_PROVIDER_TIMEOUT:
        return PROVIDER_LOG_ERROR_CODES.providerTimeout;
      case SUMMARY_ERROR_CODES.SUMMARY_INTERRUPTED:
        return PROVIDER_LOG_ERROR_CODES.providerInterrupted;
      case SUMMARY_ERROR_CODES.SUMMARY_NETWORK_ERROR:
        return PROVIDER_LOG_ERROR_CODES.networkError;
      default:
        return PROVIDER_LOG_ERROR_CODES.unknownError;
    }
  }
  return PROVIDER_LOG_ERROR_CODES.unknownError;
}

interface ValidatedProviderRoute {
  providerKind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
}

type ValidatedProviderRoutes = {
  summary: ValidatedProviderRoute;
  translation: ValidatedProviderRoute;
  chat: ValidatedChatProviderRoute;
};

function validateProviderRequest(request: SaveProviderRequest): {
  summary: ValidatedProviderRoute;
  translation: ValidatedProviderRoute;
  chat?: ValidatedChatProviderRoute;
} {
  if ('summary' in request) {
    return {
      summary: validateProviderRoute(request.summary, 'Summary'),
      translation: validateProviderRoute(request.translation, 'Translation'),
      ...(request.chat
        ? { chat: validateChatProviderRoute(request.chat) }
        : {}),
    };
  }

  const legacyModel = 'model' in request ? request.model : undefined;
  const summary = validateProviderRoute({
    providerKind: request.providerKind,
    baseUrl: request.baseUrl,
    model: request.summaryModel ?? legacyModel ?? '',
    ...(request.apiKey ? { apiKey: request.apiKey } : {}),
  }, legacyModel === undefined ? 'Summary' : undefined);
  return {
    summary,
    translation: validateProviderRoute({
      providerKind: request.providerKind,
      baseUrl: request.baseUrl,
      model: request.translationModel ?? legacyModel ?? '',
      ...(request.apiKey ? { apiKey: request.apiKey } : {}),
    }, legacyModel === undefined ? 'Translation' : undefined),
    chat: {
      ...summary,
      supportsImages: false,
    },
  };
}

interface ValidatedChatProviderRoute extends ValidatedProviderRoute {
  supportsImages: boolean;
}

function validateChatProviderRoute(
  route: ValidatedChatProviderRoute,
): ValidatedChatProviderRoute {
  return {
    ...validateProviderRoute(route, 'Article Chat'),
    supportsImages: route.supportsImages,
  };
}

function validateProviderRoute(
  route: ValidatedProviderRoute,
  taskLabel: 'Summary' | 'Translation' | 'Article Chat' | undefined,
): ValidatedProviderRoute {
  if (!isProviderKind(route.providerKind)) {
    throw new SummaryError(
      SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
      taskLabel
        ? `Select a supported ${taskLabel} provider type.`
        : 'Select a supported provider type.',
      false,
    );
  }

  const model = validateTaskModel(route.model, taskLabel, route.providerKind);

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(route.baseUrl.trim());
  } catch {
    throw new SummaryError(
      SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
      taskLabel
        ? `Enter a valid ${taskLabel} provider URL.`
        : 'Enter a valid provider URL.',
      false,
    );
  }

  if (
    (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:')
    || parsedUrl.username
    || parsedUrl.password
    || parsedUrl.search
    || parsedUrl.hash
  ) {
    throw new SummaryError(
      SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
      taskLabel
        ? `The ${taskLabel} provider URL must be an http or https endpoint without credentials.`
        : 'The provider URL must be an http or https endpoint without credentials.',
      false,
    );
  }

  return {
    providerKind: route.providerKind,
    baseUrl: parsedUrl.toString().replace(/\/$/, ''),
    model,
    ...(route.apiKey?.trim() ? { apiKey: route.apiKey.trim() } : {}),
  };
}

function validateTaskModel(
  value: string,
  taskLabel: 'Summary' | 'Translation' | 'Article Chat' | undefined,
  providerKind: ProviderKind,
): string {
  const model = value.trim();
  if (!isValidProviderModel(model)) {
    throw new SummaryError(
      SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
      taskLabel
        ? `Enter a valid ${taskLabel} model ID.`
        : 'Enter a valid provider model ID.',
      false,
    );
  }
  if (
    providerKind === 'gemini'
    && !/^(?:models\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(model)
  ) {
    throw new SummaryError(
      SUMMARY_ERROR_CODES.SUMMARY_INVALID_REQUEST,
      taskLabel
        ? `Enter a valid Gemini ${taskLabel} model ID.`
        : 'Enter a valid Gemini model ID.',
      false,
    );
  }
  return model;
}

function hasSameCredentialScope(
  first: ValidatedProviderRoute,
  second: ValidatedProviderRoute,
): boolean {
  return first.providerKind === second.providerKind
    && new URL(first.baseUrl).origin === new URL(second.baseUrl).origin;
}

function credentialScope(route: ValidatedProviderRoute): string {
  return `${route.providerKind}\u0000${new URL(route.baseUrl).origin}`;
}

function resolveChatRoute(
  routes: ReturnType<typeof validateProviderRequest>,
  existing: ReturnType<ProviderProfileStore['findActiveWithSecret']>,
): ValidatedProviderRoutes {
  if (routes.chat) return { ...routes, chat: routes.chat };
  return {
    ...routes,
    chat: existing
      ? {
          providerKind: existing.chatProviderKind,
          baseUrl: existing.chatBaseUrl,
          model: existing.chatModel,
          supportsImages: existing.chatSupportsImages,
        }
      : {
          ...routes.summary,
          supportsImages: false,
        },
  };
}

function getProfileRoute(
  profile: NonNullable<ReturnType<ProviderProfileStore['findActiveWithSecret']>>,
  task: ProviderTask,
): ValidatedProviderRoute & { apiKeyRef: string } {
  if (task === 'summary') {
    return {
      providerKind: profile.providerKind,
      baseUrl: profile.baseUrl,
      model: profile.summaryModel,
      apiKeyRef: profile.apiKeyRef,
    };
  }
  if (task === 'translation') {
    return {
      providerKind: profile.translationProviderKind,
      baseUrl: profile.translationBaseUrl,
      model: profile.translationModel,
      apiKeyRef: profile.translationApiKeyRef,
    };
  }
  return {
    providerKind: profile.chatProviderKind,
    baseUrl: profile.chatBaseUrl,
    model: profile.chatModel,
    apiKeyRef: profile.chatApiKeyRef,
  };
}

function providerTaskLabel(task: ProviderTask): string {
  if (task === 'summary') return 'Summary';
  if (task === 'translation') return 'Translation';
  return 'Article Chat';
}

function reusableKeyReference(
  existing: ReturnType<ProviderProfileStore['findActiveWithSecret']>,
  task: ProviderTask,
  route: ValidatedProviderRoute,
): string | undefined {
  if (!existing) return undefined;
  const existingRoute = getProfileRoute(existing, task);
  if (
    existingRoute.providerKind !== route.providerKind
    || new URL(existingRoute.baseUrl).origin !== new URL(route.baseUrl).origin
  ) {
    return undefined;
  }
  return existingRoute.apiKeyRef;
}
