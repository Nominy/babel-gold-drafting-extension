import release from '../../model-release.json';
import type { ExtensionSettings } from './types';
export const INFERENCE_RELEASE = Object.freeze(release);
// Legacy coordinator features retain their independent protocol release.
export const INFERENCE_HEADERS = Object.freeze({ 'X-Babel-Inference-Release': release.remoteReleaseId });
export const SHARED_E2E_PROTOCOL = 'babel-shared-e2e-webgpu-v1';

/** Why a Remote GPU server can't serve: `address` (setting), `unreachable`, `http` (bad status), `incompatible` (not a
 * Gold server), `not-ready`, `release` (serves another model release), `no-llm-drafting` (no LLM drafting capacity). */
export type RemoteInferenceErrorReason = 'address' | 'unreachable' | 'http' | 'incompatible' | 'not-ready' | 'release' | 'no-llm-drafting';

export class RemoteInferenceError extends Error {
  constructor(readonly reason: RemoteInferenceErrorReason, message: string) {
    super(message);
    this.name = 'RemoteInferenceError';
  }
}

/** A server timing this release; `drafting` when it can also draft LLM row text (remote drafting is never CTC text). */
export interface RemoteInferenceCapability {
  readonly baseUrl: string;
  readonly ready: true;
  readonly protocol: typeof SHARED_E2E_PROTOCOL;
  readonly release: string;
  readonly provider: 'webgpu';
  readonly audio: 'original';
  readonly neuralCpuFallback: false;
  readonly llm: false;
  readonly drafting: boolean;
}

export function remoteInferenceHeaders(settings: ExtensionSettings, capability?: RemoteInferenceCapability): Record<string, string> {
  return { ...(capability ? { 'X-Babel-E2E-Release': capability.release } : {}),
    ...(settings.remoteInferenceApiKey ? { 'X-Babel-Remote-Key': settings.remoteInferenceApiKey } : {}) };
}

export function getRemoteInferenceBaseUrl(settings: ExtensionSettings): string {
  const value = settings.l0CustomBaseUrl.trim();
  if (!value) throw new RemoteInferenceError('address', 'Add a server address for Remote GPU in Gold settings.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new RemoteInferenceError('address', 'The Remote GPU server address isn’t valid. Check it in Gold settings.');
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new RemoteInferenceError('address', 'The Remote GPU server address must start with https://.');
  }
  return value.replace(/\/+$/, '');
}

/** Discover the server-owned pipeline before admitting audio; local model installation is irrelevant. Discovery asks
 * for this Gold version's model release (a server may also serve older releases to older clients): timing from another
 * model is refused, never silently used. */
export async function assertRemoteInferenceCompatible(settings: ExtensionSettings,
  options: { signal?: AbortSignal; fetch?: typeof fetch } = {}): Promise<RemoteInferenceCapability> {
  const base = getRemoteInferenceBaseUrl(settings);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${base}/v1/e2e/capabilities`, {
      headers: { ...remoteInferenceHeaders(settings), 'X-Babel-E2E-Release': release.id, Accept: 'application/json' },
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
    });
  } catch {
    throw new RemoteInferenceError('unreachable', 'Remote GPU server isn’t reachable. No audio was sent. Check the server address in Gold settings.');
  }
  if (response.status === 426) {
    throw new RemoteInferenceError('release', `Remote GPU server doesn’t serve this Gold version’s model “${release.id}”. ` +
      'No audio was sent. Use This PC until the server is updated.');
  }
  if (!response.ok) {
    throw new RemoteInferenceError('http', `Remote GPU server isn’t responding properly. No audio was sent. Check the server address in Gold settings. (HTTP ${response.status})`);
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new RemoteInferenceError('incompatible', 'This server can’t draft for Gold. No audio was sent. Check the server address in Gold settings.'); }
  const report = payload as (Partial<Omit<RemoteInferenceCapability, 'drafting'>> & {
    operations?: Record<string, { ready?: unknown; llm?: unknown } | undefined> }) | null;
  const operations = report?.operations;
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      report.ready !== true || report.protocol !== SHARED_E2E_PROTOCOL ||
      typeof report.release !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(report.release) ||
      report.provider !== 'webgpu' || report.audio !== 'original' ||
      report.neuralCpuFallback !== false || report.llm !== false ||
      (operations !== undefined && operations?.['e2e-transcribe']?.ready !== true)) {
    throw new RemoteInferenceError('not-ready', 'Remote GPU server isn’t ready. Try again later.');
  }
  if (report.release !== release.id) {
    throw new RemoteInferenceError('release', `Remote GPU server runs the model “${report.release}”, not this Gold version’s ` +
      `“${release.id}”. No audio was sent. Use This PC until the server is updated.`);
  }
  const draft = operations?.['e2e-draft'];
  // Own an immutable operation-scoped snapshot, never a mutable shared negotiation cache.
  return Object.freeze({
    baseUrl: base,
    ready: true, protocol: SHARED_E2E_PROTOCOL, release: report.release, provider: 'webgpu',
    audio: 'original', neuralCpuFallback: false, llm: false, drafting: draft?.ready === true && draft.llm === true
  });
}

/** A remote result's provenance: this capability's release on WebGPU, timing CTC (`llm: false`) or draft LLM text. */
export function assertRemoteModelResult(models: Record<string, unknown>, capability: RemoteInferenceCapability, llm: boolean): void {
  const execution = models.execution as Record<string, unknown> | null | undefined;
  const e2e = models.e2e as Record<string, unknown> | null | undefined;
  if (models.release !== capability.release || execution?.provider !== 'webgpu' ||
      execution.observedNeuralCpuFallback !== false ||
      e2e?.audio !== 'original' || e2e.llm !== llm) {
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

