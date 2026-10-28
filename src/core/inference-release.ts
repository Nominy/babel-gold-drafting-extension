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


/** Discover the server-owned pipeline before admitting audio; local model installation is irrelevant. */
export async function assertRemoteInferenceCompatible(settings: ExtensionSettings,
  options: { signal?: AbortSignal; fetch?: typeof fetch } = {}): Promise<RemoteInferenceCapability> {
  const base = getRemoteInferenceBaseUrl(settings);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${base}/v1/e2e/capabilities`, {
      headers: { ...remoteInferenceHeaders(settings), Accept: 'application/json' },
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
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
      report.neuralCpuFallback !== false || report.llm !== false) {
    throw new Error('Remote GPU server is not ready or does not support the shared E2E response protocol.');
  }
  // Own an immutable operation-scoped snapshot, never a mutable shared negotiation cache.
  return Object.freeze({
    baseUrl: base,
    ready: true, protocol: SHARED_E2E_PROTOCOL, release: report.release, provider: 'webgpu',
    audio: 'original', neuralCpuFallback: false, llm: false
  });
}

export function assertRemoteModelResult(models: Record<string, unknown>, capability: RemoteInferenceCapability): void {
  const execution = models.execution as Record<string, unknown> | null | undefined;
  const e2e = models.e2e as Record<string, unknown> | null | undefined;
  if (models.release !== capability.release || execution?.provider !== 'webgpu' ||
      execution.observedNeuralCpuFallback !== false ||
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

