import { INFERENCE_RELEASE } from '../src/core/inference-release';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import { assertLocalModelTestEvidence, boot, type OptionsDependencies } from '../src/options/options';
import { getCachedBundleDescriptor, type CachedBundleDescriptor } from '../src/core/local-model-bundle';
import { loadSettings } from '../src/core/settings';
import {
  LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
  LOCAL_MODEL_OFFSCREEN_VERSION,
  type LocalModelOffscreenRequest,
  type LocalModelSampleTestResult
} from '../src/core/local-model-offscreen-protocol';
import type { VolunteerStatus } from '../src/core/volunteer-protocol';

const SETTINGS_KEY = 'babel_gold_drafting_settings';
const POINTER_KEY = 'babel_gold_local_model_bundle_pointer';
const FIXED_BASE_URL = INFERENCE_RELEASE.modelBaseUrl;
const RELEASE_FILES: Record<string, string> = { ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources };
const REQUIRED_PATHS = Object.keys(RELEASE_FILES);

const SOURCE = {
  asrCheckpointSha256: '02cea9973d0e839f6a3eeca101b83a93f93a066c2da2e3ebfa176d57e61d84d3',
  cDenoiseCheckpointSha256: '0a01c3535fb66627b13f266bc59ab7b95c2aa85f7413a051d1e17294515ded5a',
  ensemble: INFERENCE_RELEASE.ensemble,
  baseModelFiles: { 'model.safetensors': '1'.repeat(64) }
};
type ReadyPointerFixture = {
  releaseId: string;
  version: number;
  cacheName: string;
  baseUrl: string;
  totalBytes: number;
  files: { path: string; bytes: number; sha256: string }[];
  source: typeof SOURCE;
  webgpuTestedAt?: number;
};
function readyPointer(cacheName: string, tested = false): ReadyPointerFixture {
  return { version: 4, releaseId: INFERENCE_RELEASE.id, cacheName, baseUrl: FIXED_BASE_URL, totalBytes: REQUIRED_PATHS.length,
    files: REQUIRED_PATHS.map((path) => ({ path, bytes: 1, sha256: RELEASE_FILES[path] })),
    source: SOURCE, ...(tested ? { webgpuTestedAt: 1 } : {}) };
}
function installReadyCache(pointer: ReadyPointerFixture, onMatch: (url: string) => void = () => {}) {
  const caseResult = { id: 'case', pass: true, comparisons: { logits: { pass: true, finite: true, maxAbs: 0.01, rmse: 0.001 } } };
  const manifest = { schema: INFERENCE_RELEASE.bundleSchema, releaseId: INFERENCE_RELEASE.id, targetBytes: INFERENCE_RELEASE.bundleTargetBytes,
    totalBytes: pointer.totalBytes, files: pointer.files, source: pointer.source, pass: true,
    validation: { numericExport: { pass: true, reportSha256: '2'.repeat(64), limits: { maxAbs: 0.2 }, cases: [caseResult], asr: [caseResult] },
      localEnsemble: { schema: 'babel-local-ensemble-browser-fp32-validation-v1',
        numericalContract: INFERENCE_RELEASE.numerics.contract, pass: true,
        textParity: { pass: true, exactRows: true, reportSha256: '3'.repeat(64), cases: 98 },
        browserParity: { pass: true, exactRows: true, referenceRuntime: INFERENCE_RELEASE.numerics.contract, reportSha256: '4'.repeat(64), cases: 98 },
        freshAudio: { pass: true, exactRows: true, reportSha256: '5'.repeat(64), cases: 1 },
        legacyCudaComparison: { pass: false, exactRows: false, reportSha256: INFERENCE_RELEASE.numerics.legacyReportSha256,
          ...INFERENCE_RELEASE.numerics.legacyComparison },
        eventParity: { pass: true, exactTags: true, reportSha256: '6'.repeat(64), tasks: 49, lanes: 98 } } } };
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
        return url.endsWith('/manifest.json')
          ? new Response(JSON.stringify(manifest))
          : new Response(new Uint8Array([0]));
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

function defaultSettings(localModelsEnabled = false): Record<string, unknown> {
  return {
    mode: 'advanced',
    backendBaseUrl: 'https://reviewgen.ovh',
    projectPreset: 'ru-gold-2sp-v1',
    openRouterApiKey: '',
    model: 'google/gemini-3-flash-preview',
    serviceTier: 'flex',
    reasoningEffort: 'low',
    aiBrokerProvider: 'auto',
    l0ReplacementPreviewEnabled: true,
    l0CustomBaseUrl:
      'https://reviewgen.ovh/a3f73d6cf25fa138be653daaf2d7cd0702c0b2d69c40fb9eaee4e07d4b067dd5',
    l0DontRunLlm: false,
    audioInputEnabled: true,
    audioEnhancementBackend: 'auto',
    localModelsEnabled,
    volunteerInferenceEnabled: false,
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
  assert.match(status.textContent ?? '', /Stopping download/);
  releaseRequest(new Response('{}'));
  await waitForLocalOperation(dom);
  assert.match(status.textContent ?? '', /Download stopped.*resume/);
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(download.disabled, false);
  assert.equal(stop.hidden, true);
  assert.equal(audio.disabled, true);
  download.click();
  await waitForImmediate();
  assert.equal(requests.length, 2, 'A stopped install can be resumed by the same Download button');
  releaseRequest(new Response('supplier unavailable', { status: 503 }));
  await waitForLocalOperation(dom);
  assert.match(status.textContent ?? '', /Model download failed.*503/);
  assert.equal(status.getAttribute('role'), 'alert');
  assert.equal(download.disabled, false);
  assert.equal(save.disabled, false);
  assert.equal(audio.disabled, true, 'A failed install must not enable audio testing');
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, false);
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
  assert.match(status.textContent ?? '', /Model download failed.*Host access is required/i);
  assert.equal(download.disabled, false);
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelTestAudio')!.disabled, true);
});

test('supplied public-domain sample unlocks enable only after successful inference against the fixed ready bundle', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const cacheName = 'babel-gold-local-models:bundle:installed';
  const storageData: Record<string, unknown> = {
    [SETTINGS_KEY]: { ...defaultSettings(false), volunteerInferenceEnabled: true },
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
  let completeEnsembleAudit = false;
  let denoiseProfileRuns = 0;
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
      return {
        text: 'тест прошёл',
        durationSeconds: 15,
        tokens: [],
        execution: {
          provider: 'webgpu', shaderF16: true, denoiseSteps: 4, observedNeuralCpuFallback: false,
          stageTimingsMs: {},
          asrCheckpointSha256: SOURCE.asrCheckpointSha256,
          cDenoiseCheckpointSha256: SOURCE.cDenoiseCheckpointSha256,
          bundleIdentity: (await getCachedBundleDescriptor(FIXED_BASE_URL))!.identity,
          runtimeBuildSha256: '5'.repeat(64), // Declared unit-test backend, not production GPU evidence.
          placementAudit: {
            method: 'sha256-bound-source-nodes-and-webgpu-dispatch-profile',
            auditScope: 'first-run-per-session', subsequentRuns: 'not-profiled',
            graphOptimizations: 'disabled', hostMetadataAllowed: true, cpuAttemptsPrevented: false,
            graphs: REQUIRED_PATHS.filter((path) => path.endsWith('.onnx') && (completeEnsembleAudit || !path.startsWith('ensemble/'))).map((path) => ({
              path, sha256: RELEASE_FILES[path], verifiedRuns: path === 'punctuation/denoise.fp16.onnx' ? denoiseProfileRuns : 1,
              requiredGpuNodes: 1, verifiedGpuNodes: 1, gpuPrograms: 1,
              allowedHostMetadataNodes: 1, storageAliasNodes: 1, constantNodes: 1
            }))
          },
          adapter: { isFallbackAdapter: false, shaderF16: true, vendor: 'unit-fixture', architecture: 'unit-fixture',
            device: 'unit-fixture', description: 'UI control fixture, not WebGPU proof',
            maxBufferSize: 1_000_000_000, maxStorageBufferBindingSize: 1_000_000_000 }
        }
      };
    },
    volunteerStatus: async () => ({ state: volunteerState })
  });

  const enabled = dom.window.document.querySelector<HTMLInputElement>('#localModelsEnabled');
  const volunteerEnabled = dom.window.document.querySelector<HTMLInputElement>('#volunteerInferenceEnabled');
  const suppliedTest = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]');
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]');
  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]');
  const volunteerStatus = dom.window.document.querySelector<HTMLElement>('[data-role="volunteer-status"]');
  assert.ok(enabled);
  assert.ok(volunteerEnabled);
  assert.equal(volunteerEnabled.checked, true);
  assert.ok(suppliedTest);
  assert.ok(status);
  assert.ok(save);
  assert.ok(volunteerStatus);
  assert.equal(enabled.disabled, true);
  assert.equal(suppliedTest.disabled, false);
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelTestAudio')!.disabled, false,
    'A verified ready bundle unlocks own-audio selection, but not activation before six-graph evidence');

  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 1);
  assert.equal(enabled.disabled, true);
  assert.match(status.textContent ?? '', /Local model test failed: inference rejected the sample/);

  inferenceSucceeds = true;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 2);
  assert.equal(enabled.disabled, true, 'The former three-graph audio test cannot enable the ensemble');
  assert.equal('webgpuTestedAt' in Object(storageData[POINTER_KEY]), false);
  completeEnsembleAudit = true;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 3);
  assert.equal(enabled.disabled, true, 'All six graphs must include a verified first-session run');
  assert.equal('webgpuTestedAt' in Object(storageData[POINTER_KEY]), false);
  denoiseProfileRuns = 1;
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 4);
  assert.equal(enabled.disabled, false);
  enabled.checked = true;
  enabled.dispatchEvent(new dom.window.Event('change'));
  save.click();
  await waitForImmediate();
  const storedSettings = storage.getStoredSettings();
  assert.equal(storedSettings?.localModelsEnabled, true);
  assert.equal('localModelBaseUrl' in (storedSettings ?? {}), false);
  volunteerEnabled.checked = false;
  volunteerEnabled.dispatchEvent(new dom.window.Event('change'));
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, true);
  assert.equal(storage.getStoredSettings()?.volunteerInferenceEnabled, false);
  assert.equal(enabled.checked, true);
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
  enabled.checked = false;
  enabled.dispatchEvent(new dom.window.Event('change'));
  assert.match(volunteerStatus.textContent ?? '', /Save Settings to stop new volunteer work/);
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, false);
  assert.match(volunteerStatus.textContent ?? '', /Not volunteering/);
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

  const enabled = dom.window.document.querySelector<HTMLInputElement>('#localModelsEnabled');
  const suppliedTest = dom.window.document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]');
  const status = dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]');
  assert.ok(enabled);
  assert.ok(suppliedTest);
  assert.ok(status);
  suppliedTest.click();
  await waitForLocalOperation(dom);
  assert.equal(inferenceCalls, 0);
  assert.equal(enabled.disabled, true);
  assert.match(status.textContent ?? '', /Babel model supplier returned HTTP 404/);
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
      l0ReplacementPreviewEnabled: false,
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

test('explicit Simple options save only the key without local setup or optional permissions', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const previousFetch = globalThis.fetch;
  const previousCaches = globalThis.caches;
  t.after(() => Object.assign(globalThis, { fetch: previousFetch, caches: previousCaches }));
  const storage = installChromeStorage({ [SETTINGS_KEY]: { ...defaultSettings(), mode: 'simple' } });
  let localSideEffects = 0;
  Object.assign(globalThis, {
    fetch: () => { localSideEffects += 1; throw new Error('No Simple setup fetch'); },
    caches: new Proxy({}, { get() { localSideEffects += 1; throw new Error('No Simple cache access'); } })
  });
  await boot({
    ...unusedDependencies(),
    volunteerStatus: async () => { localSideEffects += 1; throw new Error('No Simple volunteer worker'); }
  });
  const document = dom.window.document;
  const mode = document.querySelector<HTMLSelectElement>('#mode')!;
  const advanced = document.querySelector<HTMLFieldSetElement>('[data-role="advanced-settings"]')!;
  const simple = document.querySelector<HTMLElement>('[data-role="simple-settings"]')!;
  const key = document.querySelector<HTMLInputElement>('#openRouterApiKey')!;
  assert.equal(mode.value, 'simple');
  assert.equal(simple.hidden, false);
  assert.equal(advanced.hidden, true);
  assert.equal(advanced.disabled, true);
  key.value = ' simple-key ';
  document.querySelector<HTMLButtonElement>('[data-role="local-model-download"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-role="local-model-supplied-test"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'simple');
  assert.equal(storage.getStoredSettings()?.openRouterApiKey, 'simple-key');
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, false);
  assert.deepEqual(storage.getPermissionRequests(), []);
  assert.equal(localSideEffects, 0);
});

test('Simple saves preserve configured Advanced preferences and switching restores controls and permission behavior', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const previousFetch = globalThis.fetch;
  const previousCaches = globalThis.caches;
  t.after(() => Object.assign(globalThis, { fetch: previousFetch, caches: previousCaches }));
  const configured = {
    ...defaultSettings(true),
    mode: 'simple',
    backendBaseUrl: 'https://backend.example',
    l0CustomBaseUrl: 'http://localhost:9010',
    l0DontRunLlm: true,
    volunteerInferenceEnabled: true,
    model: 'configured/model',
    serviceTier: 'priority',
    reasoningEffort: 'xhigh',
    aiBrokerProvider: 'local-gemini-nano'
  };
  const cacheName = 'babel-gold-local-models:bundle:installed';
  const storage = installChromeStorage({
    [SETTINGS_KEY]: configured,
    [POINTER_KEY]: readyPointer(cacheName, true)
  });
  let cacheAccesses = 0;
  let workerRequests = 0;
  installReadyCache(readyPointer(cacheName, true), () => { cacheAccesses += 1; });
  Object.assign(globalThis, {
    fetch: () => { throw new Error('No setup network request expected'); }
  });
  await boot({
    ...unusedDependencies(),
    volunteerStatus: async () => { workerRequests += 1; return { state: 'connected' }; }
  });
  const document = dom.window.document;
  const selectMode = document.querySelector<HTMLSelectElement>('#mode')!;
  const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
  const key = document.querySelector<HTMLInputElement>('#openRouterApiKey')!;
  const localEnabled = document.querySelector<HTMLInputElement>('#localModelsEnabled')!;
  const model = document.querySelector<HTMLInputElement>('#model')!;
  key.value = 'new-key';
  save.click();
  await waitForImmediate();
  assert.deepEqual(storage.getStoredSettings(), { ...configured, openRouterApiKey: 'new-key' });
  assert.equal(cacheAccesses, 0);
  assert.equal(workerRequests, 0);
  assert.deepEqual(storage.getPermissionRequests(), []);

  selectMode.value = 'advanced';
  selectMode.dispatchEvent(new dom.window.Event('change'));
  await waitForImmediate();
  assert.equal(document.querySelector<HTMLFieldSetElement>('[data-role="advanced-settings"]')!.disabled, false);
  assert.equal(model.value, 'configured/model');
  assert.equal(localEnabled.checked, true);
  assert.equal(localEnabled.disabled, false);
  assert.ok(cacheAccesses > 0);

  model.value = 'edited/model';
  selectMode.value = 'simple';
  selectMode.dispatchEvent(new dom.window.Event('change'));
  const previousCacheAccesses = cacheAccesses;
  const previousWorkerRequests = workerRequests;
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.model, 'configured/model');
  assert.equal(model.value, 'edited/model');
  assert.equal(cacheAccesses, previousCacheAccesses);
  assert.equal(workerRequests, previousWorkerRequests);

  selectMode.value = 'advanced';
  selectMode.dispatchEvent(new dom.window.Event('change'));
  await waitForImmediate();
  localEnabled.checked = false;
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'advanced');
  assert.equal(storage.getStoredSettings()?.model, 'edited/model');
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, false);
  assert.deepEqual(storage.getPermissionRequests(), [['http://localhost:9010/*']]);
});

test('new Local mode exposes setup without requesting cloud permissions or activating untested weights', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storage = installChromeStorage({});
  let networkCalls = 0;
  Object.assign(globalThis, { fetch: async () => { networkCalls += 1; throw new Error('No automatic network'); } });
  await boot(unusedDependencies());
  const document = dom.window.document;
  assert.equal(document.querySelector<HTMLSelectElement>('#mode')!.value, 'local');
  assert.equal(document.querySelector<HTMLElement>('[data-role="local-model-setup"]')!.hidden, false);
  assert.equal(document.querySelector<HTMLElement>('[data-role="cloud-key-settings"]')!.hidden, true);
  assert.equal(document.querySelector<HTMLInputElement>('#openRouterApiKey')!.disabled, true);
  assert.equal(document.querySelector<HTMLInputElement>('#volunteerInferenceEnabled')!.checked, false);
  assert.equal(document.querySelector<HTMLInputElement>('#localModelsEnabled')!.disabled, true);
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'local');
  assert.equal(storage.getStoredSettings()?.volunteerInferenceEnabled, false);
  assert.equal(storage.getStoredSettings()?.localModelsEnabled, false);
  assert.equal(networkCalls, 0);
  assert.deepEqual(storage.getPermissionRequests(), []);
  assert.equal(document.querySelector<HTMLElement>('[data-role="gold-llm-settings"]')!.hidden, true);
  assert.equal(document.querySelector<HTMLInputElement>('#l0DontRunLlm')!.disabled, true);
  // Hidden remote controls cannot modify saved Cloud/Advanced preferences.
  document.querySelector<HTMLInputElement>('#openRouterApiKey')!.value = 'ignored-local-key';
  document.querySelector<HTMLInputElement>('#l0DontRunLlm')!.checked = true;
  document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.openRouterApiKey, '');
  assert.equal(storage.getStoredSettings()?.l0DontRunLlm, false);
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
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelsEnabled')!.disabled, true);
  assert.equal(dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]')!.getAttribute('role'), 'alert');
  assert.equal('webgpuTestedAt' in Object(data[POINTER_KEY]), false);
});

test('sample proof follows only the released graph declaration, including a five-graph merged decision release', () => {
  // Synthetic placement receipts exercise admission, not model/GPU inference.
  const graphs = INFERENCE_RELEASE.graphs as Record<string, string>;
  const original = { ...graphs };
  const legacy = { ...original };
  delete legacy['ensemble/decision.onnx'];
  legacy['ensemble/base.onnx'] ??= '5'.repeat(64);
  legacy['ensemble/surface.onnx'] ??= '6'.repeat(64);
  const candidate = Object.fromEntries(Object.entries(legacy).filter(([path]) =>
    path !== 'ensemble/base.onnx' && path !== 'ensemble/surface.onnx'));
  candidate['ensemble/decision.onnx'] = '7'.repeat(64);
  const descriptor = (pins: Record<string, string>): CachedBundleDescriptor => ({
    identity: 'fixture-identity', releaseId: INFERENCE_RELEASE.id,
    baseUrl: FIXED_BASE_URL, tested: false, source: SOURCE,
    files: Object.entries(pins).map(([path, sha256]) => ({ path, sha256, bytes: 1 })),
    totalBytes: Object.keys(pins).length
  });
  const proof = (pins: Record<string, string>): NonNullable<LocalModelSampleTestResult['execution']> => ({
    provider: 'webgpu', shaderF16: true, denoiseSteps: 4, observedNeuralCpuFallback: false,
    asrCheckpointSha256: SOURCE.asrCheckpointSha256, cDenoiseCheckpointSha256: SOURCE.cDenoiseCheckpointSha256,
    bundleIdentity: 'fixture-identity',
    runtimeBuildSha256: '5'.repeat(64), // Declared unit-test backend, not production GPU evidence.
    stageTimingsMs: {},
    adapter: { isFallbackAdapter: false, shaderF16: true, vendor: 'fixture', architecture: 'fixture',
      device: 'fixture', description: 'Admission fixture, not GPU proof',
      maxBufferSize: 1_000_000_000, maxStorageBufferBindingSize: 1_000_000_000 },
    placementAudit: {
      method: 'sha256-bound-source-nodes-and-webgpu-dispatch-profile',
      auditScope: 'first-run-per-session', subsequentRuns: 'not-profiled',
      graphOptimizations: 'disabled', hostMetadataAllowed: true, cpuAttemptsPrevented: false,
      graphs: Object.entries(pins).map(([path, sha256]) => ({
        path, sha256, verifiedRuns: 1, requiredGpuNodes: 1, verifiedGpuNodes: 1, gpuPrograms: 1,
        allowedHostMetadataNodes: 1, storageAliasNodes: 1, constantNodes: 1
      }))
    }
  });
  assert.equal(Object.keys(legacy).length, 6);
  assert.equal(Object.keys(candidate).length, 5);
  assert.doesNotThrow(() => assertLocalModelTestEvidence(proof(original), descriptor(original)));
  try {
    for (const path of Object.keys(graphs)) delete graphs[path];
    Object.assign(graphs, legacy);
    assert.doesNotThrow(() => assertLocalModelTestEvidence(proof(legacy), descriptor(legacy)));
    assert.throws(() => assertLocalModelTestEvidence(proof(candidate), descriptor(candidate)), /did not prove complete/);
    for (const path of Object.keys(graphs)) delete graphs[path];
    Object.assign(graphs, candidate);
    assert.doesNotThrow(() => assertLocalModelTestEvidence(proof(candidate), descriptor(candidate)));
    const complete = proof(candidate);
    const missingDecision = { ...complete, placementAudit: { ...complete.placementAudit,
      graphs: complete.placementAudit.graphs.filter(graph => graph.path !== 'ensemble/decision.onnx')
    } };
    assert.throws(() => assertLocalModelTestEvidence(missingDecision, descriptor(candidate)), /did not prove complete/);
    const wrongPins = { ...candidate, 'ensemble/decision.onnx': '8'.repeat(64) };
    assert.throws(() => assertLocalModelTestEvidence(proof(wrongPins), descriptor(wrongPins)), /did not prove complete/);
    assert.throws(() => assertLocalModelTestEvidence(proof(legacy), descriptor(legacy)), /did not prove complete/);
  } finally {
    for (const path of Object.keys(graphs)) delete graphs[path];
    Object.assign(graphs, original);
  }
  assert.doesNotThrow(() => assertLocalModelTestEvidence(proof(original), descriptor(original)));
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
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('#localModelsEnabled')!.disabled, true);
  assert.match(dom.window.document.querySelector<HTMLElement>('[data-role="local-model-status"]')!.textContent ?? '', /did not prove complete local ensemble/);
  assert.equal('webgpuTestedAt' in Object(data[POINTER_KEY]), false);
});

for (const mode of ['simple', 'advanced']) {
  test(`ZipEnhancer remote processing saves and reloads independently in ${mode} mode`, async (t) => {
    const dom = createDom();
    t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
    const configured = {
      ...defaultSettings(), mode, model: 'configured/model', reasoningEffort: 'xhigh',
      l0CustomBaseUrl: 'https://coordinator.example/base', l0ReplacementPreviewEnabled: false
    };
    const storage = installChromeStorage({ [SETTINGS_KEY]: configured });
    await boot(unusedDependencies());
    const document = dom.window.document;
    const backend = document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
    const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;
    assert.equal(backend.value, 'auto');
    assert.equal(backend.matches(':disabled'), false);
    assert.equal(backend.closest('[hidden], fieldset'), null);
    if (mode !== 'advanced') {
      document.querySelector<HTMLInputElement>('#l0CustomBaseUrl')!.value = 'https://unsaved.example';
      document.querySelector<HTMLInputElement>('#model')!.value = 'unsaved/model';
    }
    backend.value = 'swarm';
    save.click();
    await waitForImmediate();
    const remote = { ...configured, audioEnhancementBackend: 'swarm' };
    assert.deepEqual(storage.getStoredSettings(), remote);
    assert.deepEqual(await loadSettings(), remote);
    assert.deepEqual(storage.getPermissionRequests(), [['https://coordinator.example/*']]);
    assert.match(document.querySelector('[data-role="status"]')!.textContent ?? '', /next enhancement.*reload the current task/);

    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    const reopened = createDom();
    t.after(() => { reopened.window.dispatchEvent(new reopened.window.Event('pagehide')); reopened.window.close(); });
    await boot(unusedDependencies());
    const reloadedBackend = reopened.window.document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
    assert.equal(reloadedBackend.value, 'swarm');
    assert.equal(reopened.window.document.querySelector<HTMLSelectElement>('#mode')!.value, mode);
    reloadedBackend.value = 'auto';
    reopened.window.document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
    await waitForImmediate();
    assert.deepEqual(await loadSettings(), configured);
    assert.equal(storage.getPermissionRequests().length, 1);
  });

  test(`ZipEnhancer permission refusal preserves saved settings and the remote edit in ${mode} mode`, async (t) => {
    const dom = createDom();
    t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
    const configured = {
      ...defaultSettings(), mode, l0CustomBaseUrl: 'https://private-coordinator.example/base',
      l0ReplacementPreviewEnabled: false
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
    assert.match(document.querySelector('[data-role="status"]')!.textContent ?? '', /Host access is required.*remote ZipEnhancer/);
    assert.deepEqual(storage.getPermissionRequests(), [['https://private-coordinator.example/*']]);
  });
}

test('Local hides remote enhancement without deleting saved Cloud and Advanced preferences', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const previousCaches = globalThis.caches;
  t.after(() => Object.assign(globalThis, { caches: previousCaches }));
  const pointer = readyPointer('babel-gold-local-models:bundle:remote-options', true);
  installReadyCache(pointer);
  const configured = {
    ...defaultSettings(true), mode: 'advanced', volunteerInferenceEnabled: true,
    l0CustomBaseUrl: 'https://coordinator.example/base', audioEnhancementBackend: 'swarm'
  };
  const storage = installChromeStorage({ [SETTINGS_KEY]: configured, [POINTER_KEY]: pointer });
  await boot({ ...unusedDependencies(), volunteerStatus: async () => ({ state: 'connected' }) });
  const document = dom.window.document;
  const modeSelect = document.querySelector<HTMLSelectElement>('#mode')!;
  const backend = document.querySelector<HTMLSelectElement>('#audioEnhancementBackend')!;
  for (const mode of ['local', 'simple', 'advanced']) {
    modeSelect.value = mode;
    modeSelect.dispatchEvent(new dom.window.Event('change'));
    await waitForImmediate();
    assert.equal(backend.value, 'swarm');
    assert.equal(backend.matches(':disabled'), mode === 'local');
    assert.equal(document.querySelector<HTMLElement>('[data-role="enhancement-network-settings"]')!.hidden, mode === 'local');
    document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
    await waitForImmediate();
    assert.deepEqual(await loadSettings(), { ...configured, mode });
  }
  assert.deepEqual(storage.getPermissionRequests(), Array.from({ length: 2 }, () => ['https://coordinator.example/*']));
});

function deferredVolunteerStatuses(immediateFirst: boolean) {
  const pending: Array<(status: VolunteerStatus) => void> = [];
  let calls = 0;
  return {
    pending,
    volunteerStatus: (): Promise<VolunteerStatus> => {
      calls += 1;
      if (immediateFirst && calls === 1) return Promise.resolve({ state: 'connected' });
      const { promise, resolve } = Promise.withResolvers<VolunteerStatus>();
      pending.push(resolve);
      return promise;
    }
  };
}

test('a volunteer status that resolves after an unsaved participation change never replaces its Save notice', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  installChromeStorage({ [SETTINGS_KEY]: { ...defaultSettings(), mode: 'local', volunteerInferenceEnabled: true } });
  const statuses = deferredVolunteerStatuses(true);
  await boot({ ...unusedDependencies(), volunteerStatus: statuses.volunteerStatus });
  const document = dom.window.document;
  const volunteerEnabled = document.querySelector<HTMLInputElement>('#volunteerInferenceEnabled')!;
  const volunteerStatus = document.querySelector<HTMLElement>('[data-role="volunteer-status"]')!;
  assert.match(volunteerStatus.textContent ?? '', /Connected/);

  // A periodic refresh is still waiting for the worker when the user opts out.
  volunteerEnabled.dispatchEvent(new dom.window.Event('change'));
  assert.equal(statuses.pending.length, 1);
  volunteerEnabled.checked = false;
  volunteerEnabled.dispatchEvent(new dom.window.Event('change'));
  assert.match(volunteerStatus.textContent ?? '', /Save Settings to stop new volunteer work/);

  statuses.pending[0]!({ state: 'connected' });
  await waitForImmediate();
  assert.match(volunteerStatus.textContent ?? '', /Save Settings to stop new volunteer work/);
});

test('an earlier Save still awaiting host permission never overwrites a later completed Save', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storage = installChromeStorage({ [SETTINGS_KEY]: defaultSettings() });
  const permission = Promise.withResolvers<boolean>();
  chrome.permissions.request = (() => permission.promise) as typeof chrome.permissions.request;
  await boot({ ...unusedDependencies(), volunteerStatus: async () => ({ state: 'disabled' }) });
  const document = dom.window.document;
  const modeSelect = document.querySelector<HTMLSelectElement>('#mode')!;
  const save = document.querySelector<HTMLButtonElement>('[data-role="save"]')!;

  save.click(); // Advanced with the custom L0 endpoint asks for host access.
  await waitForImmediate();
  modeSelect.value = 'local';
  modeSelect.dispatchEvent(new dom.window.Event('change'));
  await waitForImmediate();
  save.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'local');

  permission.resolve(true);
  await waitForImmediate();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'local');
  assert.equal(modeSelect.value, 'local');
});

test('Save works while the initial volunteer status is still pending', async (t) => {
  const dom = createDom();
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  const storage = installChromeStorage({ [SETTINGS_KEY]: { ...defaultSettings(), mode: 'local', volunteerInferenceEnabled: true } });
  const statuses = deferredVolunteerStatuses(false);
  const booted = boot({ ...unusedDependencies(), volunteerStatus: statuses.volunteerStatus });
  for (let turn = 0; turn < 20 && !statuses.pending.length; turn++) await waitForImmediate();
  assert.equal(statuses.pending.length, 1);

  dom.window.document.querySelector<HTMLButtonElement>('[data-role="save"]')!.click();
  await waitForImmediate();
  assert.equal(storage.getStoredSettings()?.mode, 'local');

  statuses.pending[0]!({ state: 'connected' });
  await booted;
});
