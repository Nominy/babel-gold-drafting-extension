import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { DEFAULT_SETTINGS, PUBLIC_L0_BASE_URL, SETTINGS_STORAGE_KEY } from '../src/core/settings';
import { AI_BROKER_EXTERNAL_MESSAGE_TYPE, AI_BROKER_PORT_NAME, type AiBrokerPortMessage } from '../src/core/ai-broker-protocol';
import { applyGoldSettingsUpdate, buildGoldSettingsSchema } from '../src/core/community-settings';
import {
  COMMUNITY_SERVER_CACHE_MS,
  createCommunityCenter,
  type CommunityCenter,
  type CommunityCenterDependencies
} from '../src/background/community-center';
import type {
  CommunityResponse,
  CommunityStatusResponse,
  SettingsField,
  SettingsSchema
} from '../src/core/community-protocol';
import type { ExtensionSettings } from '../src/core/types';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import type { LocalModelStatus } from '../src/core/local-model-bundle';

const SECRET = 'sk-or-very-secret';
const REMOTE_SECRET = 'remote-very-secret';
const withSecrets: ExtensionSettings = { ...DEFAULT_SETTINGS, openRouterApiKey: SECRET, remoteInferenceApiKey: REMOTE_SECRET };
const context = { version: '0.4.1', volunteeringAvailable: true };

function fields(schema: SettingsSchema): Map<string, SettingsField> {
  return new Map(schema.groups.flatMap((group) => group.fields).map((field) => [field.key, field]));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('schema exposes user-facing Gold settings with lay labels and secrets only as status', () => {
  const schema = buildGoldSettingsSchema(withSecrets, context);
  assert.equal(schema.extension, 'gold');
  assert.equal(schema.version, '0.4.1');
  const text = JSON.stringify(schema);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(REMOTE_SECRET), false);
  const byKey = fields(schema);
  for (const key of byKey.keys()) assert.ok(key in DEFAULT_SETTINGS, `${key} is a Gold settings key`);
  assert.deepEqual(byKey.get('openRouterApiKey'), { key: 'openRouterApiKey', label: 'API-ключ OpenRouter', type: 'status', value: 'Сохранён' });
  assert.equal(byKey.get('remoteInferenceApiKey')?.type, 'status');
  for (const key of ['l0CustomBaseUrl', 'audioEnhancementBaseUrl', 'backendBaseUrl']) assert.equal(byKey.get(key)?.type, 'status');
  assert.equal(byKey.get('l0CustomBaseUrl')?.value, 'Бесплатный общий сервер');

  const place = byKey.get('executionLocation');
  assert.ok(place?.type === 'select');
  assert.equal(place.value, 'local');
  assert.deepEqual(place.options.map((option) => option.value), ['local', 'remote']);
  const decoder = byKey.get('localTextDecoder');
  assert.ok(decoder?.type === 'select');
  assert.deepEqual(decoder.options.map((option) => option.value), ['bundle', 'llm', 'ctc']);
  assert.deepEqual(byKey.get('backgroundDraftText'), {
    key: 'backgroundDraftText', label: 'Готовить текст черновика в фоне', type: 'boolean', value: false,
    help: 'После таймкодов модель текста заранее пишет текст для Draft. Занимает видеокарту, пока вы работаете; только для черновиков L1. Выключено: текст подготовится при нажатии Draft.'
  });
  const denoise = byKey.get('audioEnhancementBackend');
  assert.ok(denoise?.type === 'select');
  assert.deepEqual(denoise.options.map((option) => option.value), ['auto', 'swarm']);
  assert.equal(byKey.get('llmRefinementEnabled')?.value, false);
  const model = byKey.get('model');
  assert.ok(model?.type === 'text');
  assert.equal(model.disabled, true, 'polish options are inactive while polish is off');
  assert.equal(model.maxLength, 200);
  assert.equal(byKey.get('volunteerInferenceEnabled')?.type, 'boolean');
  assert.equal(byKey.get('volunteerInferenceEnabled')?.disabled, undefined);
  assert.equal(byKey.get('aiBrokerProvider')?.type, 'select');

  const remote = fields(buildGoldSettingsSchema({ ...withSecrets, executionLocation: 'remote', llmRefinementEnabled: true, openRouterApiKey: '' },
    { version: '0.4.1', volunteeringAvailable: false }));
  assert.equal(remote.get('localTextDecoder')?.disabled, true);
  assert.equal(remote.get('backgroundDraftText')?.disabled, true);
  assert.equal(remote.get('model')?.disabled, undefined);
  assert.equal(remote.get('openRouterApiKey')?.value, 'Не добавлен. Добавьте его в полных настройках.');
  assert.equal(remote.get('volunteerInferenceEnabled')?.disabled, true);
});

test('updates validate type and choices, reject unknown keys and secrets, and normalize like the options page', async () => {
  const allow = { volunteeringAvailable: true, hasHostPermission: async () => true };
  for (const [key, value, error] of [
    ['openRouterApiKey', 'sk-new', 'Ключи можно изменить только в полных настройках Gold.'],
    ['remoteInferenceApiKey', 'key', 'Ключи можно изменить только в полных настройках Gold.'],
    ['l0CustomBaseUrl', 'https://evil.example', 'Адреса серверов можно изменить только в полных настройках Gold.'],
    ['projectPreset', 'ru-gold-2sp-v1', 'В Gold нет такой настройки.'],
    ['__proto__', true, 'В Gold нет такой настройки.'],
    ['backgroundDraftText', 'true', 'Выберите «вкл.» или «выкл.».'],
    ['prepareDraftText', true, 'В Gold нет такой настройки.'],
    ['localTextDecoder', 'whisper', 'Выберите один из предложенных вариантов.'],
    ['executionLocation', 1, 'Выберите один из предложенных вариантов.'],
    ['model', 'x'.repeat(201), 'Текст должен быть не длиннее 200 символов.']
  ] as const) {
    assert.deepEqual(await applyGoldSettingsUpdate(withSecrets, key, value, allow), { ok: false, error }, key);
  }

  const prepared = await applyGoldSettingsUpdate(withSecrets, 'backgroundDraftText', true, allow);
  assert.ok(prepared.ok);
  assert.deepEqual(prepared.settings, { ...withSecrets, backgroundDraftText: true });
  const trimmed = await applyGoldSettingsUpdate(withSecrets, 'model', '  provider/model  ', allow);
  assert.ok(trimmed.ok && trimmed.settings.model === 'provider/model');
  const cleared = await applyGoldSettingsUpdate(withSecrets, 'model', '', allow);
  assert.ok(cleared.ok && cleared.settings.model === DEFAULT_SETTINGS.model);

  const checked: string[] = [];
  const deny = { volunteeringAvailable: true, hasHostPermission: async (url: string) => { checked.push(url); return false; } };
  const remote = await applyGoldSettingsUpdate(withSecrets, 'executionLocation', 'remote', deny);
  assert.equal(remote.ok, false);
  assert.match(!remote.ok ? remote.error : '', /полных настройках/);
  const swarm = await applyGoldSettingsUpdate(withSecrets, 'audioEnhancementBackend', 'swarm', deny);
  assert.equal(swarm.ok, false);
  assert.deepEqual(checked, [PUBLIC_L0_BASE_URL, PUBLIC_L0_BASE_URL]);
  assert.ok((await applyGoldSettingsUpdate(withSecrets, 'executionLocation', 'local', deny)).ok, 'local needs no permission');
  assert.deepEqual(await applyGoldSettingsUpdate(withSecrets, 'volunteerInferenceEnabled', true, { ...allow, volunteeringAvailable: false }),
    { ok: false, error: 'Помощь волонтёром недоступна в этой тестовой сборке.' });
});

function capabilities(overrides: Record<string, unknown> = {}) {
  return { ready: true, protocol: 'babel-shared-e2e-webgpu-v1', release: INFERENCE_RELEASE.id, provider: 'webgpu', audio: 'original',
    neuralCpuFallback: false, llm: false,
    operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: true, llm: true } }, ...overrides };
}

function harness(overrides: Partial<CommunityCenterDependencies> = {}) {
  let settings: ExtensionSettings = { ...withSecrets };
  let clock = Date.UTC(2026, 10, 2, 12, 0, 0);
  const fetched: string[] = [];
  const saved: ExtensionSettings[] = [];
  let opened = 0;
  let respond: (url: string) => Response | Promise<Response> = (url) => url.endsWith('/v1/e2e/capabilities')
    ? json(capabilities())
    : url.startsWith(DEFAULT_SETTINGS.backendBaseUrl + '/health')
      ? json({ ok: true, service: 'babel-review-backend' })
      : json({ ok: true, service: 'coordinator', swarm: { workers: 3, jobs: 1, queued: 0 } });
  const center = createCommunityCenter({
    version: '0.4.1',
    volunteeringAvailable: true,
    loadSettings: async () => settings,
    saveSettings: async (next) => { saved.push(next); settings = next; return next; },
    getModelStatus: async () => ({ state: 'ready', completedBytes: 10, totalBytes: 10, tested: true }),
    getVolunteerStatus: async () => ({ state: 'connected' }),
    hasHostPermission: async () => true,
    openOptionsPage: async () => { opened += 1; },
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      return respond(url);
    }) as typeof fetch,
    now: () => clock,
    ...overrides
  });
  return {
    center, fetched, saved,
    get opened() { return opened; },
    set settings(value: ExtensionSettings) { settings = value; },
    advance(ms: number) { clock += ms; },
    respondWith(next: (url: string) => Response | Promise<Response>) { respond = next; }
  };
}

async function status(center: CommunityCenter): Promise<CommunityStatusResponse> {
  const response = await center.handle({ type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1, operation: 'communityStatus' });
  assert.equal(response.ok, true);
  return response as CommunityStatusResponse;
}

test('communityStatus reports Gold, swarm stats and lay server failures, and caches checks for 30 seconds', async () => {
  const h = harness();
  const first = await status(h.center);
  assert.deepEqual(first.gold, {
    version: '0.4.1', provider: 'local',
    models: { status: 'ready', tested: true, detail: 'Готово. Проверка пройдена.', release: INFERENCE_RELEASE.id, downloadBytes: 10 },
    volunteer: { enabled: false, status: 'disabled', detail: 'Выключено.' }
  });
  assert.deepEqual(first.servers, [
    { id: 'review-backend', label: 'Сервер Gold', ok: true, checkedAt: '2026-11-02T12:00:00.000Z', detail: 'Работает.' },
    { id: 'swarm', label: 'Сеть волонтёров', ok: true, checkedAt: '2026-11-02T12:00:00.000Z',
      detail: 'Работает. Волонтёров: 3, задач в работе: 1, в очереди: 0.', stats: { workers: 3, jobs: 1, queued: 0 } }
  ]);
  assert.deepEqual(h.fetched, ['https://reviewgen.ovh/health', `${PUBLIC_L0_BASE_URL}/health`]);

  h.respondWith(() => { throw new TypeError('Failed to fetch'); });
  h.advance(COMMUNITY_SERVER_CACHE_MS - 1);
  assert.deepEqual((await status(h.center)).servers, first.servers, 'cached within 30 seconds');
  assert.equal(h.fetched.length, 2);

  h.advance(1);
  const offline = await status(h.center);
  assert.equal(h.fetched.length, 4);
  for (const server of offline.servers) {
    assert.equal(server.ok, false);
    assert.equal(server.detail, 'Не удаётся связаться. Проверьте подключение к интернету.');
    assert.equal(server.stats, undefined);
  }

  h.advance(COMMUNITY_SERVER_CACHE_MS);
  h.respondWith((url) => url.includes('reviewgen.ovh/health')
    ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
    : json({ ok: true, swarm: { workers: 'many' } }));
  const odd = await status(h.center);
  assert.deepEqual(odd.servers.map((server) => [server.ok, server.detail]), [
    [false, 'Не ответил вовремя. Попробуйте позже.'],
    [false, 'Работает, но не сообщил число волонтёров.']
  ]);

  h.advance(COMMUNITY_SERVER_CACHE_MS);
  h.respondWith(() => json({ error: 'down' }, 503));
  assert.deepEqual((await status(h.center)).servers.map((server) => server.detail),
    ['Сейчас не работает (ошибка 503).', 'Сейчас не работает (ошибка 503).']);
});

test('communityStatus checks Remote GPU only when it is selected and maps models and volunteering', async () => {
  const h = harness({
    getModelStatus: async () => ({ state: 'downloading', completedBytes: 25, totalBytes: 100 }),
    getVolunteerStatus: async () => ({ state: 'busy' })
  });
  h.settings = { ...withSecrets, executionLocation: 'remote', volunteerInferenceEnabled: true };
  const remote = await status(h.center);
  assert.equal(remote.gold.provider, 'remote');
  assert.deepEqual(remote.gold.models, { status: 'downloading', tested: false, release: INFERENCE_RELEASE.id, downloadBytes: 100,
    detail: 'Не нужно, пока черновики создаются на удалённом GPU. Загрузка (25%).' });
  assert.deepEqual(remote.gold.volunteer, { enabled: true, status: 'busy', detail: 'Обрабатывает задачу.' });
  assert.deepEqual(remote.servers.map((server) => [server.id, server.label, server.ok, server.detail]).at(-1),
    ['remote-gpu', 'Удалённый GPU', true, 'Работает и готов.']);
  assert.ok(h.fetched.includes(`${PUBLIC_L0_BASE_URL}/v1/e2e/capabilities`));

  const broken = harness({
    getModelStatus: async () => { throw new Error('cache gone'); },
    getVolunteerStatus: async () => { throw new Error('offscreen gone'); }
  });
  broken.settings = { ...withSecrets, executionLocation: 'remote', volunteerInferenceEnabled: true };
  broken.respondWith((url) => url.endsWith('/v1/e2e/capabilities') ? json({ ready: false })
    : url === 'https://reviewgen.ovh/health' ? json(['unexpected'])
      : json({ ok: false, service: 'coordinator', swarm: { workers: 0, jobs: 0, queued: 2 }, backendsAvailable: false }));
  const result = await status(broken.center);
  assert.deepEqual(result.gold.models, { status: 'error', tested: false, release: INFERENCE_RELEASE.id, downloadBytes: INFERENCE_RELEASE.bundleTargetBytes,
    detail: 'Не нужно, пока черновики создаются на удалённом GPU. Не удалось установить. Откройте настройки Gold и нажмите Download models, чтобы попробовать снова.' });
  assert.deepEqual(result.gold.volunteer, { enabled: true, status: 'error', detail: 'Отключено. Подключится снова, когда сможет.' });
  assert.deepEqual(result.servers.map((server) => [server.id, server.ok, server.detail]), [
    ['review-backend', false, 'Ответил в неожиданном формате.'],
    ['swarm', true, 'Работает. Волонтёров: 0, задач в работе: 0, в очереди: 2.'],
    ['remote-gpu', false, 'Сервер пока не готов. Попробуйте позже.']
  ]);

  const remoteDetail = async (body: unknown) => {
    const probe = harness();
    probe.settings = { ...withSecrets, executionLocation: 'remote' };
    probe.respondWith((url) => url.endsWith('/v1/e2e/capabilities') ? json(body) : json({ ok: true, swarm: { workers: 1, jobs: 0, queued: 0 } }));
    return (await status(probe.center)).servers.find((server) => server.id === 'remote-gpu');
  };
  const timingOnly = await remoteDetail(capabilities({ operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: false, llm: true } } }));
  assert.equal(timingOnly?.ok, true, 'timing works without LLM drafting capacity');
  assert.notEqual(timingOnly?.detail, 'Работает и готов.');
  const otherRelease = await remoteDetail(capabilities({ release: 'local-e2e-tag-v4g-2026-10-27-r1' }));
  assert.equal(otherRelease?.ok, false);
  assert.ok(otherRelease && /[а-я]/i.test(otherRelease.detail) && !otherRelease.detail.includes('Remote GPU'), 'explained in Russian');

  const local = harness({ getModelStatus: async () => ({ state: 'ready', completedBytes: 1, totalBytes: 1, tested: false }) });
  const localStatus = await status(local.center);
  assert.equal(localStatus.servers.some((server) => server.id === 'remote-gpu'), false);
  assert.deepEqual(localStatus.gold.models, { status: 'ready', tested: false, release: INFERENCE_RELEASE.id, downloadBytes: 1,
    detail: 'Загружено. Перед использованием нажмите Test with sample в настройках Gold.' });
});

test('communityStatus tells missing, stopped and outdated models apart and names the release to download', async () => {
  const models = async (modelStatus: LocalModelStatus) => (await status(harness({ getModelStatus: async () => modelStatus }).center)).gold.models;
  const missing = await models({ state: 'not-installed', completedBytes: 0, totalBytes: 0 });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.release, INFERENCE_RELEASE.id);
  assert.equal(missing.downloadBytes, INFERENCE_RELEASE.bundleTargetBytes);
  assert.equal(missing.installedRelease, undefined);

  const stopped = await models({ state: 'stopped', completedBytes: 5, totalBytes: 50 });
  assert.equal(stopped.status, 'missing');
  assert.equal(stopped.downloadBytes, 50);
  assert.notEqual(stopped.detail, missing.detail);

  const outdated = await models({ state: 'not-installed', completedBytes: 0, totalBytes: 0, installedReleaseId: 'local-e2e-tag-v4g-2026-10-27-r1' });
  assert.equal(outdated.status, 'outdated');
  assert.equal(outdated.tested, false);
  assert.equal(outdated.installedRelease, 'local-e2e-tag-v4g-2026-10-27-r1');
  assert.ok(outdated.detail?.includes(INFERENCE_RELEASE.id));

  const unnamed = await models({ state: 'not-installed', completedBytes: 0, totalBytes: 0, installedReleaseId: '' });
  assert.equal(unnamed.status, 'outdated');
  assert.equal(unnamed.installedRelease, '');
});

test('settingsUpdate saves through the store and returns the fresh schema; rejected updates save nothing', async () => {
  const h = harness();
  const base = { type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1 } as const;
  const rejected = await h.center.handle({ ...base, operation: 'settingsUpdate', key: 'openRouterApiKey', value: 'x' });
  assert.deepEqual(rejected, { ok: false, error: 'Ключи можно изменить только в полных настройках Gold.' });
  assert.equal(h.saved.length, 0);
  const updated = await h.center.handle({ ...base, operation: 'settingsUpdate', key: 'localTextDecoder', value: 'ctc' });
  assert.ok(updated.ok && 'schema' in updated);
  assert.equal(fields(updated.schema).get('localTextDecoder')?.value, 'ctc');
  assert.equal(h.saved[0]?.localTextDecoder, 'ctc');
  assert.equal(h.saved[0]?.openRouterApiKey, SECRET, 'secrets survive an unrelated update');
  assert.deepEqual(await h.center.handle({ ...base, operation: 'openOptions' }), { ok: true });
  assert.equal(h.opened, 1);
});

test('Community Center operations use the same external-message path as ping', async (t) => {
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  t.after(() => Object.assign(globalThis, { chrome: previousChrome, fetch: previousFetch }));
  type Listener = (...args: unknown[]) => unknown;
  const event = () => {
    const listeners: Listener[] = [];
    return { addListener: (listener: Listener) => { listeners.push(listener); }, removeListener() {},
      emit: (...args: unknown[]) => listeners.map((listener) => listener(...args)) };
  };
  const onMessageExternal = event();
  const onConnectExternal = event();
  const stored: Record<string, unknown> = { [SETTINGS_STORAGE_KEY]: withSecrets };
  let openedOptions = 0;
  const permissionChecks: unknown[] = [];
  Object.assign(globalThis, {
    fetch: async (input: RequestInfo | URL) => String(input).endsWith('/health') && !String(input).includes(PUBLIC_L0_BASE_URL)
      ? json({ ok: true }) : json({ ok: true, swarm: { workers: 1, jobs: 0, queued: 0 } }),
    chrome: {
      runtime: { onMessageExternal, onConnectExternal, onMessage: event(), onConnect: event(), onInstalled: event(),
        getManifest: () => ({ version: '9.9.9', content_scripts: [] }),
        openOptionsPage: async () => { openedOptions += 1; } },
      permissions: { contains: async (request: unknown) => { permissionChecks.push(request); return true; } },
      storage: { local: {
        get(_key: string, callback?: (items: object) => void) { if (callback) callback(stored); else return Promise.resolve(stored); },
        set(items: Record<string, unknown>, callback?: () => void) { Object.assign(stored, items); if (callback) callback(); else return Promise.resolve(); }
      } },
      tabs: { sendMessage: async () => { throw new Error('Tab unavailable'); } }
    }
  });
  // The service worker registers its listeners at import time, so it must load after the Chrome mock exists.
  await import('../src/background/ai-broker');
  const send = (payload: Record<string, unknown>): Promise<CommunityResponse> => {
    const { promise, resolve } = Promise.withResolvers<CommunityResponse>();
    const returned = onMessageExternal.emit({ type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1, ...payload }, {}, resolve);
    assert.equal(returned.length, 1);
    return promise;
  };

  const ping = await send({ operation: 'ping' }) as unknown as { ok: boolean };
  assert.equal(ping.ok, true);
  const schema = await send({ operation: 'settingsSchema', requestId: 'r1' });
  assert.ok(schema.ok && 'schema' in schema);
  assert.equal(schema.schema.version, '9.9.9');
  assert.equal(JSON.stringify(schema).includes(SECRET), false);

  const update = await send({ operation: 'settingsUpdate', key: 'executionLocation', value: 'remote' });
  assert.ok(update.ok && 'schema' in update);
  assert.equal(fields(update.schema).get('executionLocation')?.value, 'remote');
  assert.equal((stored[SETTINGS_STORAGE_KEY] as ExtensionSettings).executionLocation, 'remote');
  assert.equal((stored[SETTINGS_STORAGE_KEY] as ExtensionSettings).openRouterApiKey, SECRET);
  assert.deepEqual(permissionChecks, [{ origins: ['https://reviewgen.ovh/*'] }]);

  assert.deepEqual(await send({ operation: 'settingsUpdate', key: 'nope', value: true }), { ok: false, error: 'В Gold нет такой настройки.' });
  assert.deepEqual(await send({ operation: 'settingsUpdate', key: 'backgroundDraftText' }),
    { ok: false, error: 'Gold не понял этот запрос. Обновите Babel Helper и попробуйте снова.' });
  assert.deepEqual(await send({ operation: 'settingsSchema', extra: 1 }),
    { ok: false, error: 'Gold не понял этот запрос. Обновите Babel Helper и попробуйте снова.' });

  const health = await send({ operation: 'communityStatus' });
  assert.ok(health.ok && 'gold' in health);
  assert.equal(health.gold.version, '9.9.9');
  assert.equal(health.gold.provider, 'remote');
  assert.deepEqual(health.servers.map((server) => server.id), ['review-backend', 'swarm', 'remote-gpu']);

  assert.deepEqual(await send({ operation: 'openOptions' }), { ok: true });
  assert.equal(openedOptions, 1);

  const messages: AiBrokerPortMessage[] = [];
  const portMessage = event();
  onConnectExternal.emit({ name: AI_BROKER_PORT_NAME, sender: {}, onMessage: portMessage, onDisconnect: event(),
    postMessage: (message: AiBrokerPortMessage) => { messages.push(message); }, disconnect() {} });
  portMessage.emit({ type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1, operation: 'settingsSchema' });
  await waitForImmediate();
  assert.equal(messages.length, 1);
  const [portReply] = messages;
  assert.equal(portReply.type, 'error');
  assert.ok(portReply.type === 'error' && portReply.response.reason === 'unsupported-operation' && portReply.response.fallbackAllowed === false);
});
