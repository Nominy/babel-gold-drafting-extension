import {
  ErrorTaskError, type ErrorTaskAlignResult, type ErrorTaskProgress, type ErrorTaskRequest, type ErrorTaskWord
} from '../core/error-task-protocol';
import {
  INFERENCE_RELEASE, assertRemoteInferenceCompatible, assertRemoteModelResult, getRemoteInferenceBaseUrl,
  remoteInferenceHeaders
} from '../core/inference-release';
import { parseL0TimingResponse } from '../core/l0-timing-client';
import type { LocalTranscriptResult } from '@nominy/babel-inference-runtime/types';
import { PUBLIC_L0_BASE_URL } from '../core/settings';
import type { ExtensionSettings } from '../core/types';
import type { MaiPcmAudio } from './mai-audio';

export const ERROR_TASK_LOCAL_MODEL = INFERENCE_RELEASE.id;
export type ErrorTaskLocalTranscriber = (audio: Blob, signal: AbortSignal) => Promise<LocalTranscriptResult>;

/** Keep provider and address fixed for the whole clip, even if Options changes mid-request. */
export function snapshotErrorTaskAsrSettings(settings: ExtensionSettings): ExtensionSettings {
  const snapshot = { ...settings };
  if (snapshot.executionLocation === 'remote') {
    try {
      snapshot.l0CustomBaseUrl = getRemoteInferenceBaseUrl({ ...snapshot,
        l0CustomBaseUrl: snapshot.l0CustomBaseUrl.trim() || PUBLIC_L0_BASE_URL });
    } catch {
      throw new ErrorTaskError('remote-unavailable', 'The remote server address is invalid. Fix it in settings. No audio was uploaded.');
    }
  }
  return Object.freeze(snapshot);
}

/**
 * Word times only localize the diff, so repair imprecise provider timings instead of rejecting the clip:
 * clamp into the clip, keep starts non-decreasing and intervals non-empty. Only a result with no usable
 * timed words fails. Output always satisfies the strict downstream alignment contract.
 */
function clipWords(words: unknown, durationSeconds: number): ErrorTaskWord[] {
  const minimum = Math.min(0.001, durationSeconds / 2), latestStart = durationSeconds - minimum;
  const result: ErrorTaskWord[] = [];
  let previousStart = 0;
  for (const word of Array.isArray(words) ? words.slice(0, 1000) : []) {
    if (!word || typeof word.text !== 'string' || !word.text.trim() ||
      !Number.isFinite(word.startSeconds) || !Number.isFinite(word.endSeconds)) continue;
    const startSeconds = Math.min(latestStart, Math.max(previousStart, word.startSeconds));
    const endSeconds = Math.min(durationSeconds, Math.max(startSeconds + minimum, word.endSeconds));
    result.push({ text: word.text, startSeconds, endSeconds });
    previousStart = startSeconds;
  }
  if (!result.length) {
    throw new ErrorTaskError('word-timestamps-unavailable', 'ASR returned no timed words for this clip.');
  }
  return result;
}

/** The local (This PC) branch: Russian clips only, never a remote fallback. `secrets` are redacted from runtime errors. */
export async function transcribeErrorTaskClipLocally(options: {
  language: string | undefined;
  audio: MaiPcmAudio;
  signal: AbortSignal;
  transcribeLocal: ErrorTaskLocalTranscriber;
  publish: (phase: Extract<ErrorTaskProgress['phase'], 'waiting-local' | 'adapting'>) => void;
  secrets: readonly string[];
}): Promise<ErrorTaskAlignResult> {
  const { audio, signal, publish } = options;
  signal.throwIfAborted();
  if (options.language?.split('-')[0] !== 'ru') {
    throw new ErrorTaskError('unsupported-language', 'Local ASR alignment supports Russian only; no remote transcription fallback is used.');
  }
  publish('waiting-local');
  signal.throwIfAborted();
  let result: LocalTranscriptResult;
  try { result = await options.transcribeLocal(new Blob([audio.bytes], { type: 'audio/wav' }), signal); }
  catch (error) {
    signal.throwIfAborted();
    let detail = error instanceof Error ? error.message : String(error);
    for (const secret of options.secrets) {
      if (secret.trim()) detail = detail.replaceAll(secret.trim(), '[redacted]');
    }
    detail = detail.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 1000);
    throw new ErrorTaskError('local-model-unavailable',
      `Local ASR failed: ${detail}. Check the installed local model in Gold settings; no remote transcription fallback was used.`);
  }
  signal.throwIfAborted();
  publish('adapting');
  if (!Number.isFinite(result.durationSeconds) || Math.abs(result.durationSeconds - audio.durationSeconds) > 1 / audio.sampleRate + 1e-7) {
    throw new ErrorTaskError('invalid-provider-response', 'Local ASR returned a duration that does not match the captured clip.');
  }
  return { words: clipWords(result.tokens, audio.durationSeconds), receipt: { provider: 'local', model: ERROR_TASK_LOCAL_MODEL } };
}

export async function transcribeErrorTaskClip(options: {
  request: ErrorTaskRequest;
  audio: MaiPcmAudio;
  key: string;
  settings: ExtensionSettings;
  signal: AbortSignal;
  fetch: typeof fetch;
  transcribeLocal: ErrorTaskLocalTranscriber;
  publish: (phase: ErrorTaskProgress['phase']) => void;
}): Promise<ErrorTaskAlignResult> {
  const { request, audio, key, settings, signal, publish } = options;
  signal.throwIfAborted();
  if (settings.executionLocation === 'local') {
    return transcribeErrorTaskClipLocally({ language: request.comparison?.language, audio, signal,
      transcribeLocal: options.transcribeLocal, publish, secrets: [settings.openRouterApiKey, settings.remoteInferenceApiKey] });
  }

  publish('checking-remote');
  signal.throwIfAborted();
  let capability;
  try { capability = await assertRemoteInferenceCompatible(settings, { signal, fetch: options.fetch }); }
  catch {
    signal.throwIfAborted();
    throw new ErrorTaskError('remote-unavailable', 'Remote ASR capability negotiation failed. No audio was uploaded and no provider fallback was used.');
  }
  signal.throwIfAborted();
  // A clip is never the full-stream timing task. Bind its namespace to every input
  // in the broker key, and give each dispatch a fresh owner instead of messaging
  // this background worker for its own timing credential.
  const requestId = crypto.randomUUID();
  const taskId = `error-task-clip:${key}:${requestId}`;
  const accessToken = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
  const body = new FormData();
  body.set('payload', JSON.stringify({ taskId, tracks: [{ lane: request.identity.trackId, fieldName: 'audio:1' }] }));
  body.set('audio:1', new Blob([audio.bytes], { type: 'audio/wav' }), 'target-speaker-original.wav');
  publish('waiting-remote');
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await options.fetch(`${capability.baseUrl}/v1/e2e/transcribe`, {
      method: 'POST', headers: { ...remoteInferenceHeaders(settings, capability), Accept: 'application/json',
        'X-Babel-Local-Engine': '1', 'X-Babel-Request-Id': requestId, Authorization: `Bearer ${accessToken}` },
      body, signal, redirect: 'error'
    });
  } catch {
    signal.throwIfAborted();
    throw new ErrorTaskError('remote-unavailable', 'Remote ASR connection failed. No automatic retry or provider fallback was made.');
  }
  signal.throwIfAborted();
  if (!response.ok) {
    throw new ErrorTaskError('provider-rejected', `Remote ASR rejected the clip (HTTP ${response.status}). No automatic retry or provider fallback was made.`);
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch {
    signal.throwIfAborted();
    throw new ErrorTaskError('invalid-provider-response', 'Remote ASR returned an invalid JSON response.');
  }
  signal.throwIfAborted();
  publish('adapting');
  if (!payload || typeof payload !== 'object' || !('accessToken' in payload) || payload.accessToken !== accessToken) {
    throw new ErrorTaskError('invalid-provider-response', 'Remote ASR did not return the expected clip owner.');
  }
  let parsed;
  try {
    parsed = parseL0TimingResponse(payload, taskId);
    assertRemoteModelResult(parsed.models, capability, false);
  } catch {
    throw new ErrorTaskError('invalid-provider-response', 'Remote ASR returned an incompatible model or invalid clip identity/timings.');
  }
  if (parsed.tracks.length !== 1 || parsed.tracks[0].lane !== request.identity.trackId) {
    throw new ErrorTaskError('invalid-provider-response', 'Remote ASR returned a different target-speaker lane.');
  }
  // The coordinator owns its model release; never label it with the local bundle.
  // Do not forward the timing owner token or arbitrary server metadata to content.
  const words = clipWords(parsed.tracks[0].tokens, audio.durationSeconds);
  if (words.some(word => word.text.includes(accessToken) ||
      (settings.remoteInferenceApiKey && word.text.includes(settings.remoteInferenceApiKey)))) {
    throw new ErrorTaskError('invalid-provider-response', 'Remote ASR returned unsafe transcription metadata.');
  }
  return { words, receipt: { provider: 'remote', model: capability.release, id: requestId } };
}
