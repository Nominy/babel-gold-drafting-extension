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
  if (!value) throw new Error('Add a server address for Remote GPU in Gold settings.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('The Remote GPU server address isn’t valid. Check it in Gold settings.');
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('The Remote GPU server address must start with https://.');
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
    throw new Error('Remote GPU server isn’t reachable. No audio was sent. Check the server address in Gold settings.');
  }
  if (!response.ok) throw new Error(`Remote GPU server isn’t responding properly. No audio was sent. Check the server address in Gold settings. (HTTP ${response.status})`);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new Error('This server can’t draft for Gold. No audio was sent. Check the server address in Gold settings.'); }
  const report = payload as Partial<RemoteInferenceCapability> | null;
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      report.ready !== true || report.protocol !== SHARED_E2E_PROTOCOL ||
      typeof report.release !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(report.release) ||
      report.provider !== 'webgpu' || report.audio !== 'original' ||
      report.neuralCpuFallback !== false || report.llm !== false) {
    throw new Error('Remote GPU server isn’t ready. Try again later.');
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
    throw new Error('Remote GPU server sent an unexpected result. Check the server address in Gold settings.');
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

