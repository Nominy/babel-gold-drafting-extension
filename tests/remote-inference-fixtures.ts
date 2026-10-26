import { INFERENCE_RELEASE, SHARED_E2E_PROTOCOL } from '../src/core/inference-release';
import { DEFAULT_SETTINGS } from '../src/core/settings';

export const remoteSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote' as const,
  l0CustomBaseUrl: 'https://engine.test', remoteInferenceApiKey: 'host-secret' };
export const applicationSourceSha256 = 'c'.repeat(64), runtimeBuildSha256 = 'd'.repeat(64);
export const capability = { ready: true, protocol: SHARED_E2E_PROTOCOL, release: INFERENCE_RELEASE.id,
  provider: 'webgpu', audio: 'original', neuralCpuFallback: false, llm: false,
  applicationSourceSha256, runtimeBuildSha256,
  e2e: INFERENCE_RELEASE.e2e, graphs: INFERENCE_RELEASE.graphs, resources: INFERENCE_RELEASE.resources };
export const remoteModels = { release: INFERENCE_RELEASE.id, e2e: { audio: 'original', llm: false },
  execution: { provider: 'webgpu', observedNeuralCpuFallback: false, applicationSourceSha256, runtimeBuildSha256,
    model: { checkpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256, graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
      sidecarSha256: INFERENCE_RELEASE.e2e.sidecarSha256 } } };
export function installRemoteBuildIdentity(): () => void {
  const values = { __BABEL_APPLICATION_SOURCE_SHA256__: applicationSourceSha256, __BABEL_ORT_RUNTIME_BUILD_SHA256__: runtimeBuildSha256 };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, values);
  return () => { for (const key of Object.keys(values)) {
    const descriptor = previous[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } };
}
export function capabilityResponse(): Response { return Response.json(capability); }
