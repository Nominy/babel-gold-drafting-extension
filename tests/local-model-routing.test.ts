import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { resolveBrokerCapabilities } from '../src/background/ai-broker';
import { generateConfiguredL0SegmentText } from '../src/content/ai-broker-content';
import {
  requestConfiguredL0Timing,
  type L0TimingGenerators
} from '../src/content/l0-timing-service';
import {
  generateConfiguredL0Draft,
  DraftingOverlayController,
  shouldRunGoldLlmAfterL0,
  type L0DraftGenerators
} from '../src/content/overlay';
import { DEFAULT_SETTINGS, LOCAL_MODEL_BASE_URL, SETTINGS_STORAGE_KEY, loadSettings, saveSettings } from '../src/core/settings';
import { dispatchTranscriptEvent, parseTranscriptEvent, TRANSCRIPT_REQUEST_EVENT, TRANSCRIPT_RESPONSE_EVENT, type TranscriptRequest } from '../src/core/transcript-protocol';
import type {
  CapturedAudioTrack,
  ExtensionSettings,
  TranscriptJob,
  TranscriptRow
} from '../src/core/types';
import type { L0DraftResponse, L0TimingResponse } from '@nominy/babel-inference-core/contracts';

const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
const localSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
const targetRow: TranscriptRow = {
  rowId: 'row-1',
  speakerKey: 'Speaker A',
  startSeconds: 10,
  endSeconds: 14,
  text: '',
  index: 0
};
const job: TranscriptJob = { jobId: 'task-1', rows: [targetRow] };
const tracks: CapturedAudioTrack[] = [
  {
    trackId: 'track-a',
    speakerKey: 'Speaker A',
    source: 'capture',
    blob: new Blob(['audio-a'], { type: 'audio/wav' }),
    mimeType: 'audio/wav'
  },
  {
    trackId: 'track-b',
    speakerKey: 'Speaker B',
    source: 'capture',
    blob: new Blob(['audio-b'], { type: 'audio/wav' }),
    mimeType: 'audio/wav'
  }
];
const timingResponse: L0TimingResponse = {
  taskId: 'task-1',
  tracks: [],
  summary: {},
  models: {}
};
const draftResponse: L0DraftResponse = {
  rows: [
    { id: 'generated-1', lane: 'speaker a', startSeconds: 10.5, endSeconds: 12, text: 'local text' }
  ],
  summary: {},
  models: {}
};

test('E2E timing uses the configured execution location without cloud fallback', async () => {
  const calls: string[] = [];
  const generators: L0TimingGenerators = {
    remote: async () => {
      calls.push('remote');
      return timingResponse;
    },
    local: async () => {
      calls.push('local');
      return timingResponse;
    }
  };

  assert.equal(await requestConfiguredL0Timing(settings, job, tracks, {}, generators), timingResponse);
  assert.deepEqual(calls, ['remote']);

  calls.length = 0;
  assert.equal(await requestConfiguredL0Timing(localSettings, job, tracks, {}, generators), timingResponse);
  assert.deepEqual(calls, ['local']);
  calls.length = 0;
  assert.equal(
    await requestConfiguredL0Timing(
      { ...localSettings, volunteerInferenceEnabled: false }, job, tracks, {}, generators
    ),
    timingResponse
  );
  assert.deepEqual(calls, ['local']);
});

test('E2E drafting surfaces a local failure without falling back to remote', async () => {
  let remoteCalls = 0;
  const remote = async () => {
    remoteCalls += 1;
    return draftResponse;
  };
  const successGenerators: L0DraftGenerators = {
    remote,
    local: async () => draftResponse
  };

  assert.equal(await generateConfiguredL0Draft(settings, job, successGenerators), draftResponse);
  assert.equal(remoteCalls, 1);

  const localError = new Error('local inference failed');
  const failureGenerators: L0DraftGenerators = {
    remote,
    local: async () => {
      throw localError;
    }
  };
  await assert.rejects(
    generateConfiguredL0Draft(localSettings, job, failureGenerators),
    (error) => error === localError
  );
  assert.equal(remoteCalls, 1);
});


test('segment redrafting uses the same execution location and surfaces remote failure without local fallback', async () => {
  const calls: string[] = [];
  const generators = {
    local: async () => { calls.push('local'); return 'shared local text'; },
    remote: async () => { calls.push('remote'); return 'shared remote text'; },
    withDraftText: async <T>(_settings: unknown, _job: unknown, render: () => Promise<T>) => {
      calls.push('draft text');
      return render();
    }
  };
  assert.equal(await generateConfiguredL0SegmentText(localSettings, job, targetRow, generators), 'shared local text');
  assert.equal(await generateConfiguredL0SegmentText(settings, job, targetRow, generators), 'shared remote text');
  assert.deepEqual(calls, ['draft text', 'local', 'remote']);
  const failure = new Error('Remote checkpoint does not match');
  await assert.rejects(generateConfiguredL0SegmentText(settings, job, targetRow, {
    local: async () => { assert.fail('Remote failure must not run local inference'); },
    remote: async () => { throw failure; },
    withDraftText: async () => { assert.fail('Remote segments never prepare Local draft text'); }
  }), error => error === failure);
});

test('E2E broker capability uses the fixed supplier readiness locally and a configured endpoint remotely', async () => {
  let statusCalls = 0;
  const defaultCapabilities = await resolveBrokerCapabilities(settings, async () => {
    statusCalls += 1;
    return { state: 'not-installed', completedBytes: 0, totalBytes: 1 };
  });
  assert.equal(defaultCapabilities.transcribeSegmentL0, true);
  assert.equal(statusCalls, 0);

  const notInstalledCapabilities = await resolveBrokerCapabilities(localSettings, async () => ({
    state: 'not-installed',
    completedBytes: 0,
    totalBytes: 1
  }));
  assert.equal(notInstalledCapabilities.transcribeSegmentL0, false);

  const readyCapabilities = await resolveBrokerCapabilities(localSettings, async (baseUrl) => {
    assert.equal(baseUrl, LOCAL_MODEL_BASE_URL);
    return {
      state: 'ready',
      completedBytes: 1,
      totalBytes: 1,
      tested: true
    };
  });
  assert.equal(readyCapabilities.transcribeSegmentL0, true);

  const failedStatusCapabilities = await resolveBrokerCapabilities(localSettings, async () => {
    throw new Error('cache unavailable');
  });
  assert.equal(failedStatusCapabilities.transcribeSegmentL0, false);

  for (const key of ['', 'saved-cloud-key']) {
    const ownTaskSettings = { ...DEFAULT_SETTINGS, openRouterApiKey: key, aiBrokerProvider: 'local-gemini-nano' as const };
    const untested = await resolveBrokerCapabilities(ownTaskSettings, async () => ({
      state: 'ready', completedBytes: 1, totalBytes: 1, tested: false
    }));
    assert.deepEqual(untested, { transcribeSegment: false, transcribeSegmentL0: false, redistributeText: false, punctuateText: false, enhanceAudio: true });
    const tested = await resolveBrokerCapabilities(ownTaskSettings, async () => ({
      state: 'ready', completedBytes: 1, totalBytes: 1, tested: true
    }));
    assert.deepEqual(tested, { transcribeSegment: true, transcribeSegmentL0: true, redistributeText: false, punctuateText: false, enhanceAudio: true });
  }
  for (const executionLocation of ['remote', 'local'] as const) {
    const capabilities = await resolveBrokerCapabilities({ ...DEFAULT_SETTINGS, executionLocation, openRouterApiKey: '' }, async () => {
      throw new Error('ASR is not installed');
    });
    assert.equal(capabilities.enhanceAudio, true, `Packaged enhancement is independent of ${executionLocation} ASR setup and paid keys`);
  }
});


test('legacy settings never enable remote execution or LLM refinement; opt-in LLM failure retains the model draft for retry', async (t) => {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/transcription?jobId=task-1' });
  const previous = { window: globalThis.window, document: globalThis.document, chrome: globalThis.chrome, fetch: globalThis.fetch };
  t.after(() => { dom.window.close(); Object.assign(globalThis, previous); });
  const stored: Record<string, unknown> = {
    [SETTINGS_STORAGE_KEY]: {
      mode: 'local', openRouterApiKey: ' saved-key ', l0DontRunLlm: false,
      localModelsEnabled: false, l0ReplacementPreviewEnabled: false,
      audioInputEnabled: false, backendBaseUrl: 'https://backend.example'
    }
  };
  let providerCalls = 0;
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    chrome: { runtime: {}, storage: { local: {
      get(_key: string, callback: (items: Record<string, unknown>) => void) { callback(stored); },
      set(items: Record<string, unknown>, callback: () => void) { Object.assign(stored, items); callback(); }
    } } },
    fetch: async () => { providerCalls += 1; return new Response('{"error":"Provider request observed, not sent"}', { status: 400 }); }
  });
  // The MAIN bridge always reports native, task-scoped identities.
  const nativeJob: TranscriptJob = { ...job, taskScoped: true };
  dom.window.document.addEventListener(TRANSCRIPT_REQUEST_EVENT, (event) => {
    const request = parseTranscriptEvent(event) as TranscriptRequest;
    const { requestId } = request;
    if (request.operation === 'capture') {
      dispatchTranscriptEvent(dom.window.document, TRANSCRIPT_RESPONSE_EVENT, { version: 1, requestId, ok: true, job: nativeJob });
    } else {
      assert.equal(request.operation, 'identity');
      const { rows: _rows, ...identity } = nativeJob;
      dispatchTranscriptEvent(dom.window.document, TRANSCRIPT_RESPONSE_EVENT, { version: 1, requestId, ok: true, identity });
    }
  });
  const local = await loadSettings();
  assert.equal(local.openRouterApiKey, 'saved-key');
  assert.equal(local.executionLocation, 'local');
  assert.equal(local.llmRefinementEnabled, false);
  assert.equal(shouldRunGoldLlmAfterL0(local), false);
  assert.deepEqual(await saveSettings(local), local);

  const controller = new DraftingOverlayController();
  const harness = controller as unknown as {
    runMagicDraft(): Promise<void>;
    runL0Replacement(job: TranscriptJob, settings: ExtensionSettings): Promise<TranscriptJob>;
    state: { capturedJob: TranscriptJob | null; draftResponse: unknown };
    refinementPending: boolean;
    retryRefinement(): Promise<void>;
    openDialog(): void; clearAudioGuard(): void; render(): void;
    setBusy(value: boolean): void; setButtonState(state: string, label: string): void;
    setStatus(message: string): void;
  };
  const statuses: string[] = [];
  harness.openDialog = () => {};
  harness.clearAudioGuard = () => {};
  harness.render = () => {};
  harness.setBusy = () => {};
  harness.setButtonState = () => {};
  harness.setStatus = (message) => { statuses.push(message); };
  let localDraftCalls = 0;
  const modelDraft = { draftRows: [], summary: { totalRows: 0, rewrittenRows: 0, unchangedRows: 0, failedRows: 0, anomalyCounts: {} },
    generationMeta: { model: 'shared-e2e', rulePackVersion: 'test', generatedAt: '2026-01-01' } };
  harness.runL0Replacement = async (captured, configured) => {
    await generateConfiguredL0Draft(configured, captured, {
      local: async () => { localDraftCalls += 1; return draftResponse; },
      remote: async () => { assert.fail('This PC must not use remote inference'); }
    });
    harness.state.draftResponse = modelDraft;
    return captured;
  };
  await harness.runMagicDraft();
  assert.equal(localDraftCalls, 1, 'all drafting starts with the shared model regardless of retained legacy preferences');
  assert.equal(providerCalls, 0);
  assert.equal(statuses.some((message) => message.includes('Provider request observed')), false);

  await saveSettings({ ...local, llmRefinementEnabled: true });
  await harness.runMagicDraft();
  assert.equal(localDraftCalls, 2, 'intentional refinement still starts from the shared model');
  assert.equal(providerCalls, 1, 'only explicit LLM opt-in reaches Gold transport');
  assert.equal(harness.state.draftResponse, modelDraft);
  assert.equal(harness.refinementPending, true);
  assert.ok(statuses.some(message => message.includes('Draft kept')));
  await harness.retryRefinement();
  assert.equal(localDraftCalls, 2, 'refinement retry never repeats completed model inference');
  assert.equal(providerCalls, 2);
  assert.equal(harness.state.draftResponse, modelDraft);
});

test('a saved OpenRouter key never provides a fallback for shared E2E failure', async () => {
  const failure = new Error('Local e2e-tag bundle is not ready');
  let remoteCalls = 0;
  await assert.rejects(generateConfiguredL0Draft({
    ...DEFAULT_SETTINGS, openRouterApiKey: 'saved-key', llmRefinementEnabled: false
  }, job, {
    local: async () => { throw failure; },
    remote: async () => { remoteCalls += 1; return draftResponse; }
  }), (error) => error === failure);
  assert.equal(remoteCalls, 0);
});
