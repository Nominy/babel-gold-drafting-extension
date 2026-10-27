import { INFERENCE_RELEASE, SHARED_E2E_PROTOCOL } from '../src/core/inference-release';
import { DEFAULT_SETTINGS } from '../src/core/settings';

export const remoteSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote' as const,
  l0CustomBaseUrl: 'https://engine.test', remoteInferenceApiKey: 'host-secret' };
// Deliberately different from every client-local identity; clients install no model bundle.
export const applicationSourceSha256 = 'c'.repeat(64), runtimeBuildSha256 = 'd'.repeat(64);
const serverPin = 'e'.repeat(64);
export const capability = { ready: true, protocol: SHARED_E2E_PROTOCOL, release: 'server-e2e-v99',
  provider: 'webgpu', audio: 'original', neuralCpuFallback: false, llm: false,
  applicationSourceSha256, runtimeBuildSha256,
  e2e: Object.fromEntries(Object.keys(INFERENCE_RELEASE.e2e).map(key => [key, serverPin])),
  graphs: Object.fromEntries(Object.keys(INFERENCE_RELEASE.graphs).map(path => [path, serverPin])),
  resources: Object.fromEntries(Object.keys(INFERENCE_RELEASE.resources).map(path => [path, serverPin])) };
export const remoteModels = { release: capability.release, e2e: { audio: 'original', llm: false },
  execution: { provider: 'webgpu', observedNeuralCpuFallback: false, applicationSourceSha256, runtimeBuildSha256,
    model: { releaseId: capability.release, checkpointSha256: capability.e2e.checkpointSha256,
      graphSha256: capability.e2e.graphSha256, sidecarSha256: capability.e2e.sidecarSha256,
      frontendSha256: capability.e2e.frontendSha256, segmentationSha256: capability.e2e.segmentationSha256 } } };
export function capabilityResponse(): Response { return Response.json(capability); }
