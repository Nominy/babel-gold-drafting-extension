import { assertRemoteInferenceCompatible, assertRemoteModelResult, getRemoteInferenceBaseUrl, remoteInferenceHeaders, type RemoteInferenceCapability } from './inference-release';
import { assertL0WavAudio, type PreparedL0Track } from './l0-client';
import { multiPeerMode } from './settings';
import { buildCanonicalTaskIdentity } from './transcript';
import {
  L0_TIMING_TOKEN_MESSAGE_TYPE,
  L0_TIMING_TOKEN_VERSION,
  isL0TimingTokenResponse,
  type L0TimingTokenRequest
} from './l0-timing-token-protocol';
import type { CapturedAudioTrack, ExtensionSettings, TranscriptJob } from './types';
import { MAX_SPEAKER_LANES, type L0TimingResponse, type L0TimingToken, type LocalInferenceProgress, type MultiPeerMode } from '@nominy/babel-inference-core/contracts';
import { LEARNED_SEGMENTATION_MAX_LANES, LearnedSegmentationLaneLimitError, SpeakerLaneLimitError } from '@nominy/babel-inference-core/lane-errors';

const L0_TIMING_PATH = '/v1/e2e/transcribe';
const L0_TIMING_LOOKUP_PATH = '/v1/e2e/timing/lookup';
const L0_QUEUE_PATH = '/v1/e2e/queue';
const DEFAULT_QUEUE_POLL_INTERVAL_MS = 500;
async function ensureTimingAccessToken(taskId: string): Promise<string> {
  const request: L0TimingTokenRequest = {
    type: L0_TIMING_TOKEN_MESSAGE_TYPE,
    version: L0_TIMING_TOKEN_VERSION,
    taskId
  };
  const response: unknown = await chrome.runtime.sendMessage(request);
  if (!isL0TimingTokenResponse(response, request)) {
    throw new Error('The background returned an invalid timing credential response.');
  }
  if (!response.ok) throw new Error(`Couldn’t start timestamps. Reload the page and try again. (${response.error})`);
  return response.token;
}


export async function timingAuthorization(taskId: string): Promise<Record<string, string>> {
  const token = await ensureTimingAccessToken(taskId);
  return { Authorization: `Bearer ${token}` };
}

export async function lookupL0Timing(settings: ExtensionSettings, taskId: string): Promise<L0TimingResponse | null> {
  const capability = await assertRemoteInferenceCompatible(settings);
  const response = await fetch(`${capability.baseUrl}${L0_TIMING_LOOKUP_PATH}`, {
    method: 'POST',
    headers: {
      ...remoteInferenceHeaders(settings, capability),
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...await timingAuthorization(taskId)
    },
    body: JSON.stringify({ taskId })
  });
  if (response.status === 404) return null;
  const payload = await parseResponsePayload(response);
  if (!response.ok) throw new Error(`Couldn’t get timestamps. Try again. (${responseError(response.status, payload)})`);
  const parsed = parseL0TimingResponse(payload, taskId);
  assertRemoteModelResult(parsed.models, capability, false);
  return parsed;
}


export type L0TimingQueueStatus =
  | { requestId: string; status: 'preparing' }
  | { requestId: string; status: 'queued'; position: number; queuedCount: number }
  | { requestId: string; status: 'running'; position: 0; queuedCount: number }
  | { requestId: string; status: 'completed'; position: 0; queuedCount: number };

export interface L0TimingRequestCallbacks {
  onQueueStatus?: (status: L0TimingQueueStatus) => void;
  onInferenceProgress?: (progress: LocalInferenceProgress) => void;
  pollIntervalMs?: number;
  waitForPoll?: (signal: AbortSignal) => Promise<void>;
}

function normalizedLane(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
}

/** `audioTracks` need only their lane identities: the offscreen host matches lanes from wire metadata before resolving any audio. */
export function prepareL0TimingTracks<Audio extends Pick<CapturedAudioTrack, 'speakerKey' | 'trackLabel'> = CapturedAudioTrack>(
  job: TranscriptJob,
  audioTracks: Audio[],
  /** `multiPeer`: the mode 3+ speaker tasks time with (settings multiPeerMode); without it they are refused. */
  options: { allowMissingPeer?: boolean; multiPeer?: MultiPeerMode } = {}
): Array<Omit<PreparedL0Track, 'audio'> & { audio: Audio }> {
  const transcriptLaneByKey = new Map<string, string>();
  // Every native recording lane is a speaker, including one with no rows yet; then the speakers of the rows.
  for (const lane of [...(job.speakerLanes ?? []), ...job.rows.map((row) => row.speakerKey)]) {
    const key = normalizedLane(lane);
    if (key && !transcriptLaneByKey.has(key)) {
      transcriptLaneByKey.set(key, lane.trim());
    }
  }

  const candidates = audioTracks
    .map((audio) => {
      const identities = [audio.speakerKey, audio.trackLabel]
        .map((identity) => identity?.trim() || '')
        .filter((identity, index, all) => Boolean(identity) && all.indexOf(identity) === index);
      const matchedLane = identities
        .map((identity) => transcriptLaneByKey.get(normalizedLane(identity)))
        .find((lane): lane is string => Boolean(lane));
      return { audio, identities, matchedLane };
    })
    .filter((candidate) => candidate.identities.length > 0)
    .sort((left, right) => Number(Boolean(right.matchedLane)) - Number(Boolean(left.matchedLane)));

  const selected: Array<Omit<PreparedL0Track, 'audio'> & { audio: Audio }> = [];
  const selectedLanes = new Set<string>();
  for (const candidate of candidates) {
    const laneChoices = candidate.matchedLane
      ? [candidate.matchedLane, ...candidate.identities]
      : candidate.identities;
    const lane = laneChoices.find((choice) => !selectedLanes.has(normalizedLane(choice)));
    if (!lane) {
      continue;
    }
    selectedLanes.add(normalizedLane(lane));
    selected.push({
      lane,
      fieldName: `audio:${selected.length + 1}`,
      audio: candidate.audio
    });
  }
  // The task's speakers: captured lanes plus native lanes (recording ids) whose audio is still missing.
  const laneCount = new Set([...transcriptLaneByKey.keys(), ...selectedLanes]).size;
  if (laneCount > MAX_SPEAKER_LANES) throw new SpeakerLaneLimitError(laneCount);
  // Timing (local or Remote GPU) is the learned segmentation model, which reads one peer lane: more speakers need a mode.
  if (laneCount > LEARNED_SEGMENTATION_MAX_LANES && !options.multiPeer) throw new LearnedSegmentationLaneLimitError(laneCount);
  // A speaker without audio is never dropped silently: only the user's explicit "use captured audio" decision allows it.
  if (selected.length > 0 && (selected.length >= laneCount || options.allowMissingPeer)) return selected;
  throw new Error(`Drafting needs audio for all ${laneCount} speakers; found ${selected.length}. Play the task audio and try again.`);
}

/** Whether these prepared tracks time a lane `timedLanes` lacks: a timing made before that speaker's audio was captured. */
export function timesUntimedLane(tracks: readonly { lane: string }[], timedLanes: readonly string[]): boolean {
  const timed = new Set(timedLanes.map(normalizedLane));
  return tracks.some((track) => !timed.has(normalizedLane(track.lane)));
}


/** The upload's `multiPeer` field: sent only for three or more lanes, so one- and two-lane requests are unchanged. */
export function multiPeerField(laneCount: number, multiPeer: MultiPeerMode | undefined): { multiPeer?: MultiPeerMode } {
  return laneCount > LEARNED_SEGMENTATION_MAX_LANES && multiPeer ? { multiPeer } : {};
}

function isTimingToken(value: unknown): value is L0TimingToken {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (!('id' in value) || !('text' in value) || !('startSeconds' in value) || !('endSeconds' in value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    Boolean(value.id) &&
    typeof value.text === 'string' &&
    Boolean(value.text) &&
    typeof value.startSeconds === 'number' &&
    Number.isFinite(value.startSeconds) &&
    value.startSeconds >= 0 &&
    typeof value.endSeconds === 'number' &&
    Number.isFinite(value.endSeconds) &&
    value.endSeconds > value.startSeconds
  );
}

export function parseL0TimingResponse(payload: unknown, expectedTaskId?: string): L0TimingResponse {
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    !('taskId' in payload) ||
    !('tracks' in payload) ||
    !('summary' in payload) ||
    !('models' in payload) ||
    typeof payload.taskId !== 'string' ||
    !payload.taskId ||
    (expectedTaskId !== undefined && payload.taskId !== expectedTaskId) ||
    !Array.isArray(payload.tracks) ||
    (payload.tracks.length < 1 || payload.tracks.length > MAX_SPEAKER_LANES) ||
    !payload.tracks.every(
      (track) =>
        track !== null &&
        typeof track === 'object' &&
        !Array.isArray(track) &&
        'lane' in track &&
        typeof track.lane === 'string' &&
        Boolean(track.lane) &&
        'pcmSha256' in track && typeof track.pcmSha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(track.pcmSha256) &&
        'sampleRate' in track && typeof track.sampleRate === 'number' &&
        Number.isSafeInteger(track.sampleRate) && track.sampleRate > 0 &&
        'tokens' in track &&
        Array.isArray(track.tokens) &&
        track.tokens.every(isTimingToken) &&
        'segments' in track &&
        Array.isArray(track.segments) &&
        track.segments.every((segment: unknown) =>
          segment !== null && typeof segment === 'object' &&
          'id' in segment && typeof segment.id === 'string' && Boolean(segment.id) &&
          'startSeconds' in segment && typeof segment.startSeconds === 'number' &&
          Number.isFinite(segment.startSeconds) && segment.startSeconds >= 0 &&
          'endSeconds' in segment && typeof segment.endSeconds === 'number' &&
          Number.isFinite(segment.endSeconds) && segment.endSeconds > segment.startSeconds &&
          'startSample' in segment && typeof segment.startSample === 'number' &&
          Number.isSafeInteger(segment.startSample) && segment.startSample >= 0 &&
          'endSample' in segment && typeof segment.endSample === 'number' &&
          Number.isSafeInteger(segment.endSample) && segment.endSample > segment.startSample &&
          'sampleRate' in segment && segment.sampleRate === track.sampleRate
        )
    ) ||
    !payload.summary ||
    typeof payload.summary !== 'object' ||
    Array.isArray(payload.summary) ||
    !payload.models ||
    typeof payload.models !== 'object' ||
    Array.isArray(payload.models)
  ) {
    throw new Error('L0 transcription endpoint returned an invalid timing response.');
  }
  return {
    taskId: payload.taskId,
    tracks: payload.tracks,
    summary: payload.summary,
    models: payload.models
  } as L0TimingResponse;
}

async function parseResponsePayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function responseError(status: number, payload: unknown): string {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if ('error' in payload && typeof payload.error === 'string') {
      return payload.error;
    }
    if ('detail' in payload && typeof payload.detail === 'string') {
      return payload.detail;
    }
  }
  return `HTTP ${status}`;
}

export function getL0TimingEndpoint(settings: ExtensionSettings): string {
  return `${getRemoteInferenceBaseUrl(settings)}${L0_TIMING_PATH}`;
}

export function getL0QueueEndpoint(settings: ExtensionSettings, requestId: string): string {
  return `${getRemoteInferenceBaseUrl(settings)}${L0_QUEUE_PATH}/${encodeURIComponent(requestId)}`;
}

function createRequestId(): string {
  if (typeof crypto?.randomUUID !== 'function') {
    throw new Error('L0 transcription requires crypto.randomUUID support.');
  }
  return crypto.randomUUID();
}

function emitQueueStatus(callbacks: L0TimingRequestCallbacks, status: L0TimingQueueStatus): void {
  try {
    callbacks.onQueueStatus?.(status);
  } catch {
    // Queue presentation is observational and must never affect transcription.
  }
}

function parseQueueStatus(payload: unknown, requestId: string): L0TimingQueueStatus | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('requestId' in payload) || !('status' in payload)) {
    return null;
  }
  if (payload.requestId !== requestId || typeof payload.status !== 'string') {
    return null;
  }
  if (payload.status === 'queued') {
    if (
      !('position' in payload) ||
      !('queuedCount' in payload) ||
      typeof payload.position !== 'number' ||
      !Number.isInteger(payload.position) ||
      payload.position < 1 ||
      typeof payload.queuedCount !== 'number' ||
      !Number.isInteger(payload.queuedCount) ||
      payload.queuedCount < 0
    ) {
      return null;
    }
    return { requestId, status: 'queued', position: payload.position, queuedCount: payload.queuedCount };
  }
  if (payload.status === 'running' || payload.status === 'completed') {
    if (
      !('position' in payload) ||
      payload.position !== 0 ||
      !('queuedCount' in payload) ||
      typeof payload.queuedCount !== 'number' ||
      !Number.isInteger(payload.queuedCount) ||
      payload.queuedCount < 0
    ) {
      return null;
    }
    return { requestId, status: payload.status, position: 0, queuedCount: payload.queuedCount };
  }
  return null;
}

function waitForNextPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timeoutId = setTimeout(resolve, delayMs);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeoutId);
        resolve();
      },
      { once: true }
    );
  });
}

async function pollQueueStatus(
  settings: ExtensionSettings,
  capability: RemoteInferenceCapability,
  requestId: string,
  callbacks: L0TimingRequestCallbacks,
  taskId: string,
  signal: AbortSignal
): Promise<void> {
  const endpoint = `${capability.baseUrl}${L0_QUEUE_PATH}/${encodeURIComponent(requestId)}`;
  while (!signal.aborted) {
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: { ...remoteInferenceHeaders(settings, capability), ...await timingAuthorization(taskId), Accept: 'application/json' },
        signal
      });
      if (signal.aborted) {
        return;
      }
      if (response.status === 404) {
        emitQueueStatus(callbacks, { requestId, status: 'preparing' });
      } else if (response.ok) {
        const payload = await parseResponsePayload(response);
        if (payload && typeof payload === 'object' && 'progress' in payload && payload.progress) {
          try { callbacks.onInferenceProgress?.(payload.progress as LocalInferenceProgress); } catch { /* Observational only. */ }
        }
        const status = parseQueueStatus(payload, requestId);
        if (status) emitQueueStatus(callbacks, status);
      }
    } catch {
      // Polling is best-effort; POST success/failure remains authoritative.
    }
    if (callbacks.waitForPoll) {
      await callbacks.waitForPoll(signal);
    } else {
      await waitForNextPoll(callbacks.pollIntervalMs ?? DEFAULT_QUEUE_POLL_INTERVAL_MS, signal);
    }
  }
}

export async function generateL0Timing(
  settings: ExtensionSettings,
  job: TranscriptJob,
  audioTracks: CapturedAudioTrack[],
  callbacks: L0TimingRequestCallbacks = {}
): Promise<L0TimingResponse> {
  const capability = await assertRemoteInferenceCompatible(settings);
  const multiPeer = multiPeerMode(settings);
  const tracks = prepareL0TimingTracks(job, audioTracks, { allowMissingPeer: true, multiPeer })
    .map(track => ({ ...track, audio: { ...track.audio, blob: track.audio.originalBlob ?? track.audio.blob } }));
  await Promise.all(tracks.map(assertL0WavAudio));
  const taskId = buildCanonicalTaskIdentity(job);
  const accessToken = await ensureTimingAccessToken(taskId);


  const body = new FormData();
  body.set('payload', JSON.stringify({
    taskId,
    tracks: tracks.map(({ lane, fieldName }) => ({ lane, fieldName })),
    ...multiPeerField(tracks.length, multiPeer)
  }));
  for (const track of tracks) {
    body.append(track.fieldName, track.audio.blob, `${track.fieldName.replace(':', '-')}.wav`);
  }

  const requestId = createRequestId();
  const queuePolling = new AbortController();
  const endpoint = `${capability.baseUrl}${L0_TIMING_PATH}`;
  const responsePromise = fetch(endpoint, {
    method: 'POST',
    headers: {
      ...remoteInferenceHeaders(settings, capability),
      Accept: 'application/json',
      'X-Babel-Local-Engine': '1',
      'X-Babel-Request-Id': requestId,
      Authorization: `Bearer ${accessToken}`
    },
    body
  });
  const pollingPromise = pollQueueStatus(settings, capability, requestId, callbacks, taskId, queuePolling.signal);

  let response: Response;
  try {
    response = await responsePromise;
  } finally {
    queuePolling.abort();
    await pollingPromise;
  }
  const responsePayload = await parseResponsePayload(response);
  if (!response.ok) {
    throw new Error(`Drafting failed. Try again. (${responseError(response.status, responsePayload)})`);
  }
  if (!responsePayload || typeof responsePayload !== 'object' || !('accessToken' in responsePayload) ||
      responsePayload.accessToken !== accessToken) {
    throw new Error('L0 transcription did not return the expected timing access token.');
  }
  const parsed = parseL0TimingResponse(responsePayload, taskId);
  assertRemoteModelResult(parsed.models, capability, false);
  return parsed;
}
