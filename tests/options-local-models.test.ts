import { INFERENCE_RELEASE } from '../src/core/inference-release';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import type { OptionsDependencies } from '../src/options/options';
import type { CachedBundleDescriptor } from '../src/core/local-model-bundle';
import { createSyntheticPrivateBundle, SYNTHETIC_APPLICATION_SOURCE_SHA256 } from './fixtures/local-model-bundle';
// Intentionally exercise module initialization with private-build defines before settings is evaluated.
Object.assign(globalThis, { __BABEL_PRIVATE_VALIDATION_BUILD__: true, __BABEL_APPLICATION_SOURCE_SHA256__: SYNTHETIC_APPLICATION_SOURCE_SHA256 });
const TEST_BUNDLE = createSyntheticPrivateBundle('options-admission');
const { boot } = await import('../src/options/options');
const { assertLocalModelTestEvidence } = await import('../src/core/local-model-test-evidence');
const { getCachedBundleDescriptor, getLocalModelStatus } = await import('../src/core/local-model-bundle');
const { loadSettings, permitsPrivateLocalValidation, PUBLIC_L0_BASE_URL } = await import('../src/core/settings');
import {
  LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
  LOCAL_MODEL_OFFSCREEN_VERSION,
  type LocalModelOffscreenRequest,
  type LocalModelSampleTestResult
} from '../src/core/local-model-offscreen-protocol';

const SETTINGS_KEY = 'babel_gold_drafting_settings';
const POINTER_KEY = 'babel_gold_local_model_bundle_pointer';
const FIXED_BASE_URL = INFERENCE_RELEASE.modelBaseUrl;
const RELEASE_FILES: Record<string, string> = { ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources };
const REQUIRED_PATHS = Object.keys(RELEASE_FILES);

const SOURCE = { e2e: { ...INFERENCE_RELEASE.e2e } };
const GRAPH_PATHS = Object.keys(INFERENCE_RELEASE.graphs);
// A release shipping the LLM encoder patch also audits the in-memory LLM encoder graph.
const LLM_ENCODER_PATCH = 'e2e/llm-encoder.patch.bin';
const AUDITED_GRAPHS: Record<string, string> = LLM_ENCODER_PATCH in INFERENCE_RELEASE.resources
  ? { ...INFERENCE_RELEASE.graphs, 'e2e/llm-encoder.fp16.onnx': '6'.repeat(64) } : INFERENCE_RELEASE.graphs;
type ReadyPointerFixture = {
  releaseId: string;
  version: number;
  cacheName: string;
  baseUrl: string;
  totalBytes: number;
  files: { path: string; bytes: number; sha256?: string }[];
  source: typeof SOURCE;
  webgpuTestedAt?: number;
};
function readyPointer(cacheName: string, tested = false): ReadyPointerFixture {
  return { version: 6, releaseId: INFERENCE_RELEASE.id, cacheName, baseUrl: FIXED_BASE_URL, totalBytes: TEST_BUNDLE.manifest.totalBytes,
    files: TEST_BUNDLE.manifest.files.map(file => ({ ...file })),
    source: SOURCE, ...(tested ? { webgpuTestedAt: 1 } : {}) };
}
type ExecutionDiagnostic = NonNullable<LocalModelSampleTestResult['execution']>;
// Synthetic placement receipts exercise admission, not model/GPU inference.
function e2eExecution(bundleIdentity: string, graphs: Record<string, string> = AUDITED_GRAPHS, verifiedRuns = 1): ExecutionDiagnostic {
  return {
    provider: 'webgpu', shaderF16: true, observedNeuralCpuFallback: false,
    verification: null,
    audioInputs: [{ lane: 'test', decoder: 'native-wav', decodedSampleRate: 16000, exactNativeRate: true }],
    model: { architecture: 'babel-e2e-tag-webgpu-v1', releaseId: INFERENCE_RELEASE.id,
      checkpointSha256: SOURCE.e2e.checkpointSha256, graphSha256: SOURCE.e2e.graphSha256, sidecarSha256: SOURCE.e2e.sidecarSha256,
      frontendSha256: (SOURCE.e2e as Record<string, string>).frontendSha256,
      segmentationSha256: (SOURCE.e2e as Record<string, string>).segmentationSha256 },
    bundleIdentity,
    runtimeBuildSha256: '5'.repeat(64), // Declared unit-test backend, not production GPU evidence.
    applicationSourceSha256: SYNTHETIC_APPLICATION_SOURCE_SHA256,
    stageTimingsMs: {},
    // An LLM-text release's model test also runs its text decoder (ORT 1.30, outside the JSEP placement audit).
    ...'e2e/text-decoder.json' in INFERENCE_RELEASE.resources ? { textDecoder: { provider: 'webgpu', runtime: 'onnxruntime-web-1.30',
      declarationSha256: '7'.repeat(64), graph: 'lfm3/decoder_q8f16.onnx', precision: 'q8f16', requiredBufferBytes: 1, runs: 1, stopped: 1,
      lengthLimited: 0, generatedTokens: 4, prefillMs: 1, decodeMs: 1, decodeTokensPerSecond: 3000 } } : {},
    adapter: { isFallbackAdapter: false, shaderF16: true, vendor: 'unit-fixture', architecture: 'unit-fixture',
      device: 'unit-fixture', description: 'Admission fixture, not WebGPU proof',
      maxBufferSize: 1_000_000_000, maxStorageBufferBindingSize: 1_000_000_000 },
    placementAudit: {
      method: 'source-nodes-and-webgpu-dispatch-profile',
      auditScope: 'every-run', subsequentRuns: 'profiled',
      graphOptimizations: 'disabled', hostMetadataAllowed: true, cpuAttemptsPrevented: false,
      graphs: Object.entries(graphs).map(([path, sha256]) => ({
        path, sha256, verifiedRuns, executedRuns: verifiedRuns, requiredGpuNodes: 1, verifiedGpuNodes: 1, gpuPrograms: 1,
        allowedHostMetadataNodes: 1, storageAliasNodes: 1, constantNodes: 1
      }))
    }
  } as ExecutionDiagnostic;
}
function installReadyCache(pointer: ReadyPointerFixture, onMatch: (url: string) => void = () => {}) {
  const manifest = { schema: INFERENCE_RELEASE.bundleSchema, releaseId: INFERENCE_RELEASE.id, targetBytes: INFERENCE_RELEASE.bundleTargetBytes,
    totalBytes: pointer.totalBytes, files: pointer.files, source: pointer.source };
  let proof: Response | undefined = pointer.webgpuTestedAt
    ? new Response(JSON.stringify(pointer))
    : undefined;
  Object.assign(globalThis, { caches: {
    has: async (name: string) => name === pointer.cacheName,
    open: async () => ({
      keys: async () => [
        ...pointer.files.map(file => new Request(`${pointer.baseUrl}/${file.path}`)),
        new Request(`${pointer.baseUrl}/manifest.json`),
        ...(proof ? [new Request(`${pointer.baseUrl}/__bundle-pointer.json`)] : [])
      ],
      match: async (input: string | Request) => {
        const url = String(input);
        onMatch(url);
        if (url.endsWith('/__bundle-pointer.json')) return proof?.clone();
        if (url.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest));
        const content = TEST_BUNDLE.contents[url.slice(pointer.baseUrl.length + 1)];
        return content ? new Response(content) : undefined;
      },
      put: async (_input: string, response: Response) => { proof = response.clone(); }
    })
  } });
}
async function waitForLocalOperation(dom: JSDOM): Promise<void> {
  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
  if (!save.disabled) return;
  await new Promise<void>((resolve) => {
    const observer = new dom.window.MutationObserver(() => {
      if (!save.disabled) { observer.disconnect(); resolve(); }
    });
    observer.observe(save, { attributes: true, attributeFilter: ['disabled'] });
  });
}


function createDom(): JSDOM {
  const html = fs.readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'chrome-extension://test/options.html' });
  Object.assign(globalThis, {
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLProgressElement: dom.window.HTMLProgressElement
  });
  return dom;
}

function defaultSettings(): Record<string, unknown> {
  return {
    executionLocation: 'local',
    backendBaseUrl: 'https://reviewgen.ovh',
    projectPreset: 'ru-gold-2sp-v1',
    openRouterApiKey: '',
    model: 'google/gemini-3-flash-preview',
    serviceTier: 'flex',
    reasoningEffort: 'low',
    aiBrokerProvider: 'auto',
    l0CustomBaseUrl: PUBLIC_L0_BASE_URL,
    remoteInferenceApiKey: '',
    llmRefinementEnabled: false,
    audioInputEnabled: true,
    audioEnhancementBackend: 'auto',
    audioEnhancementBaseUrl: PUBLIC_L0_BASE_URL,
    volunteerInferenceEnabled: false,
    localTextDecoder: 'bundle',
    backgroundDraftText: false,
    multiSpeakerDrafts: 'silent'
  };
}

function installChromeStorage(storageData: Record<string, unknown>, permissionGranted = true): {
  getStoredSettings: () => Record<string, unknown> | undefined;
  getPermissionRequests: () => string[][];
} {
  let storedSettings: Record<string, unknown> | undefined;
  const permissionRequests: string[][] = [];
  Object.assign(globalThis, {
    chrome: {
      runtime: {},
      storage: {
        local: {
          get(_key: string | string[], callback?: (items: Record<string, unknown>) => void) {
            callback?.(storageData);
            return Promise.resolve(storageData);
          },
          set(items: Record<string, unknown>, callback?: () => void) {
            Object.assign(storageData, items);
            if (items[SETTINGS_KEY]) {
              storedSettings = items[SETTINGS_KEY] as Record<string, unknown>;
            }
            callback?.();
            return Promise.resolve();
          },
          remove(keys: string | string[]) {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
              delete storageData[key];
            }
            return Promise.resolve();
          }
        }
      },
      permissions: {
        request(options: { origins?: string[] }) {
          permissionRequests.push(options.origins ?? []);
          return Promise.resolve(permissionGranted);
        },
        remove: () => Promise.resolve(true)
      }
    }
  });
  return {
    getStoredSettings: () => storedSettings,
    getPermissionRequests: () => permissionRequests
  };
}

function unusedDependencies(): OptionsDependencies {
  return {
    fetchResource: async () => {
      throw new Error('sample fetch must not run');
    },
    transcribeAudio: async () => {
      throw new Error('inference must not run');
    }
  };
}

test('HTTP download locks operations, drains Stop, resumes and preserves visible failures', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storageData: Record<string, unknown> = { [SETTINGS_KEY]: defaultSettings() };
  const storage = installChromeStorage(storageData);
  let releaseRequest!: (response: Response) => void;
  const requests: string[] = [];
  Object.assign(globalThis, {
    caches: {
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        delete: async () => true,
        keys: async () => []
      }),
      keys: async () => [],
      delete: async () => true
    },
    fetch: (input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(input));
      return new Promise<Response>((resolve, reject) => {
        releaseRequest = (response) => {
          if (init?.signal?.aborted) reject(new DOMException('Download stopped', 'AbortError'));
          else resolve(response);
        };
      });
    }
  });
  await boot(unusedDependencies());
  const download = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-download"]')!;
  const stop = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-stop"]')!;
  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
  const remove = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-remove"]')!;
  const audio = dom.window.document.querySelector<HTMLInputElement>('#localModelTestAudio')!;
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]')!;
  assert.equal(dom.window.document.querySelector('[webkitdirectory]'), null);
  assert.equal(audio.disabled, true);
  download.click();
  await waitForImmediate();
  assert.equal(requests.length, 1, 'Real setup must request the HTTP manifest');
  assert.match(requests[0], /manifest\.json/);
  assert.deepEqual(storage.getPermissionRequests(), [[`${new URL(FIXED_BASE_URL).origin}/*`]]);
  assert.equal(download.disabled, true);
  assert.equal(save.disabled, true);
  assert.equal(remove.disabled, true);
  download.dispatchEvent(new dom.window.Event('click'));
  await waitForImmediate();
  assert.equal(requests.length, 1);
  stop.click();
  assert.equal(stop.disabled, true);
  assert.equal(save.disabled, true, 'Stop cannot unlock controls before setup drains');
  releaseRequest(new Response('{}'));
  await waitForLocalOperation(dom);
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(download.disabled, false);
  assert.equal(stop.hidden, true);
  assert.equal(audio.disabled, true);
  download.click();
  await waitForImmediate();
  assert.equal(requests.length, 2, 'A stopped install can be resumed by the same Download button');
  releaseRequest(new Response('supplier unavailable', { status: 503 }));
  await waitForLocalOperation(dom);
  assert.equal(status.getAttribute('role'), 'alert');
  assert.equal(download.disabled, false);
  assert.equal(save.disabled, false);
  assert.equal(audio.disabled, true, 'A failed install must not enable audio testing');
  assert.equal(storage.getStoredSettings()?.executionLocation, undefined, 'Setup never writes unrelated settings');
});

test('model supplier permission refusal is visible and never starts HTTP setup', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  installChromeStorage({ [SETTINGS_KEY]: defaultSettings() }, false);
  let requests = 0;
  Object.assign(globalThis, { fetch: async () => {
    requests += 1;
    throw new Error('HTTP must not run without permission');
  } });
  await boot(unusedDependencies());
  const download = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-download"]')!;
  download.click();
  await waitForLocalOperation(dom);
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]')!;
  assert.equal(requests, 0);
  assert.equal(status.getAttribute('role'), 'alert');
  assert.equal(download.disabled, false);
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelTestAudio')!.disabled, true);
});

test('supplied public-domain sample marks readiness only after complete current-bundle inference evidence', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const cacheName = 'babel-gold-local-models:bundle:installed';
  const storageData: Record<string, unknown> = {
    [SETTINGS_KEY]: { ...defaultSettings(), volunteerInferenceEnabled: true },
    [POINTER_KEY]: readyPointer(cacheName)
  };
  const storage = installChromeStorage(storageData);
  installReadyCache(readyPointer(cacheName));
  Object.assign(globalThis, {
    fetch: () => {
      throw new Error('model bundle network fetch must not run for a ready cached bundle');
    }
  });

  let inferenceSucceeds = false;
  let bundleMatches = false;
  let profileRuns = 0;
  let inferenceCalls = 0;
  let volunteerState: 'connected' | 'busy' | 'error' = 'connected';
  await boot({
    fetchResource: async () => {
      return new Response(new Uint8Array([82, 73, 70, 70]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' }
      });
    },
    transcribeAudio: async () => {
      inferenceCalls += 1;
      if (!inferenceSucceeds) {
        throw new Error('inference rejected the sample');
      }
      const execution = e2eExecution((await getCachedBundleDescriptor(FIXED_BASE_URL))!.identity, AUDITED_GRAPHS, profileRuns);
      return { text: 'тест прошёл', durationSeconds: 15, tokens: [],
        execution: bundleMatches ? execution : { ...execution, bundleIdentity: 'stale-installation' } };
    },
    volunteerStatus: async () => ({ state: volunteerState })
  });

  const volunteerEnabled = dom.window.document.querySelector<HTMLInputElement>('#volunteerInferenceEnabled');
  const suppliedTest = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]');
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]');
  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]');
  const volunteerStatus = dom.window.document.querySelector<HTMLElement>('[data-role="volunteer-status"]');
  assert.ok(volunteerEnabled);
  assert.equal(volunteerEnabled.checked, true);
  assert.equal(volunteerEnabled.disabled, true, 'private validation builds never run shared-coordinator jobs');
  assert.ok(suppliedTest);
  assert.ok(status);
  assert.ok(save);
  assert.ok(volunteerStatus);
  assert.equal(suppliedTest.disabled, false);
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelTestAudio')!.disabled, false,
    'A verified ready bundle unlocks own-audio selection, but not activation before e2e WebGPU evidence');

  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 1);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);

  inferenceSucceeds = true;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 2);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);
  bundleMatches = true;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 3);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);
  profileRuns = 1;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 4);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, true);
  assert.equal((await getCachedBundleDescriptor(FIXED_BASE_URL))!.verification, null,
    'hardware readiness does not manufacture a quality approval receipt');
  save.click();
  await waitForImmediate();
  const storedSettings = storage.getStoredSettings();
  assert.equal(storedSettings?.executionLocation, 'local');
  assert.equal('localModelBaseUrl' in (storedSettings ?? {}), false);
  volunteerEnabled.checked = false;
  volunteerEnabled.dispatchEvent(new dom.window.Event('change'));
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.executionLocation, 'local');
  assert.equal(storage.getStoredSettings()?.volunteerInferenceEnabled, true, 'private build preserves the stored public-build preference');
  volunteerEnabled.checked = true;
  volunteerEnabled.dispatchEvent(new dom.window.Event('change'));
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.volunteerInferenceEnabled, true);
  volunteerState = 'busy';
  save.click();
  await waitForImmediate();
  volunteerState = 'error';
  save.click();
  await waitForImmediate();
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.executionLocation, 'local');
});

test('supplied sample fetch failures are actionable and never run inference', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const cacheName = 'babel-gold-local-models:bundle:installed';
  const storageData: Record<string, unknown> = {
    [SETTINGS_KEY]: defaultSettings(),
    [POINTER_KEY]: readyPointer(cacheName)
  };
  installChromeStorage(storageData);
  installReadyCache(readyPointer(cacheName));
  let inferenceCalls = 0;
  await boot({
    fetchResource: async () => new Response('missing', { status: 404 }),
    transcribeAudio: async () => {
      inferenceCalls += 1;
      return { text: '', durationSeconds: 1, tokens: [] };
    }
  });

  const suppliedTest = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]');
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]');
  assert.ok(suppliedTest);
  assert.ok(status);
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 0);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);
  assert.equal(status.getAttribute('role'), 'alert');
});

test('settings controls use canonical enum normalization and retain unsaved edits on failure', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storageData = {
    [SETTINGS_KEY]: {
      ...defaultSettings(),
      serviceTier: 'priority',
      reasoningEffort: 'high',
      aiBrokerProvider: 'remote-openrouter',
      audioEnhancementBackend: 'invalid'
    }
  };
  const storage = installChromeStorage(storageData);
  await boot(unusedDependencies());
  const select = (id: string) => {
    const element = dom.window.document.querySelector<HTMLSelectElement>(`#${id}`);
    assert.ok(element);
    return element;
  };
  const serviceTier = select('serviceTier');
  const reasoningEffort = select('reasoningEffort');
  const provider = select('aiBrokerProvider');
  const enhancementBackend = select('audioEnhancementBackend');
  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]');
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="status"]');
  assert.ok(save);
  assert.ok(status);
  assert.equal(serviceTier.value, 'priority');
  assert.equal(reasoningEffort.value, 'high');
  assert.equal(provider.value, 'remote-openrouter');
  assert.equal(enhancementBackend.value, 'auto');

  // An unrecognized DOM selection must use the same fallback as persisted raw input.
  serviceTier.value = 'invalid';
  reasoningEffort.value = 'invalid';
  provider.value = 'invalid';
  enhancementBackend.value = 'invalid';
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.serviceTier, 'flex');
  assert.equal(storage.getStoredSettings()?.reasoningEffort, 'low');
  assert.equal(storage.getStoredSettings()?.aiBrokerProvider, 'auto');
  assert.equal(storage.getStoredSettings()?.audioEnhancementBackend, 'auto');
  assert.equal(serviceTier.value, 'flex');
  assert.equal(reasoningEffort.value, 'low');
  assert.equal(provider.value, 'auto');
  assert.equal(enhancementBackend.value, 'auto');

  serviceTier.value = 'default';
  reasoningEffort.value = 'xhigh';
  provider.value = 'local-gemini-nano';
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.serviceTier, 'default');
  assert.equal(storage.getStoredSettings()?.reasoningEffort, 'xhigh');
  assert.equal(storage.getStoredSettings()?.aiBrokerProvider, 'local-gemini-nano');

  Object.assign(globalThis.chrome.storage.local, {
    set() { throw new Error('Storage write failed'); }
  });
  serviceTier.value = 'priority';
  save.click();
  await waitForImmediate();
  assert.equal(status.getAttribute('role'), 'alert');
  assert.match(status.textContent ?? '', /Storage write failed/);
  assert.equal(serviceTier.value, 'priority');
  assert.equal(storage.getStoredSettings()?.serviceTier, 'default');
});

test('remote execution uses the included endpoint without local setup and permits a private override', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const previousFetch = globalThis.fetch, previousCaches = globalThis.caches;
  t.after(() => Object.assign(globalThis, { fetch: previousFetch, caches: previousCaches }));
  const storage = installChromeStorage({ [SETTINGS_KEY]: { ...defaultSettings(), executionLocation: 'remote' } });
  let localSideEffects = 0;
  Object.assign(globalThis, {
    fetch: () => { localSideEffects += 1; throw new Error('No remote options setup fetch'); },
    caches: new Proxy({}, { get() { localSideEffects += 1; throw new Error('No remote options cache access'); } })
  });
  await boot(unusedDependencies());
  const document = dom.window.document;
  assert.equal(document.querySelector<HTMLElement>('[data-role="local-model-setup"]')!.hidden, true);
  assert.equal(document.querySelector<HTMLElement>('[data-role="remote-settings"]')!.hidden, false);
  document.querySelector<HTMLButtonElement>('[data-role="local-model-download"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.l0CustomBaseUrl, PUBLIC_L0_BASE_URL);
  assert.equal(storage.getStoredSettings()?.executionLocation, 'remote');
  assert.equal(localSideEffects, 0);
  assert.deepEqual(storage.getPermissionRequests(), [['https://reviewgen.ovh/*']]);
  document.querySelector<HTMLInputElement>('#l0CustomBaseUrl')!.value = 'https://gpu.example/base';
  document.querySelector<HTMLInputElement>('#remoteInferenceApiKey')!.value = ' remote-secret ';
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.executionLocation, 'remote');
  assert.equal(storage.getStoredSettings()?.remoteInferenceApiKey, 'remote-secret');
  assert.equal(storage.getStoredSettings()?.llmRefinementEnabled, false);
  assert.deepEqual(storage.getPermissionRequests(), [['https://reviewgen.ovh/*'], ['https://gpu.example/*']]);
});

test('stored keys never enable refinement and independent opt-in preserves preferences across locations', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const configured = { ...defaultSettings(), openRouterApiKey: 'saved-key',
    remoteInferenceApiKey: 'remote-secret', model: 'configured/model', serviceTier: 'priority',
    reasoningEffort: 'xhigh', l0CustomBaseUrl: 'https://gpu.example/base' };
  const storage = installChromeStorage({ [SETTINGS_KEY]: configured });
  await boot(unusedDependencies());
  const document = dom.window.document;
  const refinement = document.querySelector<HTMLInputElement>('#llmRefinementEnabled')!;
  const fields = document.querySelector<HTMLFieldSetElement>('[data-role="llm-settings"]')!;
  const location = document.querySelector<HTMLSelectElement>('#executionLocation')!;
  const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
  assert.equal(refinement.checked, false);
  assert.equal(fields.hidden, true);
  assert.equal(fields.disabled, true);
  assert.equal(document.querySelector('#localModelsEnabled'), null);
  assert.equal(document.querySelector('#l0DontRunLlm'), null);
  assert.equal(document.querySelector('#mode'), null);
  refinement.checked = true;
  refinement.dispatchEvent(new dom.window.Event('change'));
  assert.equal(fields.hidden, false);
  assert.equal(fields.disabled, false);
  for (const executionLocation of ['local', 'remote', 'local']) {
    location.value = executionLocation;
    location.dispatchEvent(new dom.window.Event('change'));
    await waitForImmediate();
    save.click();
    await waitForImmediate();
    assert.deepEqual(storage.getStoredSettings(), { ...configured, executionLocation, llmRefinementEnabled: true });
  }
  refinement.checked = false;
  refinement.dispatchEvent(new dom.window.Event('change'));
  save.click();
  await waitForImmediate();
  assert.deepEqual(storage.getStoredSettings(), configured);
  assert.equal(fields.disabled, true);
});

test('one-click proofreading is explicit, saves the key and cannot silently stack with polish', async t => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storage = installChromeStorage({});
  await boot(unusedDependencies());
  const document = dom.window.document;
  const check = document.querySelector<HTMLSelectElement>('#draftProofreading')!;
  const polish = document.querySelector<HTMLInputElement>('#llmRefinementEnabled')!;
  const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
  assert.equal(check.value, 'off');
  check.value = 'hydrogen';
  check.dispatchEvent(new dom.window.Event('change'));
  assert.equal(document.querySelector<HTMLElement>('#draftKeyCard')!.hidden,false);
  save.click();
  await waitForImmediate();
  assert.notEqual(storage.getStoredSettings()?.draftProofreading, 'hydrogen');
  document.querySelector<HTMLInputElement>('#openRouterApiKey')!.value = 'test-key';
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.draftProofreading, 'hydrogen');
  assert.equal(storage.getStoredSettings()?.llmRefinementEnabled, false);
  polish.checked = true;
  polish.dispatchEvent(new dom.window.Event('change'));
  assert.equal(check.value, 'off');
});

test('new local defaults expose setup without network requests or untested readiness', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storage = installChromeStorage({});
  let networkCalls = 0;
  Object.assign(globalThis, { fetch: async () => { networkCalls += 1; throw new Error('No automatic network'); } });
  await boot(unusedDependencies());
  const document = dom.window.document;
  assert.equal(document.querySelector<HTMLSelectElement>('#executionLocation')!.value, 'local');
  assert.equal(document.querySelector<HTMLElement>('[data-role="local-model-setup"]')!.hidden, false);
  assert.equal(document.querySelector<HTMLFieldSetElement>('[data-role="llm-settings"]')!.disabled, true);
  assert.equal(document.querySelector<HTMLInputElement>('#llmRefinementEnabled')!.checked, false);
  assert.equal(document.querySelector<HTMLInputElement>('#volunteerInferenceEnabled')!.checked, false);
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.executionLocation, 'local');
  assert.equal(storage.getStoredSettings()?.llmRefinementEnabled, false);
  assert.equal(networkCalls, 0);
  assert.deepEqual(storage.getPermissionRequests(), []);
});

test('successful text without complete current-bundle WebGPU evidence cannot activate local models', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const cacheName = 'babel-gold-local-models:bundle:diagnostic-gate';
  const data: Record<string, unknown> = { [SETTINGS_KEY]: defaultSettings(), [POINTER_KEY]: readyPointer(cacheName) };
  installChromeStorage(data);
  installReadyCache(readyPointer(cacheName));
  await boot({
    fetchResource: async () => new Response(new Uint8Array([82, 73, 70, 70]), { headers: { 'content-type': 'audio/wav' } }),
    transcribeAudio: async () => ({ text: 'resolved text is not proof', durationSeconds: 1, tokens: [] })
  });
  dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]')!.click();
  await waitForLocalOperation(dom);
  assert.equal(dom.window.document.querySelector('#localModelsEnabled'), null);
  assert.equal(dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]')!.getAttribute('role'), 'alert');
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);
});

test('sample proof requires current-installation ownership and complete hardware GPU execution, not model hashes', () => {
  const descriptor = (pins: Record<string, string> = RELEASE_FILES, source = SOURCE): CachedBundleDescriptor => ({
    identity: 'fixture-identity', releaseId: INFERENCE_RELEASE.id,
    baseUrl: FIXED_BASE_URL, tested: false, source, verification: null,
    files: Object.entries(pins).map(([path, sha256]) => ({ path, sha256, bytes: TEST_BUNDLE.contents[path]?.byteLength ?? 1 })),
    totalBytes: Object.keys(pins).reduce((sum, path) => sum + (TEST_BUNDLE.contents[path]?.byteLength ?? 1), 0)
  });
  const proof = e2eExecution('fixture-identity');
  assert.equal(GRAPH_PATHS.length, 4);
  assert.doesNotThrow(() => assertLocalModelTestEvidence(proof, descriptor()));
  const differentHashes: ExecutionDiagnostic = {
    ...e2eExecution('fixture-identity', Object.fromEntries(Object.keys(AUDITED_GRAPHS).map(path => [path, '8'.repeat(64)]))),
    applicationSourceSha256: '0'.repeat(64),
    runtimeBuildSha256: '0'.repeat(64),
    model: { ...proof.model, checkpointSha256: '0'.repeat(64),
      graphSha256: '0'.repeat(64), sidecarSha256: '0'.repeat(64), frontendSha256: '0'.repeat(64),
      segmentationSha256: '0'.repeat(64) }
  };
  assert.doesNotThrow(() => assertLocalModelTestEvidence(differentHashes,
    descriptor({ ...RELEASE_FILES, [GRAPH_PATHS[0]]: '9'.repeat(64) },
      { e2e: { ...SOURCE.e2e, checkpointSha256: '1'.repeat(64) } })));
  const faults: Array<[string, ExecutionDiagnostic, CachedBundleDescriptor?]> = [
    ['missing diagnostic', undefined as unknown as ExecutionDiagnostic],
    ['other architecture', { ...proof, model: { ...proof.model, architecture: 'babel-other-v1' } } as unknown as ExecutionDiagnostic],
    ['unverified later run', { ...proof, placementAudit: { ...proof.placementAudit,
      graphs: proof.placementAudit.graphs.map(graph => ({ ...graph, executedRuns: graph.verifiedRuns + 1 })) } }],
    ['stale bundle', { ...proof, bundleIdentity: 'previous-identity' }],
    ['CPU fallback', { ...proof, observedNeuralCpuFallback: true } as unknown as ExecutionDiagnostic],
    ['fallback adapter', { ...proof, adapter: { ...proof.adapter, isFallbackAdapter: true } } as unknown as ExecutionDiagnostic],
    ['no placement graph', { ...proof, placementAudit: { ...proof.placementAudit, graphs: [] } }],
    ['extra placement graph', { ...proof, placementAudit: { ...proof.placementAudit,
      graphs: [...proof.placementAudit.graphs, { ...proof.placementAudit.graphs[0], path: 'e2e/extra.onnx' }] } }],
    ['unverified GPU nodes', { ...proof, placementAudit: { ...proof.placementAudit,
      graphs: proof.placementAudit.graphs.map(graph => ({ ...graph, verifiedGpuNodes: graph.requiredGpuNodes - 1 })) } }],
    ['unprofiled graph', e2eExecution('fixture-identity', AUDITED_GRAPHS, 0)],
    ['missing graph path', e2eExecution('fixture-identity', { [GRAPH_PATHS[0]]: RELEASE_FILES[GRAPH_PATHS[0]] })],
    ['missing descriptor graph', proof, descriptor(Object.fromEntries(Object.entries(RELEASE_FILES).filter(([path]) => path !== GRAPH_PATHS[0])))],
    ['missing audio provenance', { ...proof, audioInputs: [] }],
    ['invalid audio sample rate', { ...proof, audioInputs: [{ ...proof.audioInputs[0], decodedSampleRate: 0 }] }],
    ['no shader-f16', { ...proof, shaderF16: false } as unknown as ExecutionDiagnostic],
    ...LLM_ENCODER_PATCH in INFERENCE_RELEASE.resources ? [
      ['missing LLM encoder audit', e2eExecution('fixture-identity', INFERENCE_RELEASE.graphs)],
      ['LLM encoder audit without its patch', proof,
        descriptor(Object.fromEntries(Object.entries(RELEASE_FILES).filter(([path]) => path !== LLM_ENCODER_PATCH)))]
    ] as Array<[string, ExecutionDiagnostic, CachedBundleDescriptor?]> : [],
  ];
  for (const [name, execution, bundle] of faults) {
    assert.throws(() => assertLocalModelTestEvidence(execution, bundle ?? descriptor()), /didn’t fully run on your GPU/, name);
  }
  if ('e2e/text-decoder.json' in INFERENCE_RELEASE.resources) {
    for (const [name, execution] of [['no text decoder run', { ...proof, textDecoder: undefined }],
      ['zero text decoder runs', { ...proof, textDecoder: { ...proof.textDecoder!, runs: 0, stopped: 0 } }],
      ['unfinished text decoder run', { ...proof, textDecoder: { ...proof.textDecoder!, stopped: 0 } }]] as const) {
      assert.throws(() => assertLocalModelTestEvidence(execution, descriptor()), /didn’t run the LLM text model/, name);
    }
  }
});

test('default Options sample dependency sends audio to offscreen and does not trust text-only success', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const cacheName = 'babel-gold-local-models:bundle:default-sample-route';
  const data: Record<string, unknown> = { [SETTINGS_KEY]: defaultSettings(), [POINTER_KEY]: readyPointer(cacheName) };
  installChromeStorage(data);
  installReadyCache(readyPointer(cacheName));
  const requests: LocalModelOffscreenRequest[] = [];
  Object.assign(chrome.runtime, {
    sendMessage: async (message: LocalModelOffscreenRequest) => {
      requests.push(message);
      assert.equal(message.target, 'background');
      const envelope = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
        requestId: message.requestId, operation: message.operation, ok: true
      };
      if (message.operation === 'upload') return { ...envelope, result: {
        transferId: message.transferId, receivedChunks: message.chunkCount, complete: true
      } };
      if (message.operation === 'release') return { ...envelope, result: { released: true } };
      assert.equal(message.operation, 'sampleTest');
      if (message.operation === 'sampleTest') assert.equal(message.maxDurationSeconds, 15);
      return { ...envelope, result: { text: 'text is not hardware proof', durationSeconds: 1, tokens: [] } };
    }
  });
  await boot({
    fetchResource: async () => new Response(new Uint8Array([82, 73, 70, 70]), { headers: { 'content-type': 'audio/wav' } }),
    volunteerStatus: async () => ({ state: 'disabled' })
  });
  dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]')!.click();
  await waitForLocalOperation(dom);
  assert.deepEqual(requests.map(message => message.operation), ['upload', 'sampleTest', 'release']);
  assert.equal(dom.window.document.querySelector('#localModelsEnabled'), null);
  assert.equal((await getLocalModelStatus(FIXED_BASE_URL)).tested, false);
});

for (const executionLocation of ['local', 'remote']) {
  test(`ZipEnhancer remote processing saves and reloads independently in ${executionLocation}`, async (t) => {
    const dom = createDom();
    t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
    const configured = {
      ...defaultSettings(), executionLocation, model: 'configured/model', reasoningEffort: 'xhigh',
      l0CustomBaseUrl: 'https://asr.example/base', audioEnhancementBaseUrl: 'https://coordinator.example/base'
    };
    const storage = installChromeStorage({ [SETTINGS_KEY]: configured });
    await boot(unusedDependencies());
    const document = dom.window.document;
    const backend = document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
    const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
    assert.equal(backend.value, 'auto');
    assert.equal(backend.matches(':disabled'), false);
    assert.equal(backend.closest('[hidden], fieldset'), null);
    backend.value = 'swarm';
    backend.dispatchEvent(new dom.window.Event('change'));
    assert.equal(document.querySelector<HTMLElement>('[data-role="enhancement-remote-settings"]')!.hidden, false);
    assert.equal(document.querySelector<HTMLInputElement>('#audioEnhancementBaseUrl')!.value, 'https://coordinator.example/base');
    save.click();
    await waitForImmediate();
    const remote = { ...configured, audioEnhancementBackend: 'swarm' };
    assert.deepEqual(storage.getStoredSettings(), remote);
    assert.deepEqual(await loadSettings(), remote);
    assert.deepEqual(storage.getPermissionRequests(), [
      ...(executionLocation === 'remote' ? [['https://asr.example/*']] : []),
      ['https://coordinator.example/*']
    ]);

    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    const reopened = createDom();
    t.after(() => { reopened.window.dispatchEvent(new reopened.window.Event('pagehide')); reopened.window.close(); });
    await boot(unusedDependencies());
    const reloadedBackend = reopened.window.document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
    assert.equal(reloadedBackend.value, 'swarm');
    assert.equal(reopened.window.document.querySelector<HTMLSelectElement>('#executionLocation')!.value, executionLocation);
    reloadedBackend.value = 'auto';
    reloadedBackend.dispatchEvent(new reopened.window.Event('change'));
    assert.equal(reopened.window.document.querySelector<HTMLElement>('[data-role="enhancement-remote-settings"]')!.hidden, true);
    reopened.window.document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
    await waitForImmediate();
    assert.deepEqual(await loadSettings(), configured);
    assert.equal(storage.getPermissionRequests().length, executionLocation === 'remote' ? 3 : 1);
  });

  test(`ZipEnhancer permission refusal preserves saved settings and the remote edit in ${executionLocation}`, async (t) => {
    const dom = createDom();
    t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
    const configured = {
      ...defaultSettings(), executionLocation, l0CustomBaseUrl: 'https://asr.example/base',
      audioEnhancementBaseUrl: 'https://private-coordinator.example/base'
    };
    const storage = installChromeStorage({ [SETTINGS_KEY]: configured }, false);
    await boot(unusedDependencies());
    const document = dom.window.document;
    const backend = document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
    backend.value = 'swarm';
    document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
    await waitForImmediate();
    assert.equal(storage.getStoredSettings(), undefined);
    assert.deepEqual(await loadSettings(), configured);
    assert.equal(backend.value, 'swarm');
    assert.equal(document.querySelector('[data-role="status"]')!.getAttribute('role'), 'alert');
    assert.deepEqual(storage.getPermissionRequests(), [
      [executionLocation === 'remote' ? 'https://asr.example/*' : 'https://private-coordinator.example/*']
    ]);
  });
}

test('remote enhancement remains available independently of This PC ASR', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const previousCaches = globalThis.caches;
  t.after(() => Object.assign(globalThis, { caches: previousCaches }));
  const pointer = readyPointer('babel-gold-local-models:bundle:remote-options', true);
  installReadyCache(pointer);
  const configured = {
    ...defaultSettings(), executionLocation: 'remote', volunteerInferenceEnabled: true,
    l0CustomBaseUrl: 'https://asr.example/base', audioEnhancementBackend: 'auto',
    audioEnhancementBaseUrl: 'https://coordinator.example/base'
  };
  const storage = installChromeStorage({ [SETTINGS_KEY]: configured, [POINTER_KEY]: pointer });
  await boot({ ...unusedDependencies(), volunteerStatus: async () => ({ state: 'connected' }) });
  const document = dom.window.document;
  const locationSelect = document.querySelector<HTMLSelectElement>('#executionLocation')!;
  const backend = document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
  for (const executionLocation of ['local', 'remote', 'local']) {
    locationSelect.value = executionLocation;
    locationSelect.dispatchEvent(new dom.window.Event('change'));
    await waitForImmediate();
    assert.equal(backend.matches(':disabled'), false);
    assert.equal(document.querySelector<HTMLElement>('[data-role="enhancement-network-settings"]')!.hidden, false);
    backend.value = 'swarm';
    backend.dispatchEvent(new dom.window.Event('change'));
    assert.equal(document.querySelector<HTMLElement>('[data-role="enhancement-remote-settings"]')!.hidden, false);
    document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
    await waitForImmediate();
    assert.deepEqual(await loadSettings(), { ...configured, executionLocation, audioEnhancementBackend: 'swarm' });
  }
  assert.deepEqual(storage.getPermissionRequests(), [
    ['https://coordinator.example/*'], ['https://asr.example/*'],
    ['https://coordinator.example/*'], ['https://coordinator.example/*']
  ]);
});

test('a private build flag admits only the pinned loopback supplier of an unpublished release, never a public one', () => {
  // An unpublished (private-validation) release pins the loopback supplier; a published release pins a public URL.
  assert.equal(permitsPrivateLocalValidation('http://127.0.0.1:8798/local-model'), FIXED_BASE_URL === 'http://127.0.0.1:8798/local-model');
  assert.equal(permitsPrivateLocalValidation('https://models.example.test/local-model'), false);
  for (const mutate of [
    (url: URL) => { url.port = url.port === '8799' ? '8798' : '8799'; },
    (url: URL) => { url.search = '?private=true'; },
    (url: URL) => { url.username = 'owner'; },
    (url: URL) => { url.hash = '#approved'; },
    (url: URL) => { url.pathname = '/other-model'; }
  ]) {
    const url = new URL(FIXED_BASE_URL); mutate(url);
    assert.equal(permitsPrivateLocalValidation(url.toString()), false, url.toString());
  }
});
