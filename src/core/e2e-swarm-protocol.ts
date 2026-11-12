import { INFERENCE_RELEASE } from './inference-release';
import type { CachedBundleDescriptor } from './local-model-bundle';
import { LFM3_TEXT_DECODER_PATH } from '@nominy/babel-lfm3/helpers';
import { isMultiPeerMode, isSpeakerLaneFieldName, MAX_SPEAKER_LANES, type L0TimingResponse, type MultiPeerMode } from '@nominy/babel-inference-core/contracts';
import { LEARNED_SEGMENTATION_MAX_LANES } from '@nominy/babel-inference-core/lane-errors';
import type { TranscriptJob } from './types';

/**
 * Swarm model protocol v2. A volunteer of this release advertises timing (`e2e-transcribe`: CTC timing words from
 * the shared encoder) and, only when its LLM text decoder is installed and WebGPU-tested, LLM drafting
 * (`e2e-draft`, `llm` set). A draft is never CTC text as a whole; inside an LLM draft only a runaway row holds its CTC
 * text (CONTRACTS.md C-TEXT-2).
 */
export const E2E_SWARM_MODEL_PROTOCOL = 'babel-e2e-swarm-model-v2';
export const E2E_LEASE_BYTES = 16 * 1024 * 1024;

/** The release's LLM row-text decoder: its declaration and every file it names. */
export interface E2ESwarmLlm {
  textDecoderSha256: string;
  graphSha256: string;
  externalDataSha256: string;
  textAssetsSha256: string;
  vocabSha256: string;
}
export interface E2ESwarmModel {
  protocol: typeof E2E_SWARM_MODEL_PROTOCOL;
  release: string;
  checkpointSha256: string;
  graphSha256: string;
  sidecarSha256: string;
  frontendSha256: string;
  segmentationSha256: string;
  llm: E2ESwarmLlm | null;
}

const RESOURCES = INFERENCE_RELEASE.resources as Readonly<Record<string, string | undefined>>;
const LLM_FILES: Readonly<Record<keyof E2ESwarmLlm, string>> = {
  textDecoderSha256: LFM3_TEXT_DECODER_PATH, graphSha256: 'lfm3/decoder_q8f16.onnx',
  externalDataSha256: 'lfm3/decoder_q8f16.onnx_data', textAssetsSha256: 'lfm3/lfm3-text.json', vocabSha256: 'lfm3/lfm3-vocab.bin'
};
const RELEASE_LLM: Readonly<E2ESwarmLlm> | null = Object.values(LLM_FILES).every(path => RESOURCES[path])
  ? Object.freeze(Object.fromEntries(Object.entries(LLM_FILES).map(([key, path]) => [key, RESOURCES[path]])) as unknown as E2ESwarmLlm)
  : null;
/** A release without the CTC text decoder can only pass its model test by running the LLM on WebGPU. */
const MODEL_TEST_RUNS_LLM = !RESOURCES['e2e/decoder.json'];

/** This release's descriptor for timing only. */
export const E2E_SWARM_TIMING_MODEL: Readonly<E2ESwarmModel> = Object.freeze({
  protocol: E2E_SWARM_MODEL_PROTOCOL, release: INFERENCE_RELEASE.id,
  checkpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256,
  graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
  sidecarSha256: INFERENCE_RELEASE.e2e.sidecarSha256,
  frontendSha256: INFERENCE_RELEASE.e2e.frontendSha256,
  segmentationSha256: INFERENCE_RELEASE.e2e.segmentationSha256,
  llm: null
});
/** This release's descriptor with its LLM text decoder; null for a release without one. */
export const E2E_SWARM_LLM_MODEL: Readonly<E2ESwarmModel> | null = RELEASE_LLM
  ? Object.freeze({ ...E2E_SWARM_TIMING_MODEL, llm: RELEASE_LLM }) : null;

const RELEASE_FILES = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources });

/** What an installed bundle proves: timing once this release's files are installed and tested; LLM drafting too
 * when the release's LLM files are among them and the passed model test ran the LLM. */
export function e2eSwarmModelOf(bundle: CachedBundleDescriptor | null): Readonly<E2ESwarmModel> | null {
  if (!bundle?.tested || bundle.releaseId !== INFERENCE_RELEASE.id ||
      !RELEASE_FILES.every(([path, sha256]) => bundle.files.some(file => file.path === path && file.sha256 === sha256))) return null;
  return E2E_SWARM_LLM_MODEL && MODEL_TEST_RUNS_LLM ? E2E_SWARM_LLM_MODEL : E2E_SWARM_TIMING_MODEL;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A descriptor of exactly this release: its acoustic identity, and `llm` either null or its own LLM decoder. */
export function isE2ESwarmModel(value: unknown): value is E2ESwarmModel {
  if (!record(value) || Object.keys(value).length !== Object.keys(E2E_SWARM_TIMING_MODEL).length ||
      Object.entries(E2E_SWARM_TIMING_MODEL).some(([key, expected]) => key !== 'llm' && value[key] !== expected)) return false;
  const llm = value.llm, expected = E2E_SWARM_LLM_MODEL?.llm;
  return llm === null || (Boolean(expected) && record(llm) && Object.keys(llm).length === Object.keys(expected!).length &&
    Object.entries(expected!).every(([key, sha256]) => llm[key] === sha256));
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
    /** A draft lease without Original audio renders this earlier LLM row text of the task. */
    draftText?: L0TimingResponse;
    options?: { preserveRows?: TranscriptJob['rows'] };
    /** The owner's mode for three or more lanes; absent for one or two. */
    multiPeer?: MultiPeerMode;
  };
  audio: Array<{ fieldName: string; url: string }>;
}

function leasesTrackAudio(lease: E2ESwarmLease): boolean {
  const { payload } = lease;
  return lease.audio.length === payload.tracks.length &&
    new Set(lease.audio.map(entry => entry.fieldName)).size === lease.audio.length &&
    lease.audio.every(entry => payload.tracks.some(track => track.fieldName === entry.fieldName) &&
      entry.url === `/v1/jobs/${encodeURIComponent(lease.jobId)}/audio/${encodeURIComponent(entry.fieldName)}`);
}

export function parseE2ESwarmLease(value: unknown): E2ESwarmLease {
  const lease = value as E2ESwarmLease;
  const payload = lease?.payload;
  if (!lease || !['e2e-transcribe', 'e2e-draft'].includes(lease.operation) ||
      typeof lease.jobId !== 'string' || !lease.jobId || typeof lease.leaseToken !== 'string' || !lease.leaseToken ||
      !payload || typeof payload.taskId !== 'string' || !payload.taskId.trim() || payload.taskId.length > 256 ||
      !isE2ESwarmModel(payload.e2eModel) || !Array.isArray(payload.tracks) || payload.tracks.length < 1 || payload.tracks.length > MAX_SPEAKER_LANES ||
      payload.tracks.some(track => !track || typeof track.lane !== 'string' || !track.lane.trim() || track.lane.length > 128 ||
        !isSpeakerLaneFieldName(track.fieldName) ||
        !/^[a-f0-9]{64}$/.test(track.sourceSha256) || !Number.isSafeInteger(track.bytes) || track.bytes < 44 || track.bytes > 240 * 1024 * 1024) ||
      new Set(payload.tracks.map(track => track.lane)).size !== payload.tracks.length ||
      new Set(payload.tracks.map(track => track.fieldName)).size !== payload.tracks.length || !Array.isArray(lease.audio) ||
      (payload.tracks.length > LEARNED_SEGMENTATION_MAX_LANES ? !isMultiPeerMode(payload.multiPeer) : payload.multiPeer !== undefined)) {
    throw new Error('Invalid or incompatible shared E2E lease.');
  }
  if (lease.operation === 'e2e-transcribe') {
    if (payload.timing !== undefined || payload.draftText !== undefined || payload.options !== undefined || !leasesTrackAudio(lease)) {
      throw new Error('Invalid shared E2E audio lease.');
    }
  } else {
    // Draft leases carry the owner's timing (and any earlier LLM row text) without the owner's bearer.
    const ownerFree = [payload.timing, ...payload.draftText === undefined ? [] : [payload.draftText]]
      .every(timing => record(timing) && timing.taskId === payload.taskId && !('accessToken' in timing));
    if (payload.e2eModel.llm === null || !ownerFree ||
        (payload.draftText === undefined ? !leasesTrackAudio(lease) : lease.audio.length)) {
      throw new Error('Invalid shared E2E draft lease.');
    }
  }
  return lease;
}
