import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS, isBrowserLocalMode, IS_PRIVATE_VALIDATION_BUILD,
  permitsPrivateLocalValidation, normalizeL0CustomBaseUrl, normalizeSettings,
  loadSettings, saveSettings, SETTINGS_STORAGE_KEY, PUBLIC_L0_BASE_URL, multiPeerMode
} from '../src/core/settings';

test('contract C-OPT-1: new and legacy profiles default to this PC with no LLM opt-in', () => {
  for (const input of [undefined, null, {}, { openRouterApiKey: 'saved-key' },
    ...['local', 'simple', 'advanced'].flatMap(mode => [false, true].map(l0DontRunLlm =>
      ({ mode, l0DontRunLlm, localModelsEnabled: true, openRouterApiKey: 'saved-key' })))]) {
    const settings = normalizeSettings(input);
    assert.equal(settings.executionLocation, 'local');
    assert.equal(settings.llmRefinementEnabled, false);
    assert.equal(isBrowserLocalMode(settings), true);
    for (const field of ['mode', 'localModelsEnabled', 'l0DontRunLlm', 'l0ReplacementPreviewEnabled']) assert.equal(field in settings, false);
  }
});

test('only explicit new fields select remote execution and LLM refinement independently', () => {
  for (const executionLocation of ['local', 'remote'] as const) {
    for (const llmRefinementEnabled of [false, true]) {
      const settings = normalizeSettings({ executionLocation, llmRefinementEnabled, mode: 'simple' });
      assert.equal(settings.executionLocation, executionLocation);
      assert.equal(settings.llmRefinementEnabled, llmRefinementEnabled);
      assert.equal(isBrowserLocalMode(settings), executionLocation === 'local');
    }
  }
  for (const value of [undefined, null, '', 'true', 1, {}, []]) {
    assert.equal(normalizeSettings({ llmRefinementEnabled: value }).llmRefinementEnabled, false);
    assert.equal(normalizeSettings({ executionLocation: value }).executionLocation, 'local');
  }
});

test('migration retains secrets and preferences but drops legacy controls and model source overrides', () => {
  const settings = normalizeSettings({
    mode: 'advanced', localModelsEnabled: true, l0DontRunLlm: false,
    backendBaseUrl: ' https://backend.example/ ', projectPreset: 'ru-gold-2sp-v1',
    openRouterApiKey: ' saved-key ', remoteInferenceApiKey: ' remote-key ', model: ' provider/model ',
    serviceTier: 'priority', reasoningEffort: 'xhigh', aiBrokerProvider: 'local-gemini-nano',
    l0ReplacementPreviewEnabled: false, l0CustomBaseUrl: ' https://old-ensemble.example/base///?ignored=1 ',
    audioInputEnabled: false, audioEnhancementBackend: 'swarm', volunteerInferenceEnabled: true, localTextDecoder: 'llm',
    localModelBaseUrl: 'https://untrusted.example', prepareDraftText: true
  });
  assert.deepEqual(settings, {
    executionLocation: 'local', llmRefinementEnabled: false,
    backendBaseUrl: 'https://backend.example', projectPreset: 'ru-gold-2sp-v1',
    openRouterApiKey: 'saved-key', remoteInferenceApiKey: 'remote-key', model: 'provider/model',
    serviceTier: 'priority', reasoningEffort: 'xhigh', aiBrokerProvider: 'local-gemini-nano',
    l0CustomBaseUrl: 'https://old-ensemble.example/base',
    audioEnhancementBaseUrl: 'https://old-ensemble.example/base',
    audioInputEnabled: false, audioEnhancementBackend: 'swarm', volunteerInferenceEnabled: true, localTextDecoder: 'llm',
    backgroundDraftText: false, multiSpeakerDrafts: 'silent'
  });
});

test('local text decoder: bundle default unless explicitly forced to ctc or llm', () => {
  assert.equal(normalizeSettings({}).localTextDecoder, 'bundle');
  for (const value of ['ctc', 'llm'] as const) assert.equal(normalizeSettings({ localTextDecoder: value }).localTextDecoder, value);
  for (const value of [undefined, null, '', 'LLM', 'auto', 1, true]) assert.equal(normalizeSettings({ localTextDecoder: value }).localTextDecoder, 'bundle');
});

test('contract C-GPU-1: background Draft text: off by default (the 0.4.2 prepareDraftText key is ignored), on only when explicitly turned on', () => {
  assert.equal(normalizeSettings({}).backgroundDraftText, false);
  assert.equal(normalizeSettings({ backgroundDraftText: true }).backgroundDraftText, true);
  assert.equal('prepareDraftText' in normalizeSettings({ prepareDraftText: true }), false);
  for (const value of [undefined, null, '', 'true', 1, false]) assert.equal(normalizeSettings({ backgroundDraftText: value }).backgroundDraftText, false);
  assert.equal(normalizeSettings({ prepareDraftText: true }).backgroundDraftText, false);
});

test('remote URL normalization strips secrets and preserves loopback HTTP', () => {
  for (const value of [undefined, null, '', 'not a URL', 'file:///tmp/engine']) assert.equal(normalizeL0CustomBaseUrl(value), '');
  assert.equal(normalizeL0CustomBaseUrl('http://localhost:9000///'), 'http://localhost:9000');
  assert.equal(normalizeL0CustomBaseUrl('https://user:secret@remote.example/base/?token=secret#secret'), 'https://remote.example/base');
  assert.equal(normalizeSettings({ remoteInferenceApiKey: true }).remoteInferenceApiKey, '');
});

test('public Remote GPU address is included without changing local execution or private endpoints', () => {
  const publicHttp = 'http://reviewgen.ovh/a3f73d6cf25fa138be653daaf2d7cd0702c0b2d69c40fb9eaee4e07d4b067dd5';
  const publicHttps = publicHttp.replace('http:', 'https:');
  for (const l0CustomBaseUrl of [undefined, null, '', publicHttp, `${publicHttp}/`]) {
    const local = normalizeSettings({ l0CustomBaseUrl });
    assert.equal(local.l0CustomBaseUrl, publicHttps);
    assert.equal(local.executionLocation, 'local');
    const remote = normalizeSettings({ executionLocation: 'remote', l0CustomBaseUrl });
    assert.equal(remote.l0CustomBaseUrl, publicHttps);
    assert.equal(remote.executionLocation, 'remote');
  }
  assert.equal(normalizeSettings({ l0CustomBaseUrl: 'https://private.example/api' }).l0CustomBaseUrl, 'https://private.example/api');
  assert.equal(normalizeSettings({ l0CustomBaseUrl: 'invalid-private-address' }).l0CustomBaseUrl, '');
  assert.equal(normalizeL0CustomBaseUrl(publicHttp.replace('reviewgen.ovh', 'reviewgen.ovh.evil.example')),
    publicHttp.replace('reviewgen.ovh', 'reviewgen.ovh.evil.example'));
});

test('enhancement coordinator migrates legacy URLs but never follows a new ASR endpoint', () => {
  assert.equal(DEFAULT_SETTINGS.audioEnhancementBaseUrl, PUBLIC_L0_BASE_URL);
  assert.equal(normalizeSettings({ l0CustomBaseUrl: 'https://legacy.example' }).audioEnhancementBaseUrl, 'https://legacy.example');
  for (const executionLocation of ['local', 'remote']) {
    assert.equal(normalizeSettings({ executionLocation, l0CustomBaseUrl: 'https://asr.example' }).audioEnhancementBaseUrl, PUBLIC_L0_BASE_URL);
    assert.equal(normalizeSettings({ executionLocation, l0CustomBaseUrl: 'https://asr.example',
      audioEnhancementBaseUrl: 'https://user:secret@enhance.example/base///?secret=1#secret'
    }).audioEnhancementBaseUrl, 'https://enhance.example/base');
  }
  assert.equal(normalizeSettings({ audioEnhancementBaseUrl: 'file:///invalid', l0CustomBaseUrl: 'https://legacy.example' }).audioEnhancementBaseUrl, PUBLIC_L0_BASE_URL);
});

test('volunteering and independent ZipEnhancer preferences preserve explicit choices only', () => {
  for (const executionLocation of ['local', 'remote']) {
    for (const audioEnhancementBackend of ['auto', 'swarm']) {
      const settings = normalizeSettings({ executionLocation, audioEnhancementBackend, volunteerInferenceEnabled: true });
      assert.equal(settings.audioEnhancementBackend, audioEnhancementBackend);
      assert.equal(settings.volunteerInferenceEnabled, true);
    }
  }
  for (const value of [undefined, null, '', 'true', 1]) assert.equal(normalizeSettings({ volunteerInferenceEnabled: value }).volunteerInferenceEnabled, false);
  for (const value of ['remote', true, 1, {}]) assert.equal(normalizeSettings({ audioEnhancementBackend: value }).audioEnhancementBackend, 'auto');
});

test('supported OpenRouter and Helper preferences normalize without enabling refinement', () => {
  for (const serviceTier of ['flex', 'default', 'priority']) assert.equal(normalizeSettings({ serviceTier }).serviceTier, serviceTier);
  assert.equal(normalizeSettings({ serviceTier: 'auto' }).serviceTier, 'flex');
  for (const reasoningEffort of ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']) assert.equal(normalizeSettings({ reasoningEffort }).reasoningEffort, reasoningEffort);
  assert.equal(normalizeSettings({ reasoningEffort: 'auto' }).reasoningEffort, 'low');
  for (const aiBrokerProvider of ['auto', 'remote-openrouter', 'local-gemini-nano']) assert.equal(normalizeSettings({ aiBrokerProvider }).aiBrokerProvider, aiBrokerProvider);
  assert.equal(normalizeSettings({ aiBrokerProvider: 'invalid' }).aiBrokerProvider, 'auto');
  assert.equal(normalizeSettings({ audioInputEnabled: false }).audioInputEnabled, false);
  assert.equal(normalizeSettings({ audioInputEnabled: 'true' }).audioInputEnabled, true);
});

test('raw settings work without Chrome and round-trip new fields without resurrecting legacy fields', async t => {
  const previousChrome = globalThis.chrome;
  t.after(() => Object.assign(globalThis, { chrome: previousChrome }));
  Object.assign(globalThis, { chrome: undefined });
  const input = { mode: 'advanced', openRouterApiKey: 'saved', executionLocation: 'remote', llmRefinementEnabled: true,
    remoteInferenceApiKey: 'remote-secret', l0CustomBaseUrl: 'http://localhost:9000', model: ' configured/model ' };
  const normalized = await saveSettings(input);
  const stored: Record<string, unknown> = {};
  Object.assign(globalThis, { chrome: { runtime: {}, storage: { local: {
    get(_key: string, callback: (items: Record<string, unknown>) => void) { callback(stored); },
    set(items: Record<string, unknown>, callback: () => void) { Object.assign(stored, items); callback(); }
  } } } });
  assert.equal((await loadSettings()).executionLocation, 'local');
  await saveSettings(input);
  assert.deepEqual(stored[SETTINGS_STORAGE_KEY], normalized);
  assert.deepEqual(await loadSettings(), normalized);
  for (const executionLocation of ['local', 'remote']) {
    const saved = await saveSettings({ ...await loadSettings(), executionLocation, audioEnhancementBackend: 'swarm' });
    assert.deepEqual(await loadSettings(), saved);
    assert.equal(saved.audioEnhancementBackend, 'swarm');
    assert.equal(saved.remoteInferenceApiKey, 'remote-secret');
    assert.equal(saved.llmRefinementEnabled, true);
  }
});

test('normal unbuilt settings deny private validation even for loopback suppliers', () => {
  assert.equal(IS_PRIVATE_VALIDATION_BUILD, false);
  assert.equal(permitsPrivateLocalValidation('http://127.0.0.1:8798/local-model'), false);
  assert.equal(permitsPrivateLocalValidation('https://localhost/local-model'), false);
});

test('3+ speaker drafts: silent by default, loudest or off only when chosen; off sends no multi-peer mode', () => {
  assert.equal(DEFAULT_SETTINGS.multiSpeakerDrafts, 'silent');
  assert.equal(normalizeSettings({}).multiSpeakerDrafts, 'silent');
  for (const value of ['loudest', 'off'] as const) assert.equal(normalizeSettings({ multiSpeakerDrafts: value }).multiSpeakerDrafts, value);
  for (const value of [undefined, null, '', 'Loudest', true, 1]) assert.equal(normalizeSettings({ multiSpeakerDrafts: value }).multiSpeakerDrafts, 'silent');
  assert.deepEqual((['silent', 'loudest', 'off'] as const).map(multiSpeakerDrafts => multiPeerMode({ multiSpeakerDrafts })),
    ['silent', 'loudest', undefined]);
});
