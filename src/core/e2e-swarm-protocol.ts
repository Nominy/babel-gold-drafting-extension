import { INFERENCE_RELEASE, SHARED_E2E_PROTOCOL } from './inference-release';
import type { CachedBundleDescriptor } from './local-model-bundle';
import type { L0TimingResponse, TranscriptJob } from './types';

export const E2E_LEASE_BYTES = 16 * 1024 * 1024;
export interface E2ESwarmModel {
  protocol: typeof SHARED_E2E_PROTOCOL;
  release: string;
  checkpointSha256: string;
  graphSha256: string;
  sidecarSha256: string;
  frontendSha256: string;
  segmentationSha256: string;
  decoderSha256: string;
}
export const E2E_SWARM_MODEL: Readonly<E2ESwarmModel> = Object.freeze({
  protocol: SHARED_E2E_PROTOCOL, release: INFERENCE_RELEASE.id,
  checkpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256,
  graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
  sidecarSha256: INFERENCE_RELEASE.e2e.sidecarSha256,
  frontendSha256: INFERENCE_RELEASE.e2e.frontendSha256,
  segmentationSha256: INFERENCE_RELEASE.e2e.segmentationSha256,
  // CTC text decode configuration; an LLM-text release has none, so it cannot serve the CTC swarm protocol.
  decoderSha256: (INFERENCE_RELEASE.resources as Readonly<Record<string, string | undefined>>)['e2e/decoder.json'] ?? ''
});
const RELEASE_FILES = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources });
export function isE2ESwarmBundleReady(bundle: CachedBundleDescriptor | null): boolean {
  return Boolean(E2E_SWARM_MODEL.decoderSha256 && bundle?.tested && bundle.releaseId === INFERENCE_RELEASE.id &&
    RELEASE_FILES.every(([path, sha256]) => bundle.files.some(file => file.path === path && file.sha256 === sha256)));
}

export function sameE2ESwarmModel(value: unknown): value is E2ESwarmModel {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(E2E_SWARM_MODEL).every(key => (value as Record<string, unknown>)[key] === E2E_SWARM_MODEL[key as keyof E2ESwarmModel]) &&
    Object.keys(value).length === Object.keys(E2E_SWARM_MODEL).length);
}
export interface E2ESwarmTrack {
  lane: string;
  fieldName: string;
  sourceSha256: string;
  bytes: number;
}
export interface E2ESwarmLease {
  jobId: string;
  leaseToken: string;
  operation: 'e2e-transcribe' | 'e2e-draft';
  payload: {
    taskId: string;
    e2eModel: E2ESwarmModel;
    tracks: E2ESwarmTrack[];
    timing?: L0TimingResponse;
    options?: { preserveRows?: TranscriptJob['rows'] };
  };
  audio: Array<{ fieldName: string; url: string }>;
}
export function parseE2ESwarmLease(value: unknown): E2ESwarmLease {
  const lease = value as E2ESwarmLease;
  const payload = lease?.payload;
  if (!lease || !['e2e-transcribe', 'e2e-draft'].includes(lease.operation) ||
      typeof lease.jobId !== 'string' || !lease.jobId || typeof lease.leaseToken !== 'string' || !lease.leaseToken ||
      !payload || typeof payload.taskId !== 'string' || !payload.taskId.trim() || payload.taskId.length > 256 ||
      !sameE2ESwarmModel(payload.e2eModel) || !Array.isArray(payload.tracks) || payload.tracks.length < 1 || payload.tracks.length > 2 ||
      payload.tracks.some(track => !track || typeof track.lane !== 'string' || !track.lane.trim() || track.lane.length > 128 ||
        typeof track.fieldName !== 'string' || !/^audio:[12]$/.test(track.fieldName) ||
        !/^[a-f0-9]{64}$/.test(track.sourceSha256) || !Number.isSafeInteger(track.bytes) || track.bytes < 44 || track.bytes > 240 * 1024 * 1024) ||
      new Set(payload.tracks.map(track => track.lane)).size !== payload.tracks.length ||
      new Set(payload.tracks.map(track => track.fieldName)).size !== payload.tracks.length || !Array.isArray(lease.audio)) {
    throw new Error('Invalid or incompatible shared E2E lease.');
  }
  if (lease.operation === 'e2e-transcribe') {
    if (payload.timing !== undefined || payload.options !== undefined || lease.audio.length !== payload.tracks.length ||
        new Set(lease.audio.map(entry => entry.fieldName)).size !== lease.audio.length ||
        lease.audio.some(entry => !payload.tracks.some(track => track.fieldName === entry.fieldName) ||
          entry.url !== `/v1/jobs/${encodeURIComponent(lease.jobId)}/audio/${encodeURIComponent(entry.fieldName)}`)) {
      throw new Error('Invalid shared E2E audio lease.');
    }
  } else if (lease.audio.length || !payload.timing || typeof payload.timing !== 'object' ||
      Array.isArray(payload.timing) || payload.timing.taskId !== payload.taskId || 'accessToken' in payload.timing) {
    throw new Error('Invalid shared E2E draft lease.');
  }
  return lease;
}
