import type {
  CommunityModelState,
  CommunityRequest,
  CommunityResponse,
  CommunityServerStatus,
  CommunityStatusResponse
} from '../core/community-protocol';
import { applyGoldSettingsUpdate, buildGoldSettingsSchema } from '../core/community-settings';
import {
  INFERENCE_RELEASE, RemoteInferenceError, assertRemoteInferenceCompatible,
  type RemoteInferenceCapability, type RemoteInferenceErrorReason
} from '../core/inference-release';
import type { LocalModelStatus } from '../core/local-model-bundle';
import type { ExtensionSettings } from '../core/types';
import type { VolunteerStatus } from '../core/volunteer-protocol';

export const COMMUNITY_SERVER_TIMEOUT_MS = 8_000;
export const COMMUNITY_SERVER_CACHE_MS = 30_000;

export interface CommunityCenterDependencies {
  version: string;
  volunteeringAvailable: boolean;
  loadSettings: () => Promise<ExtensionSettings>;
  saveSettings: (settings: ExtensionSettings) => Promise<ExtensionSettings>;
  getModelStatus: () => Promise<LocalModelStatus>;
  getVolunteerStatus: () => Promise<VolunteerStatus>;
  hasHostPermission: (url: string) => Promise<boolean>;
  openOptionsPage: () => Promise<void>;
  fetch: typeof fetch;
  now: () => number;
}

export interface CommunityCenter {
  handle(request: CommunityRequest): Promise<CommunityResponse>;
}

interface ServerTarget {
  id: CommunityServerStatus['id'];
  label: string;
  url: string;
  check: (signal: AbortSignal) => Promise<{ detail: string; stats?: CommunityServerStatus['stats'] }>;
}

class ServerCheckError extends Error {}

function failureDetail(error: unknown): string {
  if (error instanceof ServerCheckError) return error.message;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'Не ответил вовремя. Попробуйте позже.';
  return 'Не удаётся связаться. Проверьте подключение к интернету.';
}

async function readHealth(fetchImpl: typeof fetch, url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  if (!response.ok) throw new ServerCheckError(`Сейчас не работает (ошибка ${response.status}).`);
  let payload: unknown;
  try { payload = await response.json(); } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw error;
    throw new ServerCheckError('Ответил в неожиданном формате.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ServerCheckError('Ответил в неожиданном формате.');
  return payload as Record<string, unknown>;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function serverTargets(settings: ExtensionSettings, fetchImpl: typeof fetch): ServerTarget[] {
  const targets: ServerTarget[] = [
    {
      id: 'review-backend', label: 'Сервер Gold', url: `${settings.backendBaseUrl}/health`,
      check: async (signal) => {
        const health = await readHealth(fetchImpl, `${settings.backendBaseUrl}/health`, signal);
        if (health.ok !== true) throw new ServerCheckError('Сейчас не работает.');
        return { detail: 'Работает.' };
      }
    },
    {
      id: 'swarm', label: 'Сеть волонтёров', url: `${settings.audioEnhancementBaseUrl}/health`,
      check: async (signal) => {
        const health = await readHealth(fetchImpl, `${settings.audioEnhancementBaseUrl}/health`, signal);
        const swarm = health.swarm && typeof health.swarm === 'object' ? health.swarm as Record<string, unknown> : {};
        const workers = count(swarm.workers);
        const jobs = count(swarm.jobs);
        const queued = count(swarm.queued);
        if (workers === null || jobs === null || queued === null) throw new ServerCheckError('Работает, но не сообщил число волонтёров.');
        return {
          detail: `Работает. Волонтёров: ${workers}, задач в работе: ${jobs}, в очереди: ${queued}.`,
          stats: { workers, jobs, queued }
        };
      }
    }
  ];
  if (settings.executionLocation === 'remote') {
    targets.push({
      id: 'remote-gpu', label: 'Удалённый GPU', url: `${settings.l0CustomBaseUrl}/v1/e2e/capabilities`,
      check: async (signal) => {
        let capability: RemoteInferenceCapability;
        try {
          capability = await assertRemoteInferenceCompatible(settings, { fetch: fetchImpl, signal });
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          throw new ServerCheckError(error instanceof RemoteInferenceError ? REMOTE_GPU_FAILURE[error.reason] : 'Сейчас не работает.');
        }
        return { detail: capability.drafting ? 'Работает и готов.'
          : 'Таймкоды работают. Черновиков текста сейчас нет: ни одна видеокарта с LLM не свободна. Попробуйте позже или переключитесь на «Этот компьютер».' };
      }
    });
  }
  return targets;
}

/** Remote GPU failures in the Community Center's language; the options page keeps Gold's own wording. */
const REMOTE_GPU_FAILURE: Record<RemoteInferenceErrorReason, string> = {
  address: 'Адрес сервера не указан или неверен. Проверьте его в полных настройках Gold.',
  unreachable: 'Не удаётся связаться с сервером. Проверьте адрес в полных настройках Gold и подключение к интернету.',
  http: 'Сервер отвечает с ошибкой. Попробуйте позже.',
  incompatible: 'Этот сервер не работает с Gold. Проверьте адрес в полных настройках Gold.',
  'not-ready': 'Сервер пока не готов. Попробуйте позже.',
  release: 'Сервер работает с другой версией моделей, чем этот Gold. Пока сервер не обновят, выберите «Этот компьютер».',
  'no-llm-drafting': 'Черновиков текста сейчас нет: ни одна видеокарта с LLM не свободна. Попробуйте позже или переключитесь на «Этот компьютер».'
};

/** The options page's validation-build notice, in the Community Center's language. */
const VALIDATION_BUILD_NOTICE = 'Тестовая сборка, не для повседневной работы.';

function modelSummary(status: LocalModelStatus, remote: boolean): CommunityStatusResponse['gold']['models'] {
  const tested = status.state === 'ready' && status.tested === true;
  const release = INFERENCE_RELEASE.id;
  let state: CommunityModelState;
  let detail: string;
  if (status.state === 'ready') {
    state = 'ready';
    detail = tested ? 'Готово. Проверка пройдена.' : 'Загружено. Перед использованием нажмите Test with sample в настройках Gold.';
  } else if (status.state === 'downloading') {
    state = 'downloading';
    const percent = status.totalBytes > 0 ? Math.min(99, Math.floor(status.completedBytes / status.totalBytes * 100)) : null;
    detail = percent === null ? 'Загрузка.' : `Загрузка (${percent}%).`;
  } else if (status.state === 'error') {
    state = 'error';
    detail = 'Не удалось установить. Откройте настройки Gold и нажмите Download models, чтобы попробовать снова.';
  } else if (status.state === 'stopped') {
    state = 'missing';
    detail = 'Загрузка остановлена. Откройте настройки Gold и нажмите Download models — загрузка продолжится с того же места.';
  } else if (status.installedReleaseId !== undefined) {
    state = 'outdated';
    detail = `Установлены модели прошлой версии. Эта версия Gold работает с моделями ${release}: откройте настройки Gold, нажмите Download models, затем Test with sample.`;
  } else {
    state = 'missing';
    detail = 'Не загружено. Откройте настройки Gold, нажмите Download models, затем Test with sample.';
  }
  if (remote) detail = `Не нужно, пока черновики создаются на удалённом GPU. ${detail}`;
  if (status.verification?.validationOnly) detail = `${VALIDATION_BUILD_NOTICE} ${detail}`;
  return {
    status: state, tested, detail, release,
    downloadBytes: status.totalBytes > 0 ? status.totalBytes : INFERENCE_RELEASE.bundleTargetBytes,
    ...(state === 'outdated' ? { installedRelease: status.installedReleaseId } : {})
  };
}

const VOLUNTEER_DETAIL: Record<VolunteerStatus['state'], string> = {
  disabled: 'Выключено.',
  connecting: 'Подключение…',
  connected: 'Включено. Ожидание задач.',
  busy: 'Обрабатывает задачу.',
  error: 'Отключено. Подключится снова, когда сможет.'
};

export function createCommunityCenter(dependencies: CommunityCenterDependencies): CommunityCenter {
  const cache = new Map<string, { at: number; result: Promise<CommunityServerStatus> }>();

  function checkServer(target: ServerTarget): Promise<CommunityServerStatus> {
    const cacheKey = `${target.id} ${target.url}`;
    const cached = cache.get(cacheKey);
    if (cached && dependencies.now() - cached.at < COMMUNITY_SERVER_CACHE_MS) return cached.result;
    const result = (async (): Promise<CommunityServerStatus> => {
      const base = { id: target.id, label: target.label };
      try {
        const outcome = await target.check(AbortSignal.timeout(COMMUNITY_SERVER_TIMEOUT_MS));
        return { ...base, ok: true, checkedAt: new Date(dependencies.now()).toISOString(), ...outcome };
      } catch (error) {
        return { ...base, ok: false, checkedAt: new Date(dependencies.now()).toISOString(), detail: failureDetail(error) };
      }
    })();
    cache.set(cacheKey, { at: dependencies.now(), result });
    return result;
  }

  async function volunteerSummary(settings: ExtensionSettings): Promise<CommunityStatusResponse['gold']['volunteer']> {
    if (!dependencies.volunteeringAvailable) return { enabled: false, status: 'disabled', detail: 'Недоступно в этой тестовой сборке.' };
    if (!settings.volunteerInferenceEnabled) return { enabled: false, status: 'disabled', detail: VOLUNTEER_DETAIL.disabled };
    let status: VolunteerStatus | undefined;
    try {
      status = await dependencies.getVolunteerStatus();
    } catch {
      status = { state: 'error' };
    }
    const state = status && Object.hasOwn(VOLUNTEER_DETAIL, String(status.state)) ? status.state : 'error';
    return { enabled: true, status: state, detail: VOLUNTEER_DETAIL[state] };
  }

  async function communityStatus(): Promise<CommunityStatusResponse> {
    const settings = await dependencies.loadSettings();
    const [modelStatus, volunteer, servers] = await Promise.all([
      dependencies.getModelStatus().catch((): LocalModelStatus => ({ state: 'error', completedBytes: 0, totalBytes: 0 })),
      volunteerSummary(settings),
      Promise.all(serverTargets(settings, dependencies.fetch).map(checkServer))
    ]);
    return {
      ok: true,
      gold: {
        version: dependencies.version,
        provider: settings.executionLocation,
        models: modelSummary(modelStatus, settings.executionLocation === 'remote'),
        volunteer
      },
      servers
    };
  }

  async function handle(request: CommunityRequest): Promise<CommunityResponse> {
    const schemaContext = { version: dependencies.version, volunteeringAvailable: dependencies.volunteeringAvailable };
    switch (request.operation) {
      case 'communityStatus':
        return communityStatus();
      case 'settingsSchema':
        return { ok: true, schema: buildGoldSettingsSchema(await dependencies.loadSettings(), schemaContext) };
      case 'settingsUpdate': {
        const update = await applyGoldSettingsUpdate(await dependencies.loadSettings(), request.key, request.value, {
          volunteeringAvailable: dependencies.volunteeringAvailable,
          hasHostPermission: dependencies.hasHostPermission
        });
        if (!update.ok) return update;
        const saved = await dependencies.saveSettings(update.settings);
        return { ok: true, schema: buildGoldSettingsSchema(saved, schemaContext) };
      }
      case 'openOptions':
        await dependencies.openOptionsPage();
        return { ok: true };
    }
  }

  return { handle };
}
