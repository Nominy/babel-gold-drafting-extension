import release from '../../model-release.json';
import type { ExtensionSettings } from './types';
export const INFERENCE_RELEASE = Object.freeze(release);
// Legacy coordinator features retain their independent protocol release.
export const INFERENCE_HEADERS = Object.freeze({ 'X-Babel-Inference-Release': release.remoteReleaseId });
export const SHARED_E2E_PROTOCOL = 'babel-shared-e2e-webgpu-v1';

export interface RemoteInferenceCapability {
  readonly baseUrl: string;
  readonly ready: true;
  readonly protocol: typeof SHARED_E2E_PROTOCOL;
  readonly release: string;
  readonly provider: 'webgpu';
  readonly audio: 'original';
  readonly neuralCpuFallback: false;
  readonly llm: false;
  readonly applicationSourceSha256: string;
  readonly runtimeBuildSha256: string;
  readonly e2e: Readonly<Record<string, string>>;
  readonly graphs: Readonly<Record<string, string>>;
  readonly resources: Readonly<Record<string, string>>;
}

export function remoteInferenceHeaders(settings: ExtensionSettings, capability?: RemoteInferenceCapability): Record<string, string> {
  return { ...(capability ? { 'X-Babel-E2E-Release': capability.release } : {}),
    ...(settings.remoteInferenceApiKey ? { 'X-Babel-Remote-Key': settings.remoteInferenceApiKey } : {}) };
}

export function getRemoteInferenceBaseUrl(settings: ExtensionSettings): string {
  const value = settings.l0CustomBaseUrl.trim();
  if (!value) throw new Error('Remote GPU requires an explicitly configured shared E2E server address in Gold Options.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Remote GPU address must be an HTTP(S) base URL without credentials, query, or fragment.');
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Remote GPU requires HTTPS outside localhost to protect recordings and credentials.');
  }
  return value.replace(/\/+$/, '');
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isPinMap(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([key, pin]) => Boolean(key.trim()) && isSha256(pin));
}

/** Discover the server-owned pipeline before admitting audio; local model installation is irrelevant. */
export async function assertRemoteInferenceCompatible(settings: ExtensionSettings): Promise<RemoteInferenceCapability> {
  const base = getRemoteInferenceBaseUrl(settings);
  let response: Response;
  try {
    response = await fetch(`${base}/v1/e2e/capabilities`, {
      headers: { ...remoteInferenceHeaders(settings), Accept: 'application/json' }, signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw new Error('Remote shared E2E server is unavailable. No audio was uploaded. Configure a deployed compatible GPU server in Gold Options.');
  }
  if (!response.ok) throw new Error(`Remote GPU capability check failed (HTTP ${response.status}). No audio was uploaded; legacy ensemble servers are incompatible.`);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new Error('Remote GPU server returned no valid shared E2E capability. No audio was uploaded; legacy servers are incompatible.'); }
  const report = payload as Partial<RemoteInferenceCapability> | null;
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      report.ready !== true || report.protocol !== SHARED_E2E_PROTOCOL ||
      typeof report.release !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(report.release) ||
      report.provider !== 'webgpu' || report.audio !== 'original' ||
      report.neuralCpuFallback !== false || report.llm !== false ||
      !isSha256(report.applicationSourceSha256) || !isSha256(report.runtimeBuildSha256) ||
      !isPinMap(report.e2e) || !isPinMap(report.graphs) || !isPinMap(report.resources) ||
      !['checkpointSha256', 'checkpointConfigSha256', 'graphSha256', 'sidecarSha256',
        'frontendSha256', 'segmentationSha256', 'verificationSha256'].every(key => isSha256(report.e2e?.[key])) ||
      !isSha256(report.graphs['e2e/segmentation.onnx']) || !isSha256(report.graphs['e2e/edges.onnx']) ||
      !isSha256(report.resources['e2e/decoder.json']) ||
      report.graphs['e2e/e2e-tag.fp16.onnx'] !== report.e2e.graphSha256 ||
      report.resources['e2e/e2e-tag.json'] !== report.e2e.sidecarSha256 ||
      report.resources['e2e/asr-frontend.json'] !== report.e2e.frontendSha256 ||
      report.resources['e2e/segmentation.json'] !== report.e2e.segmentationSha256 ||
      report.resources['e2e/verification.json'] !== report.e2e.verificationSha256) {
    throw new Error('Remote GPU server is incompatible or not ready: a supported shared E2E protocol, valid model/application/runtime identities and hardware WebGPU are required. No audio was uploaded; the legacy ensemble is not supported.');
  }
  // Own an immutable operation-scoped snapshot, never a mutable shared negotiation cache.
  return Object.freeze({
    baseUrl: base,
    ready: true, protocol: SHARED_E2E_PROTOCOL, release: report.release, provider: 'webgpu',
    audio: 'original', neuralCpuFallback: false, llm: false,
    applicationSourceSha256: report.applicationSourceSha256, runtimeBuildSha256: report.runtimeBuildSha256,
    e2e: Object.freeze({ ...report.e2e }), graphs: Object.freeze({ ...report.graphs }),
    resources: Object.freeze({ ...report.resources })
  });
}

export function assertRemoteModelResult(models: Record<string, unknown>, capability: RemoteInferenceCapability): void {
  const execution = models.execution as Record<string, unknown> | null | undefined;
  const model = execution?.model as Record<string, unknown> | null | undefined;
  const e2e = models.e2e as Record<string, unknown> | null | undefined;
  if (models.release !== capability.release || execution?.provider !== 'webgpu' ||
      execution.observedNeuralCpuFallback !== false ||
      execution.applicationSourceSha256 !== capability.applicationSourceSha256 ||
      execution.runtimeBuildSha256 !== capability.runtimeBuildSha256 ||
      model?.releaseId !== capability.release ||
      !['checkpointSha256', 'graphSha256', 'sidecarSha256', 'frontendSha256', 'segmentationSha256']
        .every(key => model?.[key] === capability.e2e[key]) ||
      e2e?.audio !== 'original' || e2e.llm !== false) {
    throw new Error('Remote GPU returned a result from an incompatible pipeline.');
  }
}
/** Esbuild injects a fresh snapshot after preparation and on each watch rebuild. */
declare const __BABEL_APPLICATION_SOURCE_SHA256__: string;
export function getLocalApplicationSourceSha256(): string | undefined {
  const value = typeof __BABEL_APPLICATION_SOURCE_SHA256__ === 'string' ? __BABEL_APPLICATION_SOURCE_SHA256__ : undefined;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}
/** Injected from the actual guarded JSEP build, never from model approval metadata. */
declare const __BABEL_ORT_RUNTIME_BUILD_SHA256__: string;
export function getLocalOrtRuntimeBuildSha256(): string | undefined {
  const value = typeof __BABEL_ORT_RUNTIME_BUILD_SHA256__ === 'string' ? __BABEL_ORT_RUNTIME_BUILD_SHA256__ : undefined;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function assertReleasedGraphs(files: readonly { path: string; sha256: string }[]): void {
  for (const [path, sha] of Object.entries(release.graphs)) {
    if (files.find(file => file.path === path)?.sha256 !== sha) {
      throw new Error('A model update is required. Download and test the matching local e2e-tag model in Gold Options.');
    }
  }
}

export function assertReleasedResources(files: readonly { path: string; sha256: string }[]): void {
  for (const [path, sha] of Object.entries(release.resources)) {
    if (files.find(file => file.path === path)?.sha256 !== sha) {
      throw new Error(`Local e2e-tag model resource ${path} does not match this extension release. Download the matching model in Gold Options.`);
    }
  }
}
