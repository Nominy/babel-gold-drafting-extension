import { RemoteInferenceError, assertRemoteInferenceCompatible, assertRemoteModelResult, getRemoteInferenceBaseUrl, remoteInferenceHeaders } from './inference-release';
import { multiPeerField, prepareL0TimingTracks, timingAuthorization } from './l0-timing-client';
import { multiPeerMode } from './settings';
import { buildCanonicalTaskIdentity } from './transcript';
import type { CapturedAudioTrack, ExtensionSettings, TranscriptJob } from './types';
import type { L0DraftResponse, L0DraftRow } from '@nominy/babel-inference-core/contracts';

const L0_CUSTOM_PATH = '/v1/e2e/draft';
const WAV_HEADER_BYTES = 12;
const NO_LLM_DRAFTING = 'Remote drafting needs a volunteer or server with the LLM text model, and none is available right now. ' +
  'Timestamps still work. Draft on This PC, or try again later.';

/** The task's Original audio, captured exactly as for its timestamps; remote LLM drafting re-sends it once. */
export type OriginalAudioSource = () => Promise<CapturedAudioTrack[]>;

export type PreparedL0Track = {
  lane: string;
  /** `audio:1` … `audio:N`, numbered in lane order. */
  fieldName: `audio:${number}`;
  audio: CapturedAudioTrack;
};


function parseErrorMessage(status: number, payload: unknown): string {
  if (payload && typeof payload === 'object') {
    if ('error' in payload && typeof payload.error === 'string') {
      return payload.error;
    }
    if ('detail' in payload) {
      const detail = payload.detail;
      return typeof detail === 'string' ? detail : JSON.stringify(detail);
    }
  }
  if (typeof payload === 'string' && payload.trim()) {
    return `HTTP ${status}: ${payload.slice(0, 240)}`;
  }
  return `HTTP ${status}`;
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

function isCanonicalRow(value: unknown): value is L0DraftRow {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'id' in value &&
      typeof value.id === 'string' &&
      value.id &&
      'lane' in value &&
      typeof value.lane === 'string' &&
      value.lane &&
      'startSeconds' in value &&
      typeof value.startSeconds === 'number' &&
      Number.isFinite(value.startSeconds) &&
      'endSeconds' in value &&
      typeof value.endSeconds === 'number' &&
      Number.isFinite(value.endSeconds) &&
      value.endSeconds > value.startSeconds &&
      'text' in value &&
      typeof value.text === 'string' &&
      value.text.trim()
  );
}

function parseL0DraftResponse(payload: unknown): L0DraftResponse {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('rows' in payload) ||
    !Array.isArray(payload.rows) ||
    payload.rows.length === 0 ||
    !payload.rows.every(isCanonicalRow) ||
    !('summary' in payload) ||
    !payload.summary ||
    typeof payload.summary !== 'object' ||
    !('models' in payload) ||
    !payload.models ||
    typeof payload.models !== 'object'
  ) {
    throw new Error('L0 drafting endpoint returned an invalid DraftResponse.');
  }
  return payload as L0DraftResponse;
}


export async function assertL0WavAudio(track: PreparedL0Track): Promise<void> {
  if (!track.audio.blob.size) {
    throw new Error(`L0 audio track for "${track.lane}" is empty.`);
  }
  const header = new Uint8Array(await track.audio.blob.slice(0, WAV_HEADER_BYTES).arrayBuffer());
  const isWav =
    header.length === WAV_HEADER_BYTES &&
    String.fromCharCode(...header.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...header.slice(8, 12)) === 'WAVE';
  if (!isWav) {
    throw new Error(`L0 audio track for "${track.lane}" is not a WAV file.`);
  }
}

/** LLM rows from the Remote GPU server (remote drafting is never CTC text). The server answers 428 until it holds the
 * task's LLM row text; the draft is then repeated once with the timed Original audio. */
async function requestRemoteDraft(settings: ExtensionSettings, job: TranscriptJob, originalAudio: OriginalAudioSource,
  preserveRows?: TranscriptJob['rows']): Promise<L0DraftResponse> {
  const taskId = buildCanonicalTaskIdentity(job);
  const capability = await assertRemoteInferenceCompatible(settings);
  if (!capability.drafting) throw new RemoteInferenceError('no-llm-drafting', `${NO_LLM_DRAFTING} No audio was sent.`);
  const endpoint = `${capability.baseUrl}${L0_CUSTOM_PATH}`;
  const headers = { ...remoteInferenceHeaders(settings, capability), Accept: 'application/json', ...await timingAuthorization(taskId) };
  const body = { taskId, text: 'llm', ...(preserveRows ? { options: { preserveRows } } : {}) };
  const post = async (init: RequestInit): Promise<{ response: Response; payload: unknown }> => {
    let response: Response;
    try {
      response = await fetch(endpoint, { method: 'POST', ...init });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn’t reach the drafting server. Check your connection and the server address in Gold settings. (${message})`);
    }
    return { response, payload: await parseResponsePayload(response) };
  };
  let { response, payload } = await post({ headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (response.status === 428 && (payload as { code?: unknown } | null)?.code === 'original-audio-required') {
    const multiPeer = multiPeerMode(settings);
    const tracks = prepareL0TimingTracks(job, await originalAudio(), { allowMissingPeer: true, multiPeer })
      .map(track => ({ ...track, audio: { ...track.audio, blob: track.audio.originalBlob ?? track.audio.blob } }));
    await Promise.all(tracks.map(assertL0WavAudio));
    const form = new FormData();
    form.set('payload', JSON.stringify({ ...body, tracks: tracks.map(({ lane, fieldName }) => ({ lane, fieldName })),
      ...multiPeerField(tracks.length, multiPeer) }));
    for (const track of tracks) form.append(track.fieldName, track.audio.blob, `${track.fieldName.replace(':', '-')}.wav`);
    ({ response, payload } = await post({ headers, body: form }));
  }
  if (!response.ok) {
    if ((payload as { code?: unknown } | null)?.code === 'no-llm-drafting-capacity') {
      throw new RemoteInferenceError('no-llm-drafting', NO_LLM_DRAFTING);
    }
    throw new Error(`Drafting failed. Try again. (${parseErrorMessage(response.status, payload)})`);
  }
  const parsed = parseL0DraftResponse(payload);
  assertRemoteModelResult(parsed.models, capability, true);
  return parsed;
}

export async function generateL0SegmentDraft(
  settings: ExtensionSettings,
  job: TranscriptJob,
  row: TranscriptJob['rows'][number],
  originalAudio: OriginalAudioSource
): Promise<string> {
  const parsed = await requestRemoteDraft(settings, job, originalAudio, [{
    rowId: row.rowId, speakerKey: row.speakerKey, startSeconds: row.startSeconds, endSeconds: row.endSeconds, text: '', index: 0
  }]);
  const result = parsed.rows.find((candidate) => candidate.id === row.rowId);
  if (!result?.text.trim()) {
    throw new Error('L0 segment drafting response did not contain the target row.');
  }
  return result.text.trim();
}

export function getL0DraftEndpoint(settings: ExtensionSettings): string {
  return `${getRemoteInferenceBaseUrl(settings)}${L0_CUSTOM_PATH}`;
}

export function generateL0Draft(settings: ExtensionSettings, job: TranscriptJob, originalAudio: OriginalAudioSource): Promise<L0DraftResponse> {
  return requestRemoteDraft(settings, job, originalAudio);
}
