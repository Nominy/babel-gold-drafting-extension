import { INFERENCE_RELEASE } from './inference-release';
import { parseAsrFrontend } from './local-asr-frontend';
import { parseSegmentationModel, validatePublicE2EVerification, validatePublicE2ELmVerification } from './local-e2e-shared';
import { permitsPrivateLocalValidation } from './settings';
import type { LocalModelVerification } from './types';
import {
  MODEL_CACHE_CHUNK_BYTES, copyModelResponseChunks, isCachedModelFileComplete,
  openCachedModelFile, storeModelFileChunks, verifyModelResponse,
  type ModelCacheProgress
} from './local-model-file-cache';
export const LOCAL_MODEL_CACHE_NAME = 'babel-gold-local-models';
const pinnedFiles = (): Readonly<Record<string, string>> => ({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources });
const GRAPH_PATH = 'e2e/e2e-tag.fp16.onnx';
const SIDECAR_PATH = 'e2e/e2e-tag.json';
const SIDECAR_SCHEMA = 'babel-e2e-tag-webgpu-v1';
const MANIFEST_SCHEMA = INFERENCE_RELEASE.bundleSchema;
const MANIFEST_TARGET_BYTES = INFERENCE_RELEASE.bundleTargetBytes;
const POINTER_STORAGE_KEY = 'babel_gold_local_model_bundle_pointer';
const STATUS_STORAGE_KEY = 'babel_gold_local_model_bundle_status';
const POINTER_VERSION = 6;
const DOWNLOAD_STALE_AFTER_MS = 30 * 60 * 1000;
const DOWNLOAD_CHUNK_BYTES = MODEL_CACHE_CHUNK_BYTES;

export type LocalModelProgress = {
  completedBytes: number;
  totalBytes: number;
  currentPath: string;
  phase?: ModelCacheProgress['phase'];
  fileBytes?: number;
  fileTotalBytes?: number;
};

export type LocalModelStatus = {
  state: 'not-installed' | 'downloading' | 'ready' | 'error' | 'stopped';
  completedBytes: number;
  totalBytes: number;
  currentPath?: string;
  error?: string;
  tested?: boolean;
  source?: ModelSource;
  verification?: LocalModelVerification;
};

type ModelSource = { e2e: typeof INFERENCE_RELEASE.e2e };

type ManifestFile = {
  path: string;
  bytes: number;
  sha256: string;
};

type ModelManifest = {
  releaseId: string;
  files: ManifestFile[];
  totalBytes: number;
  source: ModelSource;
};

export type CachedBundleDescriptor = ModelManifest & {
  identity: string;
  baseUrl: string;
  tested: boolean;
  verification: LocalModelVerification;
};

type ActiveBundlePointer = {
  version: typeof POINTER_VERSION;
  releaseId: string;
  cacheName: string;
  baseUrl: string;
  totalBytes: number;
  files: ManifestFile[];
  source: ModelSource;
  webgpuTestedAt?: number;
};

type StoredStatus = LocalModelStatus & {
  baseUrl: string;
  operationId: string;
  startedAt?: number;
  updatedAt?: number;
};

function getStorageArea(): chrome.storage.StorageArea {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) {
    throw new Error('chrome.storage.local is unavailable');
  }
  return storage;
}

function getCacheStorage(): CacheStorage {
  const storage = globalThis.caches;
  if (!storage) {
    throw new Error('Cache Storage is unavailable');
  }
  return storage;
}

function normalizeBaseUrl(input: string): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('A local model bundle URL is required');
  }

  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('Local model bundle URL must be a valid HTTP or HTTPS URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Local model bundle URL must use HTTP or HTTPS');
  }

  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString().replace(/\/+$/, '');
}

function assertSafeRelativePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || /[\\%:?#\u0000-\u001f\u007f]/.test(path)) {
    throw new Error(`Unsafe local model file path: ${String(path)}`);
  }

  if (path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe local model file path: ${path}`);
  }
}

function fileUrl(baseUrl: string, path: string): string {
  return `${baseUrl}/${path}`;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateSource(value: unknown): ModelSource {
  const source = requireRecord(value, 'Local model source');
  const e2e = requireRecord(source.e2e, 'Local e2e-tag model source'), pinned = pinnedFiles();
  if (Object.keys(source).length !== 1 || bundleMetadataJson(e2e) !== bundleMetadataJson(INFERENCE_RELEASE.e2e) ||
      e2e.graphSha256 !== pinned[GRAPH_PATH] || e2e.sidecarSha256 !== pinned[SIDECAR_PATH] ||
      e2e.frontendSha256 !== pinned['e2e/asr-frontend.json'] || e2e.segmentationSha256 !== pinned['e2e/segmentation.json'] ||
      e2e.verificationSha256 !== pinned['e2e/verification.json'] || INFERENCE_RELEASE.bundleSchema !== 'babel-e2e-tag-bundle-v2') {
    throw new Error('Local e2e-tag model source does not match this extension release.');
  }
  return { e2e: { ...INFERENCE_RELEASE.e2e } };
}

function validateManifestFiles(manifest: Record<string, unknown>): ManifestFile[] {
  if (!Number.isSafeInteger(manifest.totalBytes) || (manifest.totalBytes as number) <= 0 ||
      (manifest.totalBytes as number) > MANIFEST_TARGET_BYTES) {
    throw new Error('Local model manifest has an invalid or over-budget byte total.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('Local model manifest files must be a non-empty array');
  const paths = new Set<string>(), files: ManifestFile[] = [], pinned = pinnedFiles();
  let declaredTotal = 0;
  for (const rawFile of manifest.files) {
    const file = requireRecord(rawFile, 'Local model manifest file');
    assertSafeRelativePath(file.path);
    if (paths.has(file.path)) throw new Error(`Duplicate local model file path: ${file.path}`);
    if (!Object.hasOwn(pinned, file.path)) throw new Error(`Unsupported local model file: ${file.path}`);
    if (!Number.isSafeInteger(file.bytes) || (file.bytes as number) <= 0) throw new Error(`Invalid byte size for local model file: ${file.path}`);
    if (file.sha256 !== pinned[file.path]) {
      throw new Error(`Local e2e-tag model file ${file.path} does not match this extension release. Download the matching model in Gold Options.`);
    }
    paths.add(file.path);
    declaredTotal += file.bytes as number;
    if (!Number.isSafeInteger(declaredTotal)) throw new Error('Local model manifest byte total is not a safe integer');
    files.push({ path: file.path, bytes: file.bytes as number, sha256: file.sha256 });
  }
  for (const path of Object.keys(pinned)) if (!paths.has(path)) throw new Error(`Local model manifest is missing required file: ${path}`);
  if (declaredTotal !== manifest.totalBytes) throw new Error('Local model manifest totalBytes does not equal its file byte total');
  return files;
}

async function readManifestResponse(response: Response): Promise<{ manifest: ModelManifest; bytes: ArrayBuffer }> {
  const bytes = await response.arrayBuffer();
  return { manifest: validateManifest(JSON.parse(new TextDecoder().decode(bytes))), bytes };
}

function validateManifest(value: unknown): ModelManifest {
  const manifest = requireRecord(value, 'Local model manifest');
  if (manifest.releaseId !== INFERENCE_RELEASE.id) {
    throw new Error('This model bundle is outdated. Download the current e2e-tag model release.');
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(`Local model manifest schema must be ${MANIFEST_SCHEMA}`);
  }
  if (manifest.targetBytes !== MANIFEST_TARGET_BYTES) {
    throw new Error(`Local model manifest targetBytes must be ${MANIFEST_TARGET_BYTES}`);
  }
  const source = validateSource(manifest.source);
  const files = validateManifestFiles(manifest);
  return { releaseId: INFERENCE_RELEASE.id, files, totalBytes: manifest.totalBytes as number, source };
}

// Re-authenticate approval resources for each cache generation; a hardware stamp cannot change the deployment tier.
async function readVerificationAdmission(cache: Cache, baseUrl: string, files: readonly ManifestFile[]): Promise<LocalModelVerification> {
  const document = async (path: string) => {
    const file = files.find(item => item.path === path), pins = pinnedFiles();
    const response = file && await openCachedModelFile(cache, fileUrl(baseUrl, path), file);
    if (!file || !response) throw new Error(`Missing verification resource: ${path}.`);
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== file.bytes || file.sha256 !== pins[path] || await sha256Hex(bytes) !== pins[path]) {
      throw new Error(`Verification resource does not match its release pin: ${path}.`);
    }
    return requireRecord(JSON.parse(new TextDecoder().decode(bytes)), path);
  };
  const [verification, lmVerification, decoder] = await Promise.all([
    document('e2e/verification.json'), document('e2e/lm-verification.json'), document('e2e/decoder.json')
  ]);
  validatePublicE2ELmVerification(lmVerification, decoder, pinnedFiles());
  return validatePublicE2EVerification(verification, INFERENCE_RELEASE.e2e.checkpointSha256, pinnedFiles(),
    { allowPrivateValidation: permitsPrivateLocalValidation(baseUrl), lmVerification });
}

async function assertSidecarIdentity(cache: Cache, baseUrl: string, files: readonly ManifestFile[]): Promise<LocalModelVerification> {
  const graph = files.find(file => file.path === GRAPH_PATH), sidecarFile = files.find(file => file.path === SIDECAR_PATH);
  const response = sidecarFile && await openCachedModelFile(cache, fileUrl(baseUrl, SIDECAR_PATH), sidecarFile);
  let sidecar: Record<string, unknown> | null = null;
  try { sidecar = response ? requireRecord(JSON.parse(await response.text()), 'Local e2e-tag sidecar') : null; } catch { sidecar = null; }
  if (!graph || !sidecar || sidecar.schema !== SIDECAR_SCHEMA || sidecar.graphSha256 !== graph.sha256 || sidecar.graphBytes !== graph.bytes) {
    throw new Error('Local e2e-tag sidecar identity does not match the downloaded graph; no bundle was activated');
  }
  const document = async (path: string) => {
    const file = files.find(item => item.path === path);
    const response = file && await openCachedModelFile(cache, fileUrl(baseUrl, path), file);
    if (!response) throw new Error(`Missing shared encoder resource ${path}; no bundle was activated.`);
    return requireRecord(JSON.parse(await response.text()), path);
  };
  parseAsrFrontend(await document('e2e/asr-frontend.json'), INFERENCE_RELEASE.e2e.checkpointSha256);
  const verification = await readVerificationAdmission(cache, baseUrl, files);
  const segmentation = parseSegmentationModel(await document('e2e/segmentation.json'), INFERENCE_RELEASE.e2e.checkpointSha256, pinnedFiles());
  for (const name of ['segmentation', 'edges'] as const) {
    const graph = files.find(file => file.path === `e2e/${name}.onnx`);
    if (graph?.bytes !== segmentation.graphs[name].bytes) throw new Error(`Shared ${name} graph size does not match its sidecar.`);
  }
  return verification;
}

function isActiveBundlePointer(value: unknown): value is ActiveBundlePointer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const pointer = value as Partial<ActiveBundlePointer>;
  if (
    pointer.version !== POINTER_VERSION || pointer.releaseId !== INFERENCE_RELEASE.id ||
    typeof pointer.cacheName !== 'string' ||
    !pointer.cacheName.startsWith(`${LOCAL_MODEL_CACHE_NAME}:bundle:`) ||
    typeof pointer.baseUrl !== 'string' ||
    !Number.isSafeInteger(pointer.totalBytes) ||
    !Array.isArray(pointer.files)
  ) {
    return false;
  }

  try {
    validateSource(pointer.source);
    if (pointer.webgpuTestedAt !== undefined &&
        (!Number.isFinite(pointer.webgpuTestedAt) || pointer.webgpuTestedAt <= 0)) return false;
    if (normalizeBaseUrl(pointer.baseUrl) !== pointer.baseUrl) {
      return false;
    }
    let total = 0;
    const paths = new Set<string>();
    for (const file of pointer.files) {
      assertSafeRelativePath(file?.path);
      if (
        paths.has(file.path) ||
        !Number.isSafeInteger(file.bytes) ||
        file.bytes <= 0 ||
        typeof file.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(file.sha256)
      ) {
        return false;
      }
      paths.add(file.path);
      total += file.bytes;
    }
    const required = Object.keys(pinnedFiles());
    return total === pointer.totalBytes && paths.size === required.length && required.every(path => paths.has(path));
  } catch {
    return false;
  }
}

function isStoredStatus(value: unknown): value is StoredStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const status = value as Partial<StoredStatus>;
  return (
    typeof status.baseUrl === 'string' &&
    typeof status.operationId === 'string' &&
    status.operationId.length > 0 &&
    (status.startedAt === undefined ||
      (typeof status.startedAt === 'number' && Number.isFinite(status.startedAt))) &&
    (status.updatedAt === undefined ||
      (typeof status.updatedAt === 'number' && Number.isFinite(status.updatedAt))) &&
    (status.state === 'downloading' || status.state === 'error' || status.state === 'stopped') &&
    typeof status.completedBytes === 'number' &&
    typeof status.totalBytes === 'number'
  );
}

async function readPointer(): Promise<ActiveBundlePointer | null> {
  const stored = await getStorageArea().get(POINTER_STORAGE_KEY);
  const pointer = stored[POINTER_STORAGE_KEY];
  return isActiveBundlePointer(pointer) ? pointer : null;
}

// Chrome storage may reorder nested object keys. Identity and cache admission
// compare semantic metadata, not insertion order from either serializer.
function bundleMetadataJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, (item as Record<string, unknown>)[key]]))
      : item);
}

async function cacheIsComplete(pointer: ActiveBundlePointer): Promise<boolean> {
  const cacheStorage = getCacheStorage();
  if (!(await cacheStorage.has(pointer.cacheName))) {
    return false;
  }
  const cache = await cacheStorage.open(pointer.cacheName);
  const manifestResponse = await cache.match(fileUrl(pointer.baseUrl, 'manifest.json'));
  if (!manifestResponse?.ok) return false;
  try {
    const { manifest } = await readManifestResponse(manifestResponse);
    if (manifest.totalBytes !== pointer.totalBytes ||
        bundleMetadataJson(manifest.source) !== bundleMetadataJson(pointer.source) ||
        bundleMetadataJson(manifest.files) !== bundleMetadataJson(pointer.files)) return false;
  } catch {
    return false;
  }
  const keys = new Set((await cache.keys()).map(request => request.url));
  for (const file of pointer.files) {
    if (!(await isCachedModelFileComplete(cache, fileUrl(pointer.baseUrl, file.path), file, keys))) {
      return false;
    }
  }
  return true;
}

type BundleGeneration = { identity: string; files: ManifestFile[]; verification: LocalModelVerification };

// An activated cache generation is never modified, so this realm runs the
// O(files) whole-bundle scan once per generation instead of once per file read.
// Actual reads still reject missing or truncated chunks (openCachedModelFile).
// Install/remove clear this realm; other realms see the deleted or new cache name.
const validatedGenerations = new Map<string, Promise<BundleGeneration | null>>();

async function validatedGeneration(pointer: ActiveBundlePointer): Promise<BundleGeneration | null> {
  const key = bundleMetadataJson([pointer.cacheName, pointer.baseUrl, pointer.totalBytes, pointer.files, pointer.source]);
  const known = validatedGenerations.get(key);
  if (known) {
    if (await getCacheStorage().has(pointer.cacheName)) return known;
    validatedGenerations.delete(key);
    return null;
  }
  // Publish the in-flight validation before awaiting any I/O: concurrent graph
  // reads share the same scan rather than each starting an O(files) pass.
  const pending = (async (): Promise<BundleGeneration | null> => {
    if (!(await cacheIsComplete(pointer))) return null;
    const files = pointer.files.toSorted((a, b) => a.path.localeCompare(b.path));
    const identity = await sha256Hex(new TextEncoder().encode(bundleMetadataJson({
      baseUrl: pointer.baseUrl, source: pointer.source, files
    })).buffer);
    const verification = await readVerificationAdmission(await getCacheStorage().open(pointer.cacheName), pointer.baseUrl, files);
    return { identity, files, verification };
  })();
  validatedGenerations.set(key, pending);
  try {
    const generation = await pending;
    if (!generation && validatedGenerations.get(key) === pending) validatedGenerations.delete(key);
    return generation;
  } catch (error) {
    if (validatedGenerations.get(key) === pending) validatedGenerations.delete(key);
    throw error;
  }
}

async function cacheHasWebGpuTest(pointer: ActiveBundlePointer): Promise<boolean> {
  const cache = await getCacheStorage().open(pointer.cacheName);
  const response = await cache.match(fileUrl(pointer.baseUrl, '__bundle-pointer.json'));
  if (!response?.ok) return false;
  try {
    const metadata: unknown = await response.json();
    return isActiveBundlePointer(metadata) && typeof metadata.webgpuTestedAt === 'number' &&
      metadata.cacheName === pointer.cacheName && metadata.baseUrl === pointer.baseUrl &&
      metadata.totalBytes === pointer.totalBytes &&
      bundleMetadataJson(metadata.files) === bundleMetadataJson(pointer.files) &&
      bundleMetadataJson(metadata.source) === bundleMetadataJson(pointer.source);
  } catch {
    return false;
  }
}

type ReadyBundle = { pointer: ActiveBundlePointer; generation: BundleGeneration; tested: boolean };

// Offscreen documents have no chrome.storage: the cache's own pointer copy is
// authoritative there, including its WebGPU test stamp.
async function findCachedBundle(normalizedBaseUrl: string): Promise<ReadyBundle | null> {
  const cacheStorage = getCacheStorage();
  let found: ReadyBundle | null = null;
  for (const cacheName of await cacheStorage.keys()) {
    if (!cacheName.startsWith(`${LOCAL_MODEL_CACHE_NAME}:bundle:`)) continue;
    const cache = await cacheStorage.open(cacheName);
    const response = await cache.match(fileUrl(normalizedBaseUrl, '__bundle-pointer.json'));
    if (!response?.ok) continue;
    try {
      const pointer: unknown = await response.json();
      if (!isActiveBundlePointer(pointer) || pointer.cacheName !== cacheName ||
          pointer.baseUrl !== normalizedBaseUrl) continue;
      const generation = await validatedGeneration(pointer);
      if (!generation) continue;
      if (found) return null;
      found = { pointer, generation, tested: typeof pointer.webgpuTestedAt === 'number' };
    } catch {
      continue;
    }
  }
  return found;
}

async function resolveReadyBundle(normalizedBaseUrl: string): Promise<ReadyBundle | null> {
  if (!globalThis.chrome?.storage?.local) return findCachedBundle(normalizedBaseUrl);
  const { ready } = await readBundleState(normalizedBaseUrl);
  return ready ?? null;
}

export async function getCachedBundleDescriptor(baseUrl: string): Promise<CachedBundleDescriptor | null> {
  const bundle = await resolveReadyBundle(normalizeBaseUrl(baseUrl));
  if (!bundle) return null;
  const { pointer, generation, tested } = bundle;
  return { identity: generation.identity, releaseId: pointer.releaseId, baseUrl: pointer.baseUrl, files: generation.files,
    source: pointer.source, totalBytes: pointer.totalBytes, tested, verification: generation.verification };
}

function makeOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2);
  return `${Date.now().toString(36)}-${random}`;
}

async function writeStatus(status: StoredStatus): Promise<void> {
  await getStorageArea().set({ [STATUS_STORAGE_KEY]: status });
}

async function clearStatus(operationId?: string): Promise<void> {
  const storage = getStorageArea();
  if (operationId) {
    const stored = await storage.get(STATUS_STORAGE_KEY);
    const status = stored[STATUS_STORAGE_KEY];
    if (!isStoredStatus(status) || status.operationId !== operationId) {
      return;
    }
  }
  await storage.remove(STATUS_STORAGE_KEY);
}

async function clearStaleDownload(status: StoredStatus): Promise<void> {
  // Keep verified files for an explicitly requested retry; never activate a partial cache.
  await clearStatus(status.operationId);
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto SHA-256 is unavailable');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function throwIfInstallStopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Model download stopped. Verified chunks are retained; click Download to resume.', 'AbortError');
}

async function downloadModelChunk(
  url: string, file: ManifestFile, offset: number, count: number, signal: AbortSignal | undefined,
  onBytes: (fileBytes: number) => Promise<void>
): Promise<Uint8Array<ArrayBuffer>> {
  const end = offset + count - 1, ranged = file.bytes > DOWNLOAD_CHUNK_BYTES;
  const response = await globalThis.fetch(url, {
    cache: 'no-store', signal, ...(ranged ? { headers: { Range: `bytes=${offset}-${end}` } } : {})
  });
  if (ranged && response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`Model server must support byte ranges for ${file.path}: HTTP ${response.status}`);
  }
  if (!ranged && !response.ok) throw new Error(`Failed to download local model file ${file.path}: HTTP ${response.status}`);
  if (ranged && response.headers.get('content-range') !== `bytes ${offset}-${end}/${file.bytes}`) {
    await response.body?.cancel();
    throw new Error(`Local model file ${file.path} returned an invalid byte range`);
  }
  if (!response.body) throw new Error(`Local model file ${file.path} has no download body`);
  const output = new Uint8Array(count), reader = response.body.getReader();
  let used = 0, lastProgress = performance.now();
  try {
    for (;;) {
      throwIfInstallStopped(signal);
      const part = await reader.read();
      if (part.done) break;
      if (used + part.value.byteLength > count) throw new Error(`Local model file ${file.path} has size greater than expected chunk ${count}`);
      output.set(part.value, used); used += part.value.byteLength;
      if (used === count || performance.now() - lastProgress >= 250) {
        await onBytes(offset + used); lastProgress = performance.now();
      }
    }
    if (used !== count) throw new Error(`Local model file ${file.path} has size ${used}; expected ${count}`);
    return output;
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

function storedStatusView({ state, completedBytes, totalBytes, currentPath, error }: StoredStatus): LocalModelStatus {
  return { state, completedBytes, totalBytes, currentPath, error };
}

// One storage read and at most one whole-bundle validation per bundle generation.
async function readBundleState(normalizedBaseUrl: string): Promise<{ status: LocalModelStatus; ready?: ReadyBundle }> {
  const storage = getStorageArea();
  const stored = await storage.get([POINTER_STORAGE_KEY, STATUS_STORAGE_KEY]);
  const pendingStatus = stored[STATUS_STORAGE_KEY];
  const storedPointer = stored[POINTER_STORAGE_KEY];
  const pointer = isActiveBundlePointer(storedPointer) ? storedPointer : null;
  let staleDownloadCleared = false;
  if (
    isStoredStatus(pendingStatus) &&
    pendingStatus.baseUrl === normalizedBaseUrl &&
    pendingStatus.state === 'downloading'
  ) {
    const lastUpdateAt = pendingStatus.updatedAt ?? pendingStatus.startedAt;
    const downloadAge =
      typeof lastUpdateAt === 'number' ? Date.now() - lastUpdateAt : Number.POSITIVE_INFINITY;
    const isLive = downloadAge >= 0 && downloadAge <= DOWNLOAD_STALE_AFTER_MS;
    if (isLive) return { status: storedStatusView(pendingStatus) };
    await clearStaleDownload(pendingStatus);
    staleDownloadCleared = true;
  }

  if (!staleDownloadCleared && isStoredStatus(pendingStatus) &&
      pendingStatus.baseUrl === normalizedBaseUrl && (pendingStatus.state === 'error' || pendingStatus.state === 'stopped')) {
    return { status: storedStatusView(pendingStatus) };
  }
  if (pointer?.baseUrl === normalizedBaseUrl) {
    const generation = await validatedGeneration(pointer);
    if (generation) {
      const tested = await cacheHasWebGpuTest(pointer);
      return {
        status: { state: 'ready', completedBytes: pointer.totalBytes, totalBytes: pointer.totalBytes, tested, source: pointer.source,
          verification: generation.verification },
        ready: { pointer, generation, tested }
      };
    }
    return { status: {
      state: 'error',
      completedBytes: 0,
      totalBytes: pointer.totalBytes,
      error: 'Installed local model cache is incomplete'
    } };
  }

  if (
    !staleDownloadCleared &&
    isStoredStatus(pendingStatus) &&
    pendingStatus.baseUrl === normalizedBaseUrl
  ) {
    return { status: storedStatusView(pendingStatus) };
  }
  if (storedPointer && typeof storedPointer === 'object' &&
      'version' in storedPointer && storedPointer.version !== POINTER_VERSION) {
    return { status: { state: 'error', completedBytes: 0, totalBytes: 0,
      error: 'The cached model bundle is the old local ensemble. Click Download to install the new e2e-tag model; old files remain until installation succeeds or you remove them.' } };
  }

  return { status: { state: 'not-installed', completedBytes: 0, totalBytes: 0 } };
}

export async function getLocalModelStatus(baseUrl: string): Promise<LocalModelStatus> {
  let normalizedBaseUrl: string;
  try {
    normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  } catch (error) {
    return {
      state: 'error',
      completedBytes: 0,
      totalBytes: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
  return (await readBundleState(normalizedBaseUrl)).status;
}

export async function markLocalModelWebGpuTested(baseUrl: string, expectedIdentity: string): Promise<void> {
  const bundle = await resolveReadyBundle(normalizeBaseUrl(baseUrl));
  if (!bundle || bundle.generation.identity !== expectedIdentity) {
    throw new Error('The verified e2e-tag model bundle changed during its test. Test the current bundle again.');
  }
  const { pointer } = bundle;
  const testedPointer = { ...pointer, webgpuTestedAt: Date.now() };
  const cache = await getCacheStorage().open(pointer.cacheName);
  await cache.put(fileUrl(pointer.baseUrl, '__bundle-pointer.json'),
    new Response(JSON.stringify(testedPointer), { headers: { 'content-type': 'application/json' } }));
}

export async function setupLocalModels(
  baseUrl: string,
  onProgress?: (progress: LocalModelProgress) => void,
  signal?: AbortSignal
): Promise<LocalModelStatus> {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const cacheStorage = getCacheStorage(), storage = getStorageArea();
  const operationId = makeOperationId(), startedAt = Date.now();
  let cacheName = `${LOCAL_MODEL_CACHE_NAME}:bundle:${operationId}`;
  let completedBytes = 0, totalBytes = 0, currentFileBytes = 0;
  let currentPath = 'manifest.json';
  let phase: ModelCacheProgress['phase'] = 'downloading';
  const publish = async (file?: ManifestFile, update?: ModelCacheProgress): Promise<void> => {
    if (update) { phase = update.phase; currentFileBytes = Math.max(currentFileBytes, update.fileBytes); }
    const progress: LocalModelProgress = { completedBytes: completedBytes + currentFileBytes, totalBytes, currentPath, phase,
      ...(file ? { fileBytes: currentFileBytes, fileTotalBytes: file.bytes } : {}) };
    onProgress?.(progress);
    await writeStatus({ baseUrl: normalizedBaseUrl, operationId, startedAt, updatedAt: Date.now(), state: 'downloading', ...progress });
  };
  try {
    throwIfInstallStopped(signal);
    await publish();
    const manifestResponse = await globalThis.fetch(`${normalizedBaseUrl}/manifest.json`, { cache: 'no-store', signal });
    if (!manifestResponse.ok) throw new Error(`Failed to download local model manifest: HTTP ${manifestResponse.status}`);
    const { manifest, bytes: manifestBytes } = await readManifestResponse(manifestResponse);
    totalBytes = manifest.totalBytes;
    completedBytes = 0;
    // An explicit install always rescans the active bundle; it never trusts this realm's memo.
    validatedGenerations.clear();
    const active = await readPointer();
    const activeGeneration = active?.baseUrl === normalizedBaseUrl && bundleMetadataJson(active.files) === bundleMetadataJson(manifest.files) &&
      bundleMetadataJson(active.source) === bundleMetadataJson(manifest.source) ? await validatedGeneration(active) : null;
    if (active && activeGeneration) {
      await clearStatus(operationId);
      return { state: 'ready', completedBytes: totalBytes, totalBytes, tested: await cacheHasWebGpuTest(active), source: manifest.source,
        verification: activeGeneration.verification };
    }
    const previousCacheNames = (await cacheStorage.keys()).filter(name =>
      name === LOCAL_MODEL_CACHE_NAME || name.startsWith(`${LOCAL_MODEL_CACHE_NAME}:`));
    // Resume the same inactive staging cache. No verified chunk needs copying
    // merely because a transfer was stopped or a former folder import failed.
    for (const name of [...previousCacheNames].reverse()) {
      if (name === active?.cacheName) continue;
      const cache = await cacheStorage.open(name);
      const oldManifestUrl = (await cache.keys()).find(request => new URL(request.url).pathname.endsWith('/manifest.json'));
      if (!oldManifestUrl) continue;
      const response = await cache.match(oldManifestUrl);
      if (!response?.ok) continue;
      try {
        const { manifest: previous } = await readManifestResponse(response);
        if (bundleMetadataJson(previous.files) === bundleMetadataJson(manifest.files) &&
            bundleMetadataJson(previous.source) === bundleMetadataJson(manifest.source)) { cacheName = name; break; }
      } catch { /* A different release is only a possible source of SHA-matching files. */ }
    }
    const stageCache = await cacheStorage.open(cacheName);
    await stageCache.put(fileUrl(normalizedBaseUrl, 'manifest.json'), new Response(manifestBytes, {
      headers: { 'content-type': 'application/json' }
    }));
    const candidates = [cacheName, ...previousCacheNames.filter(name => name !== cacheName)];
    const sourceUrls = new Map<string, readonly Request[]>();
    for (const name of candidates) sourceUrls.set(name, await (await cacheStorage.open(name)).keys());
    for (const file of manifest.files) {
      throwIfInstallStopped(signal);
      currentPath = file.path; currentFileBytes = 0; phase = 'verifying';
      await publish(file);
      const url = fileUrl(normalizedBaseUrl, file.path);
      let resumed = false;
      for (const previousName of candidates) {
        const cache = previousName === cacheName ? stageCache : await cacheStorage.open(previousName);
        const oldUrl = sourceUrls.get(previousName)?.find(request => new URL(request.url).pathname.endsWith(`/${file.path}`))?.url;
        const sourceUrl = await cache.match(url) ? url : oldUrl;
        if (!sourceUrl) continue;
        const response = await openCachedModelFile(cache, sourceUrl, file);
        if (!response) continue;
        const valid = await verifyModelResponse(response, file, signal, fileBytes =>
          publish(file, { phase: 'verifying', fileBytes, fileTotalBytes: file.bytes }));
        if (!valid) continue;
        if (previousName !== cacheName || sourceUrl !== url) {
          const verified = await openCachedModelFile(cache, sourceUrl, file);
          if (!verified) throw new Error(`Verified cached model disappeared: ${file.path}`);
          await copyModelResponseChunks(stageCache, url, file, verified, update => publish(file, update), signal);
          if (previousName === cacheName && sourceUrl !== url) await stageCache.delete(sourceUrl);
        }
        resumed = true; break;
      }
      if (!resumed) {
        await storeModelFileChunks(stageCache, url, file,
          (offset, count) => downloadModelChunk(url, file, offset, count, signal, fileBytes =>
            publish(file, { phase: 'downloading', fileBytes, fileTotalBytes: file.bytes })),
          update => publish(file, update), signal);
      }
      completedBytes += file.bytes; currentFileBytes = 0; phase = 'verifying';
      await publish(file);
    }
    throwIfInstallStopped(signal);
    if (completedBytes !== totalBytes) throw new Error('Downloaded local model byte total does not match the manifest');
    const pointer: ActiveBundlePointer = { version: POINTER_VERSION, releaseId: INFERENCE_RELEASE.id, cacheName,
      baseUrl: normalizedBaseUrl, totalBytes, files: manifest.files, source: manifest.source };
    if (!(await cacheIsComplete(pointer))) throw new Error('Verified model cache is incomplete; no partial bundle was activated');
    currentPath = SIDECAR_PATH;
    const verification = await assertSidecarIdentity(stageCache, normalizedBaseUrl, manifest.files);
    await stageCache.put(fileUrl(normalizedBaseUrl, '__bundle-pointer.json'),
      new Response(JSON.stringify(pointer), { headers: { 'content-type': 'application/json' } }));
    await storage.set({ [POINTER_STORAGE_KEY]: pointer });
    await clearStatus(operationId).catch(() => undefined);
    await Promise.all(previousCacheNames.filter(name => name !== cacheName).map(name => cacheStorage.delete(name).catch(() => false)));
    validatedGenerations.clear();
    return { state: 'ready', completedBytes, totalBytes, tested: false, source: manifest.source,
      verification };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeStatus({ baseUrl: normalizedBaseUrl, operationId, startedAt, updatedAt: Date.now(),
      state: error instanceof Error && error.name === 'AbortError' ? 'stopped' : 'error',
      completedBytes: completedBytes + currentFileBytes, totalBytes, currentPath, error: `${phase} ${currentPath}: ${message}`
    }).catch(() => undefined);
    throw error;
  }
}

export async function removeLocalModels(): Promise<void> {
  const storage = getStorageArea();
  await storage.remove([POINTER_STORAGE_KEY, STATUS_STORAGE_KEY]);
  const cacheStorage = getCacheStorage();
  const cacheNames = await cacheStorage.keys();
  await Promise.all(
    cacheNames
      .filter(
        (cacheName) =>
          cacheName === LOCAL_MODEL_CACHE_NAME ||
          cacheName.startsWith(`${LOCAL_MODEL_CACHE_NAME}:`)
      )
      .map((cacheName) => cacheStorage.delete(cacheName))
  );
  validatedGenerations.clear();
}

export async function getCachedLocalModelFile(
  path: string,
  baseUrl: string
): Promise<Response | null> {
  try {
    assertSafeRelativePath(path);
  } catch {
    return null;
  }

  const bundle = await resolveReadyBundle(normalizeBaseUrl(baseUrl));
  const file = bundle?.pointer.files.find(file => file.path === path);
  if (!bundle || !file) return null;
  const cache = await getCacheStorage().open(bundle.pointer.cacheName);
  return openCachedModelFile(cache, fileUrl(bundle.pointer.baseUrl, path), file);
}
