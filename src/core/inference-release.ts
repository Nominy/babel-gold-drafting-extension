import release from '../../model-release.json';
import type { ExtensionSettings } from './types';
export const INFERENCE_RELEASE = Object.freeze(release);
// Legacy coordinator features retain their independent protocol release.
export const INFERENCE_HEADERS = Object.freeze({ 'X-Babel-Inference-Release': release.remoteReleaseId });
export const SHARED_E2E_PROTOCOL = 'babel-shared-e2e-webgpu-v1';

export function remoteInferenceHeaders(settings: ExtensionSettings): Record<string, string> {
  return { 'X-Babel-E2E-Release': release.id,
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

function sameIdentity(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = Object.keys(left), b = Object.keys(right);
  return a.length === b.length && a.every(key => Object.prototype.hasOwnProperty.call(right, key) &&
    sameIdentity((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/** No audio is admitted until a ready host proves this exact deployed pipeline. */
export async function assertRemoteInferenceCompatible(settings: ExtensionSettings): Promise<void> {
  const base = getRemoteInferenceBaseUrl(settings);
  let response: Response;
  try {
    response = await fetch(`${base}/v1/e2e/capabilities`, {
      headers: { ...remoteInferenceHeaders(settings), Accept: 'application/json' }, signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw new Error('Remote shared E2E server is unavailable. No audio was uploaded. Configure a deployed matching GPU server in Gold Options.');
  }
  if (!response.ok) throw new Error(`Remote GPU capability check failed (HTTP ${response.status}). No audio was uploaded; legacy ensemble servers are incompatible.`);
  let report: Record<string, unknown> | null;
  try { report = await response.json() as Record<string, unknown> | null; }
  catch { throw new Error('Remote GPU server returned no valid shared E2E capability. No audio was uploaded; legacy servers are incompatible.'); }
  const app = getLocalApplicationSourceSha256(), ort = getLocalOrtRuntimeBuildSha256();
  if (!app || !ort || !report || report.ready !== true || report.protocol !== SHARED_E2E_PROTOCOL ||
      report.release !== release.id || report.provider !== 'webgpu' || report.audio !== 'original' ||
      report.neuralCpuFallback !== false || report.llm !== false ||
      report.applicationSourceSha256 !== app || report.runtimeBuildSha256 !== ort ||
      !sameIdentity(report.e2e, release.e2e) || !sameIdentity(report.graphs, release.graphs) ||
      !sameIdentity(report.resources, release.resources)) {
    throw new Error('Remote GPU server is incompatible or not ready: it must run this exact shared E2E checkpoint, heads, decoder, application and WebGPU runtime. No audio was uploaded; the legacy ensemble is not supported.');
  }
}

export function assertRemoteModelResult(models: Record<string, unknown>): void {
  const execution = models.execution as Record<string, unknown> | undefined;
  const model = execution?.model as Record<string, unknown> | undefined;
  const e2e = models.e2e as Record<string, unknown> | undefined;
  if (models.release !== release.id || execution?.provider !== 'webgpu' ||
      execution.observedNeuralCpuFallback !== false ||
      execution.applicationSourceSha256 !== getLocalApplicationSourceSha256() ||
      execution.runtimeBuildSha256 !== getLocalOrtRuntimeBuildSha256() ||
      model?.checkpointSha256 !== release.e2e.checkpointSha256 ||
      model.graphSha256 !== release.e2e.graphSha256 || model.sidecarSha256 !== release.e2e.sidecarSha256 ||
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
