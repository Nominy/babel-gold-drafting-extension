import { INFERENCE_RELEASE, SHARED_E2E_PROTOCOL } from '../src/core/inference-release';
import { DEFAULT_SETTINGS } from '../src/core/settings';

export const remoteSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote' as const,
  l0CustomBaseUrl: 'https://engine.test', remoteInferenceApiKey: 'host-secret' };
// Deliberately different from every client-local identity; clients install no model bundle.
export const applicationSourceSha256 = 'c'.repeat(64), runtimeBuildSha256 = 'd'.repeat(64);
const serverPin = 'e'.repeat(64);
/** A server timing this Gold version's release, with LLM drafting ready. */
export const capability = { ready: true, protocol: SHARED_E2E_PROTOCOL, release: INFERENCE_RELEASE.id,
  provider: 'webgpu', audio: 'original', neuralCpuFallback: false, llm: false,
  applicationSourceSha256, runtimeBuildSha256,
  e2e: Object.fromEntries(Object.keys(INFERENCE_RELEASE.e2e).map(key => [key, serverPin])),
  operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: true, llm: true } } };
/** Timing provenance (CTC timing words). */
export const remoteModels = { release: capability.release, e2e: { audio: 'original', llm: false },
  execution: { provider: 'webgpu', observedNeuralCpuFallback: false, applicationSourceSha256, runtimeBuildSha256,
    model: { releaseId: capability.release, checkpointSha256: capability.e2e.checkpointSha256,
      graphSha256: capability.e2e.graphSha256, sidecarSha256: capability.e2e.sidecarSha256,
      frontendSha256: capability.e2e.frontendSha256, segmentationSha256: capability.e2e.segmentationSha256 } } };
/** Draft provenance (LLM row text). */
export const remoteDraftModels = { ...remoteModels, e2e: { audio: 'original', llm: true } };
export function capabilityResponse(changes: Record<string, unknown> = {}): Response {
  return Response.json({ ...capability, ...changes });
}
