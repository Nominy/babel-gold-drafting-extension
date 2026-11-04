import { INFERENCE_RELEASE } from '../src/core/inference-release';
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { parseSegmentationModel } from '@nominy/babel-inference-core/e2e-shared';
import { createSyntheticPrivateBundle, type SyntheticPrivateBundle } from './fixtures/local-model-bundle';
import type { LocalModelProgress } from '../src/core/local-model-bundle';
// Exercise module initialization after private-build defines: a static import would evaluate settings before this test authority.
Object.assign(globalThis, { __BABEL_PRIVATE_VALIDATION_BUILD__: true });
const { LOCAL_MODEL_CACHE_NAME, getCachedLocalModelFile, getCachedBundleDescriptor, markLocalModelWebGpuTested,
  getLocalModelStatus, removeLocalModels, setupLocalModels } = await import('../src/core/local-model-bundle');

const REQUIRED_PATHS = Object.keys({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources });
const GRAPH_PATH = 'e2e/e2e-tag.fp16.onnx';
const SIDECAR_PATH = 'e2e/e2e-tag.json';


type ManifestFile = {
  path: string;
  bytes: number;
  sha256?: string;
};

type Manifest = {
  releaseId: string;
  schema: string;
  targetBytes: number;
  totalBytes: number;
  files: ManifestFile[];
  source: { e2e: Record<string, string> };
};

type BundleOptions = {
  graph?: Uint8Array<ArrayBuffer>;
  sidecar?: (graph: { sha256: string; bytes: number }) => unknown;
};

interface MemoryCacheEntry { body: ArrayBuffer; status: number; headers: Array<[string, string]> }

class MemoryCache {
  readonly entries = new Map<string, MemoryCacheEntry>();
  constructor(readonly maxEntryBytes = Number.POSITIVE_INFINITY) {}
  async keys(): Promise<Request[]> { return [...this.entries.keys()].map(url => new Request(url)); }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const entry = this.entries.get(requestKey(request));
    return entry ? new Response(entry.body, { status: entry.status, headers: entry.headers }) : undefined;
  }

  async delete(request: RequestInfo | URL): Promise<boolean> { return this.entries.delete(requestKey(request)); }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const body = await response.arrayBuffer();
    if (body.byteLength > this.maxEntryBytes) throw new TypeError('Cache.put() encountered a network error');
    this.entries.set(requestKey(request), { body, status: response.status, headers: [...response.headers] });
  }
}

class MemoryCacheStorage {
  readonly caches = new Map<string, MemoryCache>();
  maxEntryBytes = Number.POSITIVE_INFINITY;

  async open(cacheName: string): Promise<Cache> {
    let cache = this.caches.get(cacheName);
    if (!cache) {
      cache = new MemoryCache(this.maxEntryBytes);
      this.caches.set(cacheName, cache);
    }
    return cache as unknown as Cache;
  }

  async has(cacheName: string): Promise<boolean> {
    return this.caches.has(cacheName);
  }

  async delete(cacheName: string): Promise<boolean> {
    return this.caches.delete(cacheName);
  }

  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }
}

class MemoryStorageArea {
  readonly values: Record<string, unknown> = {};

  async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
    if (keys == null) {
      return { ...this.values };
    }
    const requestedKeys = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    return Object.fromEntries(
      requestedKeys
        .filter((key) => Object.hasOwn(this.values, key))
        .map((key) => [key, this.values[key]])
    );
  }

  async set(items: Record<string, unknown>): Promise<void> {
    // Match Chrome's storage serialization rather than preserving JS insertion order.
    Object.assign(this.values, JSON.parse(JSON.stringify(items, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
        : value)));
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      delete this.values[key];
    }
  }
}

type Harness = {
  cacheStorage: MemoryCacheStorage;
  storageArea: MemoryStorageArea;
  requestedUrls: string[];
  setBundle(baseUrl: string, manifest: Manifest, contents: Record<string, Uint8Array>): void;
};

function requestKey(request: RequestInfo | URL): string {
  return typeof request === 'string' || request instanceof URL ? request.toString() : request.url;
}

function bytes(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value);
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = await webcrypto.subtle.digest('SHA-256', value);
  return Buffer.from(digest).toString('hex');
}

async function createBundle(label: string,
  mutate?: (manifest: Manifest, contents: Record<string, Uint8Array>) => void | Promise<void>,
  options: BundleOptions = {}): Promise<SyntheticPrivateBundle> {
  const bundle = createSyntheticPrivateBundle(label, options);
  await mutate?.(bundle.manifest, bundle.contents);
  bundle.manifest.totalBytes = bundle.manifest.files.reduce((total, file) => total + file.bytes, 0);
  return bundle;
}

function installHarness(): Harness {
  const cacheStorage = new MemoryCacheStorage();
  const storageArea = new MemoryStorageArea();
  const requestedUrls: string[] = [];
  const responses = new Map<string, () => Response>();

  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    writable: true,
    value: cacheStorage as unknown as CacheStorage
  });
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    writable: true,
    value: webcrypto
  });
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: {
      storage: {
        local: storageArea
      }
    }
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request) => {
      const url = requestKey(input);
      requestedUrls.push(url);
      const response = responses.get(url);
      return response ? response() : new Response('not found', { status: 404 });
    }
  });

  return {
    cacheStorage,
    storageArea,
    requestedUrls,
    setBundle(baseUrl, manifest, contents) {
      responses.set(`${baseUrl}/manifest.json`, () =>
        new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      );
      for (const [path, content] of Object.entries(contents)) {
        responses.set(`${baseUrl}/${path}`, () =>
          new Response(content.slice(), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' }
          })
        );
      }
    }
  };
}

function enterOffscreenEnvironment(): void {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: { runtime: {} }
  });
}

function installedModelCache(harness: Harness): MemoryCache {
  const modelCaches = [...harness.cacheStorage.caches.entries()].filter(([cacheName]) =>
    cacheName.startsWith(`${LOCAL_MODEL_CACHE_NAME}:bundle:`)
  );
  assert.equal(modelCaches.length, 1);
  return modelCaches[0][1];
}

test('installs a complete bundle and reads only manifest-listed files from the ready cache', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('ready');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);

  const supplied = new URL(baseUrl);
  supplied.username = 'user'; supplied.password = 'password'; supplied.search = '?token=secret'; supplied.hash = '#fragment';
  supplied.pathname += '///';
  const status = await setupLocalModels(` ${supplied} `);
  assert.deepEqual(status, {
    state: 'ready',
    completedBytes: bundle.manifest.totalBytes,
    totalBytes: bundle.manifest.totalBytes,
    tested: false,
    source: bundle.manifest.source, verification: null
  });
  assert.equal(harness.requestedUrls[0], `${baseUrl}/manifest.json`);
  assert.ok(harness.requestedUrls.every((url) => !url.includes('password') && !url.includes('token=')));

  const cached = await getCachedLocalModelFile(GRAPH_PATH, baseUrl);
  assert.ok(cached);
  assert.deepEqual(
    new Uint8Array(await cached.arrayBuffer()),
    bundle.contents[GRAPH_PATH]
  );
  assert.equal(await getCachedLocalModelFile('not-in-manifest.bin', baseUrl), null);
  assert.equal((await getLocalModelStatus(`${baseUrl}/`)).state, 'ready');
  assert.equal(harness.cacheStorage.caches.size, 1);
});

test('models installed for another release report that release instead of plain not-installed', async () => {
  const harness = installHarness();
  const oldBaseUrl = 'https://reviewgen.ovh/browser-model/previous-release';
  const bundle = await createBundle('previous');
  harness.setBundle(oldBaseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(oldBaseUrl);

  assert.equal((await getLocalModelStatus(oldBaseUrl)).installedReleaseId, undefined);
  assert.deepEqual(await getLocalModelStatus(INFERENCE_RELEASE.modelBaseUrl),
    { state: 'not-installed', completedBytes: 0, totalBytes: 0, installedReleaseId: bundle.manifest.releaseId });
  await removeLocalModels();
  assert.deepEqual(await getLocalModelStatus(INFERENCE_RELEASE.modelBaseUrl), { state: 'not-installed', completedBytes: 0, totalBytes: 0 });
});

test('large downloads use bounded cache entries and resume a stopped file without downloading its prefix again', async () => {
  const harness = installHarness();
  harness.cacheStorage.maxEntryBytes = 16 * 1024 * 1024;
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const path = GRAPH_PATH;
  const graph = new Uint8Array(16 * 1024 * 1024 + 37);
  graph.fill(37);
  const bundle = await createBundle('ranged', undefined, { graph });
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);

  const fetchWithoutRanges = globalThis.fetch;
  const requestedRanges: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = requestKey(input);
    const range = new Headers(init?.headers).get('range');
    if (url !== `${baseUrl}/${path}` || !range) {
      return fetchWithoutRanges(input, init);
    }
    requestedRanges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match);
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(graph.slice(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${graph.byteLength}` }
    });
  };
  const progress: LocalModelProgress[] = [];
  const controller = new AbortController();
  await assert.rejects(setupLocalModels(baseUrl, (update) => {
    progress.push(update);
    if (update.currentPath === path && update.phase === 'saving' && update.fileBytes === 16 * 1024 * 1024) controller.abort();
  }, controller.signal), (error: Error) => error.name === 'AbortError');
  assert.equal(await getCachedBundleDescriptor(baseUrl), null);
  assert.equal((await getLocalModelStatus(baseUrl)).state, 'stopped');
  const status = await setupLocalModels(baseUrl, (update) => progress.push(update));

  assert.equal(status.state, 'ready');
  assert.deepEqual(requestedRanges, [
    'bytes=0-16777215',
    `bytes=16777216-${graph.byteLength - 1}`
  ]);
  assert.ok(progress.some((update) => update.currentPath === path && update.completedBytes === 16777216));
  const cached = await getCachedLocalModelFile(path, baseUrl);
  assert.ok(cached);
  assert.equal(await sha256(new Uint8Array(await cached.arrayBuffer())), await sha256(graph));
});

test('offscreen lookup discovers one complete manifest-backed bundle without chrome.storage', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-valid');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  enterOffscreenEnvironment();

  const cached = await getCachedLocalModelFile(
    GRAPH_PATH,
    `${baseUrl}///?ignored=true#fragment`
  );
  assert.ok(cached);
  assert.deepEqual(
    new Uint8Array(await cached.arrayBuffer()),
    bundle.contents[GRAPH_PATH]
  );
  assert.equal(
    await getCachedLocalModelFile(GRAPH_PATH, 'https://models.example.test/other'),
    null
  );
});

test('offscreen lookup rejects bundles without a matching manifest', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-missing-manifest');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  installedModelCache(harness).entries.delete(`${baseUrl}/manifest.json`);
  enterOffscreenEnvironment();

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
});

test('offscreen lookup rejects ambiguous complete caches for the same bundle URL', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-ambiguous');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);

  const source = installedModelCache(harness);
  const duplicate = (await harness.cacheStorage.open(
    `${LOCAL_MODEL_CACHE_NAME}:bundle:duplicate`
  )) as unknown as MemoryCache;
  for (const url of source.entries.keys()) {
    const response = await source.match(url);
    assert.ok(response);
    await duplicate.put(url, response);
  }
  const pointerResponse = await duplicate.match(`${baseUrl}/__bundle-pointer.json`);
  assert.ok(pointerResponse);
  const pointer = await pointerResponse.json();
  await duplicate.put(`${baseUrl}/__bundle-pointer.json`,
    new Response(JSON.stringify({ ...pointer, cacheName: `${LOCAL_MODEL_CACHE_NAME}:bundle:duplicate` })));
  enterOffscreenEnvironment();

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
});

test('offscreen lookup rejects a cached file that is not listed in the cached manifest', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-unlisted');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);

  const cache = installedModelCache(harness);
  await cache.put(`${baseUrl}/unlisted.bin`, new Response('unlisted', { status: 200 }));
  enterOffscreenEnvironment();

  assert.equal(await getCachedLocalModelFile('unlisted.bin', baseUrl), null);
});

test('offscreen lookup rejects a cache missing any manifest-listed file', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-incomplete');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);

  const cache = installedModelCache(harness);
  cache.entries.delete(`${baseUrl}/morphology/tables.json`);
  enterOffscreenEnvironment();

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
});

test('offscreen lookup rejects a cached manifest with an invalid schema', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('offscreen-invalid-manifest');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);

  const cache = installedModelCache(harness);
  await cache.put(
    `${baseUrl}/manifest.json`,
    new Response(JSON.stringify({ ...bundle.manifest, schema: 'unsupported-schema' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  );
  enterOffscreenEnvironment();

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
});

test('whole-bundle validation runs once per cache generation while each read still checks its chunks', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('validated-generation');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  const cache = installedModelCache(harness);
  let scans = 0;
  const keys = cache.keys.bind(cache);
  cache.keys = async () => { scans += 1; return keys(); };

  assert.equal((await getLocalModelStatus(baseUrl)).state, 'ready');
  assert.ok(await getCachedBundleDescriptor(baseUrl));
  for (const path of REQUIRED_PATHS) {
    const response = await getCachedLocalModelFile(path, baseUrl);
    assert.ok(response);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bundle.contents[path]);
  }
  assert.equal(scans, 1);

  const chunkUrl = `https://babel-model-cache.invalid/files-v1/${encodeURIComponent(bundle.manifest.files[0].path)}/0`;
  cache.entries.delete(chunkUrl);
  const damaged = await getCachedLocalModelFile(bundle.manifest.files[0].path, baseUrl);
  assert.ok(damaged);
  await assert.rejects(damaged.arrayBuffer(), /Cached model chunk is missing/);
  assert.equal(scans, 1);
});

test('concurrent file reads share generation validation and explicit install invalidates it', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('concurrent-generation');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  const cache = installedModelCache(harness);
  let scans = 0;
  const keys = cache.keys.bind(cache);
  cache.keys = async () => { scans += 1; return keys(); };

  const files = await Promise.all(REQUIRED_PATHS.map(async path => {
    const response = await getCachedLocalModelFile(path, baseUrl);
    assert.ok(response);
    return new Uint8Array(await response.arrayBuffer());
  }));
  assert.deepEqual(files, REQUIRED_PATHS.map(path => bundle.contents[path]));
  assert.equal(scans, 1);

  // Reinstalling explicitly rescans even when the manifest matches the active generation.
  await setupLocalModels(baseUrl);
  assert.equal(scans, 2);
  // The install's own rescan validated the new generation; later reads reuse it.
  assert.ok(await getCachedBundleDescriptor(baseUrl));
  assert.equal(scans, 2);
});

test('a removal in another extension realm invalidates this realm\'s validated generation', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('removed-elsewhere');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  assert.ok(await getCachedLocalModelFile(GRAPH_PATH, baseUrl));

  for (const name of await harness.cacheStorage.keys()) await harness.cacheStorage.delete(name);

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
  assert.equal(await getCachedBundleDescriptor(baseUrl), null);
  assert.equal((await getLocalModelStatus(baseUrl)).state, 'error');
});

test('migration reuses length-matched cached files across supplier URLs without manufacturing a GPU test', async () => {
  const harness = installHarness();
  const oldUrl = 'https://models.example.test/previous';
  const newUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('same-verified-bytes');
  const oldCache = await harness.cacheStorage.open(`${LOCAL_MODEL_CACHE_NAME}:bundle:old-supplier`);
  await oldCache.put(`${oldUrl}/manifest.json`, new Response(JSON.stringify(bundle.manifest)));
  for (const [name, content] of Object.entries(bundle.contents)) await oldCache.put(`${oldUrl}/${name}`, new Response(content));
  assert.equal(await getCachedBundleDescriptor(oldUrl), null, 'old supplier bytes are reusable but are not admitted');
  harness.requestedUrls.length = 0;
  harness.setBundle(newUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(newUrl);
  assert.deepEqual(harness.requestedUrls, [`${newUrl}/manifest.json`]);
  const descriptor = await getCachedBundleDescriptor(newUrl);
  assert.equal(descriptor?.releaseId, INFERENCE_RELEASE.id);
  assert.equal(descriptor?.tested, false);
  const graph = await getCachedLocalModelFile(GRAPH_PATH, newUrl);
  assert.ok(graph);
  assert.equal(await sha256(new Uint8Array(await graph.arrayBuffer())), bundle.manifest.files[0].sha256);
});

test('installer refuses the old quantized and distilled model bundle schema', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('old-bundle');
  bundle.manifest.schema = 'babel-browser-model-bundle-v4';
  bundle.manifest.targetBytes = 500_000_000;
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);

  await assert.rejects(setupLocalModels(baseUrl), Error);
  assert.deepEqual(await harness.cacheStorage.keys(), []);
});

test('a present storage area never falls back when its active pointer is missing', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('pointer-required');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  delete harness.storageArea.values['babel_gold_local_model_bundle_pointer'];

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
});

test('a replacement with changed graph bytes is not refused because of checksum metadata', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const original = await createBundle('original');
  harness.setBundle(baseUrl, original.manifest, original.contents);
  await setupLocalModels(baseUrl);
  const replacement = await createBundle('replacement', (_manifest, contents) => {
    contents[GRAPH_PATH][0] ^= 0x40;
  });
  harness.setBundle(baseUrl, replacement.manifest, replacement.contents);
  assert.equal((await setupLocalModels(baseUrl)).state, 'ready');
  const cached = await getCachedLocalModelFile(GRAPH_PATH, baseUrl);
  assert.ok(cached);
  assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), replacement.contents[GRAPH_PATH]);
});

test('a replacement size failure preserves the active cache', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const original = await createBundle('original-size');
  harness.setBundle(baseUrl, original.manifest, original.contents);
  await setupLocalModels(baseUrl);

  const corrupt = await createBundle('replacement-size', (manifest) => {
    manifest.files[0].bytes += 1;
  });
  harness.setBundle(baseUrl, corrupt.manifest, corrupt.contents);
  await assert.rejects(setupLocalModels(baseUrl), /has size .* expected/);

  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
  assert.equal((await getLocalModelStatus(baseUrl)).state, 'error');
});

test('rejects traversal before fetching or caching any manifest file', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('traversal', async (manifest, contents) => {
    const traversalContent = bytes('must never be fetched');
    manifest.files.push({
      path: '../outside.onnx',
      bytes: traversalContent.byteLength,
      sha256: await sha256(traversalContent)
    });
    contents['../outside.onnx'] = traversalContent;
  });
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);

  await assert.rejects(setupLocalModels(baseUrl), /Unsafe local model file path/);
  assert.deepEqual(harness.requestedUrls, [`${baseUrl}/manifest.json`]);
  assert.deepEqual(await harness.cacheStorage.keys(), []);
  assert.equal(await getCachedLocalModelFile('../outside.onnx', baseUrl), null);
});

test('an interrupted install clears stale progress while retaining resumable data', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const operationId = 'abandoned-first-install';
  const stagingCacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:${operationId}`;
  await harness.cacheStorage.open(stagingCacheName);
  await harness.storageArea.set({
    babel_gold_local_model_bundle_status: {
      baseUrl,
      operationId,
      startedAt: Date.now() - 31 * 60 * 1000,
      updatedAt: Date.now() - 31 * 60 * 1000,
      state: 'downloading',
      completedBytes: 123,
      totalBytes: 456,
      currentPath: REQUIRED_PATHS[0]
    }
  });

  assert.deepEqual(await getLocalModelStatus(baseUrl), {
    state: 'not-installed',
    completedBytes: 0,
    totalBytes: 0
  });
  assert.equal(await harness.cacheStorage.has(stagingCacheName), true);
  assert.equal(
    Object.hasOwn(harness.storageArea.values, 'babel_gold_local_model_bundle_status'),
    false
  );
});

test('a recent cross-context download remains live without an owner in this module realm', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const operationId = 'owned-by-another-extension-page';
  const stagingCacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:${operationId}`;
  await harness.cacheStorage.open(stagingCacheName);
  await harness.storageArea.set({
    babel_gold_local_model_bundle_status: {
      baseUrl,
      operationId,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      state: 'downloading',
      completedBytes: 123,
      totalBytes: 456,
      currentPath: REQUIRED_PATHS[0]
    }
  });

  assert.deepEqual(await getLocalModelStatus(baseUrl), {
    state: 'downloading',
    completedBytes: 123,
    totalBytes: 456,
    currentPath: REQUIRED_PATHS[0],
    error: undefined
  });
  assert.equal(await harness.cacheStorage.has(stagingCacheName), true);
  assert.equal(
    Object.hasOwn(harness.storageArea.values, 'babel_gold_local_model_bundle_status'),
    true
  );
});

test('an interrupted replacement reports the complete active bundle and preserves its cache', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const original = await createBundle('active-before-interruption');
  harness.setBundle(baseUrl, original.manifest, original.contents);
  await setupLocalModels(baseUrl);
  const activePointer = harness.storageArea.values[
    'babel_gold_local_model_bundle_pointer'
  ] as { cacheName: string };
  const operationId = 'abandoned-replacement';
  const stagingCacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:${operationId}`;
  await harness.cacheStorage.open(stagingCacheName);
  await harness.storageArea.set({
    babel_gold_local_model_bundle_status: {
      baseUrl,
      operationId,
      startedAt: Date.now() - 31 * 60 * 1000,
      updatedAt: Date.now() - 31 * 60 * 1000,
      state: 'downloading',
      completedBytes: 321,
      totalBytes: 654,
      currentPath: REQUIRED_PATHS[1]
    }
  });

  assert.deepEqual(await getLocalModelStatus(baseUrl), {
    state: 'ready',
    completedBytes: original.manifest.totalBytes,
    totalBytes: original.manifest.totalBytes,
    tested: false,
    source: original.manifest.source, verification: null
  });
  assert.equal(await harness.cacheStorage.has(activePointer.cacheName), true);
  assert.equal(await harness.cacheStorage.has(stagingCacheName), true);
  assert.equal(
    Object.hasOwn(harness.storageArea.values, 'babel_gold_local_model_bundle_status'),
    false
  );
});

test('a live current download continues to report its stored progress', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('live-progress');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  const firstFileUrl = `${baseUrl}/${REQUIRED_PATHS[0]}`;
  const regularFetch = globalThis.fetch;
  let releaseFirstFile!: () => void;
  const firstFileReleased = new Promise<void>((resolve) => {
    releaseFirstFile = resolve;
  });
  let markFirstFileRequested!: () => void;
  const firstFileRequested = new Promise<void>((resolve) => {
    markFirstFileRequested = resolve;
  });
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (requestKey(input) === firstFileUrl) {
      markFirstFileRequested();
      await firstFileReleased;
    }
    return regularFetch(input, init);
  };

  const setup = setupLocalModels(baseUrl);
  await firstFileRequested;
  assert.deepEqual(await getLocalModelStatus(baseUrl), {
    state: 'downloading',
    completedBytes: 0,
    totalBytes: bundle.manifest.totalBytes,
    currentPath: REQUIRED_PATHS[0],
    error: undefined
  });
  releaseFirstFile();
  await setup;
});

test('remove clears the active pointer, readiness, and every model cache', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('remove');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  await harness.cacheStorage.open(`${LOCAL_MODEL_CACHE_NAME}:orphaned-stage`);
  await harness.cacheStorage.open(LOCAL_MODEL_CACHE_NAME);

  await removeLocalModels();

  assert.deepEqual(await getLocalModelStatus(baseUrl), {
    state: 'not-installed',
    completedBytes: 0,
    totalBytes: 0
  });
  assert.equal(await getCachedLocalModelFile(GRAPH_PATH, baseUrl), null);
  assert.deepEqual(await harness.cacheStorage.keys(), []);
  assert.deepEqual(harness.storageArea.values, {});
});

test('download progress is monotonic and identifies the current sequential file', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('progress');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  const progress: LocalModelProgress[] = [];

  await setupLocalModels(baseUrl, (update) => progress.push({ ...update }));

  assert.equal(progress[0].completedBytes, 0);
  assert.equal(progress.at(-1)?.completedBytes, bundle.manifest.totalBytes);
  assert.ok(progress.every(update => update.totalBytes === 0 || update.totalBytes === bundle.manifest.totalBytes));
  assert.ok(progress.every(update => update.completedBytes >= 0 && update.completedBytes <= update.totalBytes));
  assert.ok(progress.every(update => update.currentPath === 'manifest.json' || REQUIRED_PATHS.includes(update.currentPath)));
  for (let index = 1; index < progress.length; index += 1) {
    assert.ok(progress[index].completedBytes >= progress[index - 1].completedBytes);
  }
});

test('stale readiness is invalidated without deleting old data before current installation succeeds', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const oldCacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:old-v2`;
  const oldCache = await harness.cacheStorage.open(oldCacheName);
  await oldCache.put(`${baseUrl}/ensemble/base.onnx`, new Response('previous local graph'));
  harness.storageArea.values.babel_gold_local_model_bundle_pointer = {
    version: 4, cacheName: oldCacheName, baseUrl, totalBytes: 20,
    files: [{ path: 'ensemble/base.onnx', bytes: 20, sha256: '0'.repeat(64) }]
  };
  const legacy = await getLocalModelStatus(baseUrl);
  assert.equal(legacy.state, 'error');
  assert.match(legacy.error ?? '', /old local ensemble.*e2e-tag model/);
  assert.equal(await getCachedLocalModelFile('ensemble/base.onnx', baseUrl), null);
  assert.equal(await harness.cacheStorage.has(oldCacheName), true);
  const bundle = await createBundle('upgrade');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  assert.equal(await harness.cacheStorage.has(oldCacheName), false);
  assert.equal((await getLocalModelStatus(baseUrl)).tested, false);
});

test('manifest admission retains duplicate-path, byte-length and download-budget limits', async (t) => {
  const faults: Array<[string, (manifest: Manifest, contents: Record<string, Uint8Array>) => void, RegExp]> = [
    ['duplicate path', (manifest) => { manifest.files.push({ ...manifest.files[0] }); }, /Duplicate local model file path/],
    ['empty file', (manifest) => { manifest.files[0].bytes = 0; }, /Invalid byte size/],
    ['over target total', (manifest) => { manifest.files[0].bytes = INFERENCE_RELEASE.bundleTargetBytes; }, /over-budget/]
  ];
  for (const [name, corrupt, expected] of faults) {
    await t.test(name, async () => {
      const harness = installHarness();
      const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
      const bundle = await createBundle(name, corrupt);
      harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
      await assert.rejects(setupLocalModels(baseUrl), expected);
      assert.equal(await getCachedBundleDescriptor(baseUrl), null);
      assert.deepEqual(harness.requestedUrls, [`${baseUrl}/manifest.json`]);
      assert.deepEqual(await harness.cacheStorage.keys(), []);
    });
  }
});

test('setup activates nothing when the downloaded sidecar does not describe the downloaded graph', async (t) => {
  const faults: Array<[string, BundleOptions['sidecar']]> = [
    ['graph bytes', (graph) => ({ schema: 'babel-e2e-tag-webgpu-v1', graphSha256: graph.sha256, graphBytes: graph.bytes + 1 })],
    ['schema', (graph) => ({ schema: 'babel-other-v1', graphSha256: graph.sha256, graphBytes: graph.bytes })]
  ];
  for (const [name, sidecar] of faults) {
    await t.test(name, async () => {
      const harness = installHarness();
      const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
      const bundle = await createBundle(`sidecar-${name}`, undefined, { sidecar });
      harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
      await assert.rejects(setupLocalModels(baseUrl), /sidecar schema or graph size/);
      assert.equal(harness.storageArea.values['babel_gold_local_model_bundle_pointer'], undefined);
      assert.equal(await getCachedBundleDescriptor(baseUrl), null);
      assert.equal((await getLocalModelStatus(baseUrl)).state, 'error');
    });
  }
});

test('descriptor exposes model source metadata without requiring release identity', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('descriptor');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  await setupLocalModels(baseUrl);
  const descriptor = await getCachedBundleDescriptor(baseUrl);
  assert.deepEqual(descriptor?.source, bundle.manifest.source);
  assert.equal(descriptor?.totalBytes, bundle.manifest.totalBytes);
  assert.deepEqual(descriptor?.files.map(file => file.path), [...REQUIRED_PATHS].sort());
});

test('contract C-MODEL-1: explicit retry resumes complete saved files and never activates a partial bundle', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('resume');
  harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
  const fetchNormally = globalThis.fetch;
  const interruptedPath = REQUIRED_PATHS[3];
  globalThis.fetch = async (input, init) => requestKey(input) === `${baseUrl}/${interruptedPath}`
    ? new Response('interrupted', { status: 503 }) : fetchNormally(input, init);
  await assert.rejects(setupLocalModels(baseUrl), /HTTP 503/);
  assert.equal(await getCachedBundleDescriptor(baseUrl), null);
  globalThis.fetch = fetchNormally;
  harness.requestedUrls.length = 0;
  await setupLocalModels(baseUrl);
  for (const path of REQUIRED_PATHS.slice(0, 3)) assert.equal(harness.requestedUrls.includes(`${baseUrl}/${path}`), false);
  assert.equal((await getLocalModelStatus(baseUrl)).tested, false);
  assert.equal((await harness.cacheStorage.keys()).length, 1);
});

test('WebGPU activation is bound to bundle identity and is visible in the offscreen cache', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const first = await createBundle('first');
  harness.setBundle(baseUrl, first.manifest, first.contents);
  await setupLocalModels(baseUrl);
  const descriptor = await getCachedBundleDescriptor(baseUrl);
  assert.ok(descriptor);
  await markLocalModelWebGpuTested(baseUrl, descriptor.identity);
  const tested = await getCachedBundleDescriptor(baseUrl);
  assert.equal(tested?.identity, descriptor.identity);
  assert.equal(tested?.tested, true);
  const second = await createBundle('second');
  harness.setBundle(baseUrl, second.manifest, second.contents);
  await setupLocalModels(baseUrl);
  await assert.rejects(markLocalModelWebGpuTested(baseUrl, descriptor.identity), /changed during its test/);
  const replacement = await getCachedBundleDescriptor(baseUrl);
  assert.ok(replacement);
  assert.notEqual(replacement.identity, descriptor.identity);
  assert.equal(replacement.tested, false);
  await markLocalModelWebGpuTested(baseUrl, replacement.identity);
  enterOffscreenEnvironment();
  const offscreen = await getCachedBundleDescriptor(baseUrl);
  assert.equal(offscreen?.identity, replacement.identity);
  assert.equal(offscreen?.tested, true);
});

test('learned heads do not require deployment hashes but still validate model geometry', async () => {
  const bundle = await createBundle('shared-deployment-metadata');
  const document = JSON.parse(new TextDecoder().decode(bundle.contents['e2e/segmentation.json']));
  delete document.deployment;
  delete document.weights;
  delete document.parity;
  for (const graph of Object.values(document.graphs) as Array<Record<string, unknown>>) delete graph.sha256;
  assert.doesNotThrow(() => parseSegmentationModel(document));
  document.encoderFeatures.dimension = 1;
  assert.throws(() => parseSegmentationModel(document), /geometry/);
});

test('local model cache remains usable after client identity changes without quality approval paperwork', async () => {
  const harness = installHarness();
  const bundle = await createBundle('consumer-without-approval');
  bundle.manifest.files = bundle.manifest.files.filter(file =>
    file.path !== 'e2e/verification.json' && file.path !== 'e2e/lm-verification.json');
  bundle.manifest.totalBytes = bundle.manifest.files.reduce((total, file) => total + file.bytes, 0);
  harness.setBundle(INFERENCE_RELEASE.modelBaseUrl, bundle.manifest, bundle.contents);
  const previousApp = Reflect.get(globalThis, '__BABEL_APPLICATION_SOURCE_SHA256__');
  const previousRuntime = Reflect.get(globalThis, '__BABEL_ORT_RUNTIME_BUILD_SHA256__');
  try {
    Object.assign(globalThis, {
      __BABEL_APPLICATION_SOURCE_SHA256__: 'a'.repeat(64),
      __BABEL_ORT_RUNTIME_BUILD_SHA256__: 'b'.repeat(64)
    });
    await setupLocalModels(INFERENCE_RELEASE.modelBaseUrl);
    const original = await getCachedBundleDescriptor(INFERENCE_RELEASE.modelBaseUrl);
    assert.ok(original);
    harness.requestedUrls.length = 0;
    Object.assign(globalThis, {
      __BABEL_APPLICATION_SOURCE_SHA256__: 'c'.repeat(64),
      __BABEL_ORT_RUNTIME_BUILD_SHA256__: 'd'.repeat(64)
    });
    const installed = await getCachedBundleDescriptor(INFERENCE_RELEASE.modelBaseUrl);
    assert.ok(installed);
    assert.equal(installed.verification, null);
    assert.equal(installed.identity, original.identity);
    const cached = await getCachedLocalModelFile(GRAPH_PATH, INFERENCE_RELEASE.modelBaseUrl);
    assert.ok(cached);
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), bundle.contents[GRAPH_PATH]);
    assert.deepEqual(harness.requestedUrls, []);
  } finally {
    Object.assign(globalThis, { __BABEL_APPLICATION_SOURCE_SHA256__: previousApp, __BABEL_ORT_RUNTIME_BUILD_SHA256__: previousRuntime });
  }
});

test('downloads accept absent or mismatched model hashes and independent release metadata', async (t) => {
  for (const hashes of ['absent', 'mismatched']) {
    await t.test(hashes, async () => {
      const harness = installHarness();
      const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
      const bundle = await createBundle(`hashes-${hashes}`);
      bundle.manifest.releaseId = 'independent-model-release';
      bundle.manifest.targetBytes = bundle.manifest.totalBytes;
      bundle.manifest.source.e2e = hashes === 'absent' ? {} : { checkpointSha256: 'unrelated-checkpoint' };
      for (const file of bundle.manifest.files) {
        if (hashes === 'absent') delete file.sha256;
        else file.sha256 = 'not-a-checksum';
      }
      // Keep the synthetic CTC-head vocabulary (LLM releases check their CTC-target encoder against it); drop its hash.
      const { graphSha256: _graphSha256, ...head } = JSON.parse(new TextDecoder().decode(bundle.contents[SIDECAR_PATH]));
      const sidecar = { ...head, schema: 'babel-e2e-tag-webgpu-v1', graphBytes: bundle.contents[GRAPH_PATH].byteLength,
        ...(hashes === 'mismatched' ? { graphSha256: 'unrelated-graph' } : {}) };
      bundle.contents[SIDECAR_PATH] = bytes(JSON.stringify(sidecar));
      bundle.manifest.files.find(file => file.path === SIDECAR_PATH)!.bytes = bundle.contents[SIDECAR_PATH].byteLength;
      bundle.contents['e2e/extra.json'] = bytes('{}');
      bundle.manifest.files.push({ path: 'e2e/extra.json', bytes: 2 });
      bundle.manifest.totalBytes = bundle.manifest.files.reduce((total, file) => total + file.bytes, 0);
      harness.setBundle(baseUrl, bundle.manifest, bundle.contents);
      assert.equal((await setupLocalModels(baseUrl)).state, 'ready');
      const descriptor = await getCachedBundleDescriptor(baseUrl);
      assert.equal(descriptor?.releaseId, 'independent-model-release');
      assert.equal(descriptor?.verification, null);
      const graph = await getCachedLocalModelFile(GRAPH_PATH, baseUrl);
      assert.ok(graph);
      assert.deepEqual(new Uint8Array(await graph.arrayBuffer()), bundle.contents[GRAPH_PATH]);
    });
  }
});

test('existing version-six hash-addressed caches remain ready without hash or release matching', async () => {
  const harness = installHarness();
  const baseUrl = INFERENCE_RELEASE.modelBaseUrl;
  const bundle = await createBundle('existing-legacy-chunks');
  const cacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:existing-legacy-chunks`;
  const cache = await harness.cacheStorage.open(cacheName);
  for (const [index, file] of bundle.manifest.files.entries()) {
    const legacyKey = `legacy-file-${index}`;
    await cache.put(`${baseUrl}/${file.path}`, new Response(JSON.stringify({
      schema: 'babel-model-chunks-v1', path: file.path, bytes: file.bytes, sha256: legacyKey,
      chunkBytes: 16 * 1024 * 1024, complete: true, chunks: [{ bytes: file.bytes, sha256: 'obsolete-checksum' }]
    }), { headers: { 'x-babel-model-storage': 'babel-model-chunks-v1' } }));
    await cache.put(`https://babel-model-cache.invalid/chunks-v1/${legacyKey}/0`, new Response(bundle.contents[file.path]));
    delete file.sha256;
  }
  bundle.manifest.releaseId = 'old-model-release';
  bundle.manifest.source.e2e = { checkpointSha256: 'old-checkpoint' };
  await cache.put(`${baseUrl}/manifest.json`, new Response(JSON.stringify(bundle.manifest)));
  const pointer = { version: 6, releaseId: bundle.manifest.releaseId, cacheName, baseUrl,
    totalBytes: bundle.manifest.totalBytes, files: bundle.manifest.files, source: bundle.manifest.source, webgpuTestedAt: Date.now() };
  await cache.put(`${baseUrl}/__bundle-pointer.json`, new Response(JSON.stringify(pointer)));
  await harness.storageArea.set({ babel_gold_local_model_bundle_pointer: pointer });
  assert.equal((await getLocalModelStatus(baseUrl)).state, 'ready');
  const descriptor = await getCachedBundleDescriptor(baseUrl);
  assert.equal(descriptor?.tested, true);
  assert.equal(descriptor?.verification, null);
  const response = await getCachedLocalModelFile(GRAPH_PATH, baseUrl);
  assert.ok(response);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bundle.contents[GRAPH_PATH]);
  enterOffscreenEnvironment();
  assert.equal((await getCachedBundleDescriptor(baseUrl))?.identity, descriptor?.identity);
  assert.deepEqual(harness.requestedUrls, []);
});
