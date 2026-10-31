import { INFERENCE_RELEASE, assertReleasedGraphs, assertReleasedResources } from './inference-release';
import {
  MODEL_CACHE_CHUNK_BYTES, copyModelResponseChunks, isCachedModelFileComplete,
  openCachedModelFile, storeModelFileChunks, verifyModelResponse,
  type ModelCacheProgress
} from './local-model-file-cache';
import { sha256Hex } from './sha256';
export const LOCAL_MODEL_CACHE_NAME = 'babel-gold-local-models';
declare const __BABEL_PRIVATE_BUNDLE_EVALUATION__: boolean;
const PRIVATE_BUNDLE_EVALUATION = typeof __BABEL_PRIVATE_BUNDLE_EVALUATION__ !== 'undefined' && __BABEL_PRIVATE_BUNDLE_EVALUATION__;
const PINNED_FILES: Readonly<Record<string, string>> = { ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources };
const isCompactRelease = () => MANIFEST_SCHEMA === 'babel-private-compact-bundle-v1' || MANIFEST_SCHEMA === 'babel-browser-compact-bundle-v1';

const MANIFEST_SCHEMA = INFERENCE_RELEASE.bundleSchema;
const MANIFEST_TARGET_BYTES = INFERENCE_RELEASE.bundleTargetBytes;
const POINTER_STORAGE_KEY = 'babel_gold_local_model_bundle_pointer';
const STATUS_STORAGE_KEY = 'babel_gold_local_model_bundle_status';
const POINTER_VERSION = 4;
const ASR_CHECKPOINT_SHA256 = '02cea9973d0e839f6a3eeca101b83a93f93a066c2da2e3ebfa176d57e61d84d3';
const C_DENOISE_CHECKPOINT_SHA256 = '0a01c3535fb66627b13f266bc59ab7b95c2aa85f7413a051d1e17294515ded5a';
const DOWNLOAD_STALE_AFTER_MS = 30 * 60 * 1000;
const DOWNLOAD_CHUNK_BYTES = MODEL_CACHE_CHUNK_BYTES;
const REQUIRED_FILES: Record<string, true> = {
  'asr/v3_ctc.onnx': true,
  'asr/v3_ctc.yaml': true,
  'punctuation/context.fp16.onnx': true,
  'punctuation/denoise.fp16.onnx': true,
  'punctuation/c-denoise.json': true,
  'punctuation/gpu-placement.json': true,
  'punctuation/config.json': true,
  'punctuation/tokenizer.json': true,
  'punctuation/tokenizer_config.json': true,
  'punctuation/special_tokens_map.json': true,
  'punctuation/vocab.txt': true,
  'ensemble/base.onnx': true,
  'ensemble/surface.onnx': true,
  'ensemble/events.onnx': true,
  'ensemble/config.json': true,
  'ensemble/gpu-placement.json': true,
  'ensemble/resources.json': true,
  'ensemble/lexical.json': true,
  'ensemble/event-frontend.json': true,
  'ensemble/backbone-config.json': true,
  'ensemble/tokenizer.json': true,
  'ensemble/tokenizer_config.json': true,
  'ensemble/special_tokens_map.json': true,
  'ensemble/morphology.zip': true,
  'ensemble/vocab.txt': true
};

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
};

type ModelSource = {
  asrCheckpointSha256: string;
  cDenoiseCheckpointSha256: string;
} & ({
  ensemble: typeof INFERENCE_RELEASE.ensemble;
  baseModelFiles: Record<string, string>;
} | {
  compact: { inputIdentity: string; privateEvaluation: boolean; graphs: Record<string, string> };
});

type ManifestFile = {
  path: string;
  bytes: number;
  sha256: string;
};

type ModelManifest = {
  releaseId: string;
  files: ManifestFile[];
  totalBytes: number;
  manifestBytes?: number;
  source: ModelSource;
};

export type CachedBundleDescriptor = ModelManifest & {
  identity: string;
  baseUrl: string;
  tested: boolean;
};

type ActiveBundlePointer = {
  version: typeof POINTER_VERSION;
  releaseId: string;
  cacheName: string;
  baseUrl: string;
  totalBytes: number;
  manifestBytes?: number;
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
  if (source.asrCheckpointSha256 !== ASR_CHECKPOINT_SHA256 ||
      source.cDenoiseCheckpointSha256 !== C_DENOISE_CHECKPOINT_SHA256) {
    throw new Error('Local C-denoise bundle uses unsupported speech or correction checkpoint provenance');
  }
  if (isCompactRelease()) {
    const compact = requireRecord(source.compact, 'Compact model source');
    const graphs = requireRecord(compact.graphs, 'Compact source graph identities');
    if (typeof compact.inputIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(compact.inputIdentity) ||
        compact.privateEvaluation !== (MANIFEST_SCHEMA === 'babel-private-compact-bundle-v1') ||
        compact.privateEvaluation === true && !PRIVATE_BUNDLE_EVALUATION ||
        Object.keys(graphs).length !== Object.keys(INFERENCE_RELEASE.graphs).length ||
        Object.entries(INFERENCE_RELEASE.graphs).some(([path, sha]) => graphs[path] !== sha)) {
      throw new Error('Compact model provenance does not match this trusted release.');
    }
    return { asrCheckpointSha256: ASR_CHECKPOINT_SHA256, cDenoiseCheckpointSha256: C_DENOISE_CHECKPOINT_SHA256,
      compact: { inputIdentity: compact.inputIdentity, privateEvaluation: compact.privateEvaluation as boolean, graphs: graphs as Record<string, string> } };
  }
  const baseModelFiles = requireRecord(source.baseModelFiles, 'Local model baseModelFiles');
  if (Object.keys(baseModelFiles).length === 0 ||
      Object.values(baseModelFiles).some((sha) => typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha))) {
    throw new Error('Local C-denoise bundle must identify its base model files by SHA-256');
  }
  const ensemble = requireRecord(source.ensemble, 'Local ensemble source checkpoints');
  if (Object.entries(INFERENCE_RELEASE.ensemble).some(([key, sha]) => ensemble[key] !== sha)) {
    throw new Error('Local ensemble bundle uses unsupported decision/event checkpoints');
  }
  return { asrCheckpointSha256: ASR_CHECKPOINT_SHA256, cDenoiseCheckpointSha256: C_DENOISE_CHECKPOINT_SHA256,
    baseModelFiles: baseModelFiles as Record<string, string>, ensemble: { ...INFERENCE_RELEASE.ensemble } };
}

function validateManifestFiles(manifest: Record<string, unknown>, payloadBytes: unknown, compact: boolean): ManifestFile[] {
  if (!Number.isSafeInteger(manifest.totalBytes) || (manifest.totalBytes as number) <= 0 ||
      (manifest.totalBytes as number) > MANIFEST_TARGET_BYTES || !Number.isSafeInteger(payloadBytes) || (payloadBytes as number) <= 0) {
    throw new Error('Local model manifest has an invalid or over-budget byte total.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('Local model manifest files must be a non-empty array');
  const paths = new Set<string>(), files: ManifestFile[] = [];
  let declaredTotal = 0;
  for (const rawFile of manifest.files) {
    const file = requireRecord(rawFile, 'Local model manifest file');
    assertSafeRelativePath(file.path);
    if (paths.has(file.path)) throw new Error(`Duplicate local model file path: ${file.path}`);
    if (!Number.isSafeInteger(file.bytes) || (file.bytes as number) <= 0) throw new Error(`Invalid byte size for local model file: ${file.path}`);
    if (typeof file.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(file.sha256)) throw new Error(`Invalid SHA-256 for local model file: ${file.path}`);
    if (compact ? !Object.hasOwn(PINNED_FILES, file.path) : file.path === 'punctuation/model.fp16.onnx' ||
        (!Object.hasOwn(REQUIRED_FILES, file.path) && !/^((asr|punctuation|ensemble)\/)[^/]+\.onnx\.data(?:\.\d+)?$/.test(file.path))) {
      throw new Error(`Unsupported local model file: ${file.path}`);
    }
    paths.add(file.path);
    declaredTotal += file.bytes as number;
    if (!Number.isSafeInteger(declaredTotal)) throw new Error('Local model manifest byte total is not a safe integer');
    files.push({ path: file.path, bytes: file.bytes as number, sha256: file.sha256.toLowerCase() });
  }
  if (declaredTotal !== payloadBytes) throw new Error('Local model manifest totalBytes does not equal its file byte total');
  const required = compact ? Object.keys(PINNED_FILES) : Object.keys(REQUIRED_FILES);
  for (const path of required) if (!paths.has(path)) throw new Error(`Local model manifest is missing required file: ${path}`);
  assertReleasedGraphs(files);
  assertReleasedResources(files);
  return files;
}

function validateCompactManifest(manifest: Record<string, unknown>, receivedBytes: number | undefined): ModelManifest {
  const privateEvaluation = MANIFEST_SCHEMA === 'babel-private-compact-bundle-v1';
  if (manifest.schema !== MANIFEST_SCHEMA || manifest.bundleId !== INFERENCE_RELEASE.id ||
      manifest.targetBytes !== MANIFEST_TARGET_BYTES || MANIFEST_TARGET_BYTES !== 1_000_000_000 ||
      manifest.private !== privateEvaluation || privateEvaluation && !PRIVATE_BUNDLE_EVALUATION ||
      manifest.pass !== !privateEvaluation || manifest.installable !== !privateEvaluation ||
      manifest.publicReleaseAdmission !== !privateEvaluation) {
    throw new Error('This compact bundle is not admitted by the executing release.');
  }
  if (!Number.isSafeInteger(receivedBytes) || receivedBytes! < 1 || manifest.manifestBytes !== receivedBytes ||
      !Number.isSafeInteger(manifest.payloadBytes) || (manifest.payloadBytes as number) + receivedBytes! !== manifest.totalBytes ||
      typeof manifest.inputIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.inputIdentity)) {
    throw new Error('Compact whole-folder accounting or input identity is invalid.');
  }
  // Container schemas remain stable; compact architecture v1 is not a live
  // compatibility target. Pinning raw bytes alone must not revive its old gates.
  const architecture = requireRecord(manifest.architecture, 'Compact shared-prefix architecture');
  const physicalRoles = ['asr', 'context', 'decision', 'denoise', 'event', 'eventSource', 'source'];
  if (architecture.modelConfigSchema !== 'babel-local-stitch-n24-v2' ||
      architecture.sessionPolicy !== 'phase-isolated' || architecture.gpuBudgetBytes !== 2_147_483_648 ||
      architecture.eventSource !== 'original-clip-context0-prefix12' ||
      !Array.isArray(architecture.physicalGraphRoles) ||
      JSON.stringify([...architecture.physicalGraphRoles].sort()) !== JSON.stringify(physicalRoles)) {
    throw new Error('Compact bundle requires the seven-graph shared-prefix phase-isolated architecture.');
  }
  const gates = requireRecord(manifest.gates, 'Compact release gates');
  const size = requireRecord(gates.wholeFolderBytes, 'Compact whole-folder gate');
  const quality = requireRecord(gates.reviewedGtQualityRetention, 'Compact quality gate');
  const hardware = requireRecord(gates.freshTrainedWholeHardware, 'Compact hardware gate');
  if (size.pass !== true || quality.minimum !== 0.98) throw new Error('Compact size/quality contract differs from this release.');
  if (privateEvaluation) {
    if (quality.pass !== false || !['prototype-quality-unapproved', 'trained-quality-unapproved'].includes(String(manifest.qualityStatus))) throw new Error('Private evaluation must not claim quality approval.');
  } else if (quality.pass !== true || quality.measured !== true || hardware.pass !== true ||
      quality.metricContractSha256 !== 'fe5474012790adce6a6dc213909748adb7ba1aa044ee4c1ec5ae6af9c99ab68c' ||
      quality.referenceIdentity !== '2410141e194b838c764a1fa1d64044a79949b1776e893acafd4e29635c27913f' ||
      quality.measuredChecks !== 31 || quality.measuredLanes !== 196 ||
      typeof quality.reportSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(quality.reportSha256) ||
      hardware.physicalGraphCount !== 7 || hardware.prefixGpuNodes !== 827 || hardware.eventGpuNodes !== 390 ||
      hardware.sessionPolicy !== 'phase-isolated' || hardware.gpuBudgetBytes !== 2_147_483_648 ||
      hardware.prefixNumericContract !== 'original-asr-gpu-equivalence-v1' || hardware.prefixCpuWebGpuGuardPassed !== false ||
      ['reportSha256', 'phaseWorkingSetSha256', 'offscreenSha256', 'normalizationSha256', 'prefixEquivalenceSha256'].some(
        key => typeof hardware[key] !== 'string' || !/^[a-f0-9]{64}$/.test(hardware[key] as string))) {
    throw new Error('Compact release requires complete reviewed quality and fresh hardware approval.');
  }
  const files = validateManifestFiles(manifest, manifest.payloadBytes, true);
  if (files.find(file => file.path === 'asr/v3_ctc.onnx')?.sha256 !== '9b961f294a2018453e5c60b4550c70a3ca7ba02a800d2ada195865e05b82a82a' ||
      !files.some(file => file.sha256 === '97c98541ba6a558acd3ce9f8b343aeef266a4b67ca772288a5b5d264ba2737b9')) {
    throw new Error('Compact speech/core weights differ from the accepted unchanged models.');
  }
  const source = validateSource({ asrCheckpointSha256: ASR_CHECKPOINT_SHA256, cDenoiseCheckpointSha256: C_DENOISE_CHECKPOINT_SHA256,
    compact: { inputIdentity: manifest.inputIdentity, privateEvaluation, graphs: { ...INFERENCE_RELEASE.graphs } } });
  return { releaseId: INFERENCE_RELEASE.id, files, totalBytes: manifest.totalBytes as number, manifestBytes: receivedBytes, source };
}

async function readManifestResponse(response: Response): Promise<{ manifest: ModelManifest; bytes: ArrayBuffer }> {
  const bytes = await response.arrayBuffer();
  if (isCompactRelease()) {
    const expected = 'manifestSha256' in INFERENCE_RELEASE ? INFERENCE_RELEASE.manifestSha256 : undefined;
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || await sha256Hex(bytes) !== expected) throw new Error('Compact manifest does not match the trusted release digest.');
  }
  return { manifest: validateManifest(JSON.parse(new TextDecoder().decode(bytes)), bytes.byteLength), bytes };
}

function validateManifest(value: unknown, receivedBytes?: number): ModelManifest {
  const manifest = requireRecord(value, 'Local model manifest');
  if (isCompactRelease()) return validateCompactManifest(manifest, receivedBytes);
  if (manifest.releaseId !== INFERENCE_RELEASE.id) {
    throw new Error('This model bundle is outdated. Download the current C-denoise release.');
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(`Local model manifest schema must be ${MANIFEST_SCHEMA}`);
  }
  if (manifest.targetBytes !== MANIFEST_TARGET_BYTES) {
    throw new Error(`Local model manifest targetBytes must be ${MANIFEST_TARGET_BYTES}`);
  }
  if (manifest.pass !== true) {
    throw new Error('Local model manifest has not passed bundle validation');
  }
  const source = validateSource(manifest.source);
  const validation = requireRecord(manifest.validation, 'Local model validation');
  const numeric = requireRecord(validation.numericExport, 'Local model numeric export validation');
  if (numeric.pass !== true || typeof numeric.reportSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(numeric.reportSha256) ||
      !Array.isArray(numeric.cases) || numeric.cases.length === 0 ||
      !Array.isArray(numeric.asr) || numeric.asr.length === 0 ||
      Object.keys(requireRecord(numeric.limits, 'Numeric export limits')).length === 0) {
    throw new Error('Local C-denoise bundle requires successful numeric export parity evidence');
  }
  for (const result of [...numeric.cases, ...numeric.asr]) {
    const row = requireRecord(result, 'Numeric export case');
    const comparisons = requireRecord(row.comparisons, 'Numeric export comparisons');
    if (row.pass !== true || typeof row.id !== 'string' || !row.id ||
        Object.keys(comparisons).length === 0) {
      throw new Error('Local C-denoise numeric export contains a failed or empty case');
    }
    for (const comparison of Object.values(comparisons)) {
      const metric = requireRecord(comparison, 'Numeric export metric');
      if (metric.pass !== true || metric.finite !== true ||
          typeof metric.maxAbs !== 'number' || !Number.isFinite(metric.maxAbs) || metric.maxAbs < 0 ||
          typeof metric.rmse !== 'number' || !Number.isFinite(metric.rmse) || metric.rmse < 0) {
        throw new Error('Local C-denoise numeric export contains failed or non-finite parity metrics');
      }
    }
  }
  const ensembleValidation = requireRecord(validation.localEnsemble, 'Local ensemble validation');
  if (ensembleValidation.pass !== true ||
      ensembleValidation.schema !== 'babel-local-ensemble-browser-fp32-validation-v1' ||
      ensembleValidation.numericalContract !== INFERENCE_RELEASE.numerics.contract) {
    throw new Error('Local ensemble bundle lacks accepted browser-FP32 numerical validation');
  }
  const expectedLanes = INFERENCE_RELEASE.numerics.legacyComparison.totalLanes;
  for (const name of ['textParity', 'browserParity', 'freshAudio']) {
    const proof = requireRecord(ensembleValidation[name], `Local ensemble ${name}`);
    if (proof.pass !== true || proof.exactRows !== true ||
        typeof proof.reportSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(proof.reportSha256) ||
        !Number.isSafeInteger(proof.cases) ||
        (proof.cases as number) < (name === 'freshAudio' ? 1 : expectedLanes)) {
      throw new Error(`Local ensemble ${name} lacks complete, source-bound row validation`);
    }
    if (name === 'browserParity' && proof.referenceRuntime !== INFERENCE_RELEASE.numerics.contract) {
      throw new Error('Local ensemble browser parity uses a different numerical reference');
    }
  }
  const legacy = requireRecord(ensembleValidation.legacyCudaComparison, 'Local ensemble legacy CUDA comparison');
  if (legacy.exactRows !== false || legacy.referenceOnly !== true ||
      legacy.reportSha256 !== INFERENCE_RELEASE.numerics.legacyReportSha256 ||
      legacy.totalLanes !== expectedLanes ||
      legacy.exactLanes !== INFERENCE_RELEASE.numerics.legacyComparison.exactLanes ||
      legacy.punctuationDifferences !== INFERENCE_RELEASE.numerics.legacyComparison.punctuationDifferences) {
    throw new Error('Local ensemble must preserve the approved legacy CUDA diagnostic without claiming exact parity');
  }
  const events = requireRecord(ensembleValidation.eventParity, 'Local ensemble event validation');
  if (events.pass !== true || events.exactTags !== true ||
      events.tasks !== expectedLanes / 2 || events.lanes !== expectedLanes ||
      typeof events.reportSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(events.reportSha256)) {
    throw new Error('Local ensemble lacks complete original-audio event validation');
  }
  const files = validateManifestFiles(manifest, manifest.totalBytes, false);
  return { releaseId: INFERENCE_RELEASE.id, files, totalBytes: manifest.totalBytes as number, source };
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
    const manifestBytes = pointer.manifestBytes ?? 0;
    if (!Number.isSafeInteger(manifestBytes) || manifestBytes < 0 || (isCompactRelease() ? manifestBytes === 0 : manifestBytes !== 0)) return false;
    const required = isCompactRelease() ? Object.keys(PINNED_FILES) : Object.keys(REQUIRED_FILES);
    return total + manifestBytes === pointer.totalBytes && required.every(path => paths.has(path));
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
        manifest.manifestBytes !== pointer.manifestBytes ||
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

type BundleGeneration = { identity: string; files: ManifestFile[] };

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
    return { identity, files };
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
    source: pointer.source, totalBytes: pointer.totalBytes, manifestBytes: pointer.manifestBytes, tested };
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
  if (isStoredStatus(pendingStatus) && pendingStatus.baseUrl === normalizedBaseUrl) {
    if (pendingStatus.state !== 'downloading') return { status: storedStatusView(pendingStatus) };
    const lastUpdateAt = pendingStatus.updatedAt ?? pendingStatus.startedAt;
    const downloadAge =
      typeof lastUpdateAt === 'number' ? Date.now() - lastUpdateAt : Number.POSITIVE_INFINITY;
    const isLive = downloadAge >= 0 && downloadAge <= DOWNLOAD_STALE_AFTER_MS;
    if (isLive) return { status: storedStatusView(pendingStatus) };
    // Keep verified files for an explicitly requested retry; never activate a partial cache.
    await clearStatus(pendingStatus.operationId);
  }

  if (pointer?.baseUrl === normalizedBaseUrl) {
    const generation = await validatedGeneration(pointer);
    if (generation) {
      const tested = await cacheHasWebGpuTest(pointer);
      return {
        status: { state: 'ready', completedBytes: pointer.totalBytes, totalBytes: pointer.totalBytes, tested, source: pointer.source },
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

  if (storedPointer && typeof storedPointer === 'object' &&
      'version' in storedPointer && storedPointer.version !== POINTER_VERSION) {
    return { status: { state: 'error', completedBytes: 0, totalBytes: 0,
      error: 'The cached legacy model bundle is not C-denoise v3. Click Download to install the verified new bundle; old files remain until installation succeeds or you remove them.' } };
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
    throw new Error('The verified C-denoise bundle changed during its test. Test the current bundle again.');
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
    completedBytes = manifest.manifestBytes ?? 0;
    // An explicit install always rescans the active bundle; it never trusts this realm's memo.
    validatedGenerations.clear();
    const active = await readPointer();
    if (active?.baseUrl === normalizedBaseUrl && bundleMetadataJson(active.files) === bundleMetadataJson(manifest.files) &&
        bundleMetadataJson(active.source) === bundleMetadataJson(manifest.source) && await cacheIsComplete(active)) {
      // Key presence is not byte integrity: re-hash every installed file so an explicit
      // Download repairs a corrupted chunk instead of reporting the damaged bundle verified.
      const activeCache = await cacheStorage.open(active.cacheName);
      let intact = true;
      for (const file of manifest.files) {
        throwIfInstallStopped(signal);
        currentPath = file.path; currentFileBytes = 0; phase = 'verifying';
        await publish(file);
        const response = await openCachedModelFile(activeCache, fileUrl(normalizedBaseUrl, file.path), file);
        if (!response || !(await verifyModelResponse(response, file, signal, fileBytes =>
          publish(file, { phase: 'verifying', fileBytes, fileTotalBytes: file.bytes })))) { intact = false; break; }
        completedBytes += file.bytes; currentFileBytes = 0;
      }
      if (intact) {
        await publish();
        await clearStatus(operationId);
        return { state: 'ready', completedBytes: totalBytes, totalBytes, tested: await cacheHasWebGpuTest(active), source: manifest.source };
      }
      completedBytes = manifest.manifestBytes ?? 0; currentFileBytes = 0;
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
      baseUrl: normalizedBaseUrl, totalBytes, manifestBytes: manifest.manifestBytes, files: manifest.files, source: manifest.source };
    if (!(await cacheIsComplete(pointer))) throw new Error('Verified model cache is incomplete; no partial bundle was activated');
    await stageCache.put(fileUrl(normalizedBaseUrl, '__bundle-pointer.json'),
      new Response(JSON.stringify(pointer), { headers: { 'content-type': 'application/json' } }));
    await storage.set({ [POINTER_STORAGE_KEY]: pointer });
    await clearStatus(operationId).catch(() => undefined);
    await Promise.all(previousCacheNames.filter(name => name !== cacheName).map(name => cacheStorage.delete(name).catch(() => false)));
    validatedGenerations.clear();
    return { state: 'ready', completedBytes, totalBytes, tested: false, source: manifest.source };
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
