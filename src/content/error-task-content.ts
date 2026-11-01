import {
  alignErrorDiffContext, segmentErrorDiffContext, cropErrorDiffContext, cropAlignedErrorDiffContext, ErrorDiffAlignmentMiss, ErrorDiffClipMiss, nextErrorDiffClip, sameErrorTaskIdentity,
  ERROR_TASK_CHANGE_EVENT, ERROR_TASK_CANCEL_EVENT, ERROR_TASK_STATE_EVENT, ERROR_TASK_STATE_ATTRIBUTE,
  ERROR_TASK_NATIVE_REQUEST, ERROR_TASK_NATIVE_RESPONSE,
  type ErrorDiffAlignment, type ErrorDiffAudioInterval, type ErrorDiffNormalizedFields
} from '@nominy/babel-babel-runtime';
import { requestErrorTask } from '../core/error-task-client';
import { ErrorTaskError, isErrorTaskRequest, type ErrorTaskAudio, type ErrorTaskComparison, type ErrorTaskReceipt, type ErrorTaskProgress } from '../core/error-task-protocol';
import { isRecord } from '../core/guards';
import type { ErrorTaskSnapshot } from './error-task-native';
import { fetchErrorTaskStyleGuide } from './error-task-style-guide';

/** Native draft-capture codes meaning the saved alignment no longer owns the current native source. */
const STALE_ALIGNMENT_CODES = ['stale-source', 'alignment-required'];

interface NativeCapture { captureId: string; snapshot: ErrorTaskSnapshot; audio: ErrorTaskAudio }
interface PendingCapture { pending: true; snapshot: ErrorTaskSnapshot }
interface TaskScope {
  signature: string; snapshot: ErrorTaskSnapshot; controller: AbortController;
  alignment?: ErrorDiffAlignment; alignmentReceipt?: ErrorTaskReceipt;
  alignFlight?: Promise<ErrorDiffAlignment | null>; draftFlight?: Promise<void>; failed: boolean;
}
let active: TaskScope | null = null, installed = false, revision = 0;

function requestNativeErrorTask(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const requestId = crypto.randomUUID();
  let settled = false;
  const finish = (error?: Error, result?: unknown) => {
    if (settled) return;
    settled = true; window.clearTimeout(timer);
    document.removeEventListener(ERROR_TASK_NATIVE_RESPONSE, receive);
    signal?.removeEventListener('abort', abort);
    if (error) reject(error); else resolve(result);
  };
  const abort = () => finish(new DOMException('Error-task operation cancelled.', 'AbortError'));
  const receive = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
    let value: unknown;
    try { value = JSON.parse(event.detail); } catch { return; }
    if (!isRecord(value) || value.version !== 1 || value.requestId !== requestId) return;
    if (value.ok === true) finish(undefined, value.result);
    else if (isRecord(value.error) && typeof value.error.message === 'string') {
      finish(typeof value.error.code === 'string' ? new ErrorTaskError(value.error.code, value.error.message) : new Error(value.error.message));
    } else finish(new Error('The native error-task bridge returned an invalid response.'));
  };
  const timer = window.setTimeout(() => finish(new Error('The native error-task bridge is unavailable. Reload Gold Drafting and Babel.')), 3000);
  document.addEventListener(ERROR_TASK_NATIVE_RESPONSE, receive);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  else document.dispatchEvent(new CustomEvent(ERROR_TASK_NATIVE_REQUEST, { detail: JSON.stringify({ ...payload, version: 1, requestId }) }));
  return promise;
}

function parseSnapshot(value: unknown): ErrorTaskSnapshot | null {
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.identity) || !sameErrorTaskIdentity(value.identity, value.identity) ||
      !isRecord(value.diff) || !isRecord(value.segment) || typeof value.readOnly !== 'boolean' ||
      typeof value.projectId !== 'string' || !value.projectId) throw new Error('Invalid native error-task snapshot.');
  const d = value.diff, segment = value.segment;
  if (typeof d.id !== 'string' || typeof d.language !== 'string' || d.source !== 'real' || typeof d.diffType !== 'string' ||
      typeof d.humanNormalizedText !== 'string' || typeof d.machineNormalizedText !== 'string' ||
      typeof d.humanNormalizedSpanStart !== 'number' || typeof d.humanNormalizedSpanEnd !== 'number' ||
      typeof d.machineNormalizedSpanStart !== 'number' || typeof d.machineNormalizedSpanEnd !== 'number' ||
      typeof segment.startSeconds !== 'number' || typeof segment.endSeconds !== 'number' ||
      !Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds) || segment.endSeconds <= segment.startSeconds) throw new Error('Invalid native diff text or audio interval.');
  const fields: ErrorDiffNormalizedFields = { humanNormalizedText: d.humanNormalizedText, humanNormalizedSpanStart: d.humanNormalizedSpanStart,
    humanNormalizedSpanEnd: d.humanNormalizedSpanEnd, machineNormalizedText: d.machineNormalizedText,
    machineNormalizedSpanStart: d.machineNormalizedSpanStart, machineNormalizedSpanEnd: d.machineNormalizedSpanEnd };
  cropErrorDiffContext(fields); // Validate the original UTF-16 spans before any provider request.
  const identity = value.identity;
  return { identity: { reviewActionId: String(identity.reviewActionId), diffId: String(identity.diffId),
    annotationId: String(identity.annotationId), trackId: String(identity.trackId) },
    projectId: value.projectId,
    diff: { ...fields, id: d.id, language: d.language, source: d.source, diffType: d.diffType },
    segment: { startSeconds: segment.startSeconds, endSeconds: segment.endSeconds }, readOnly: value.readOnly };
}

function parseCapture(value: unknown): NativeCapture | PendingCapture {
  if (!isRecord(value)) throw new Error('Invalid native audio capture.');
  const snapshot = parseSnapshot(value.snapshot);
  if (!snapshot) throw new Error('The native error task disappeared.');
  if (value.pending === true) return { pending: true, snapshot };
  if (typeof value.captureId !== 'string' || !isRecord(value.audio)) throw new Error('Invalid native audio capture receipt.');
  const request = { operation: 'align', identity: snapshot.identity, audio: value.audio };
  if (!isErrorTaskRequest(request)) throw new Error('Native audio capture exceeded the bounded clip contract.');
  return { captureId: value.captureId, snapshot, audio: request.audio };
}

function scopeFor(snapshot: ErrorTaskSnapshot, explicit = false): TaskScope {
  const signature = JSON.stringify(snapshot);
  if (active?.signature === signature && (!active.controller.signal.aborted || !explicit)) return active;
  active?.controller.abort();
  active = { signature, snapshot, controller: new AbortController(), failed: false };
  return active;
}
function publish(scope: TaskScope, phase: string, message: string, receipt?: ErrorTaskReceipt): void {
  if (active !== scope || scope.controller.signal.aborted) return;
  if (scope.alignment?.boundaryNote === 'overlapping-asr-words' && phase !== 'aligned') {
    message += ' Overlapping ASR timings require a wider neighboring-word interval; review the audio context.';
  } else if (scope.alignment?.boundaryNote === 'segment-only' && phase !== 'aligned') {
    message += ' This is the whole native segment, not a localized diff; review the audio context.';
  }
  document.documentElement.setAttribute(ERROR_TASK_STATE_ATTRIBUTE, JSON.stringify({ version: 1,
    identity: scope.snapshot.identity, phase, message, alignment: scope.alignment, receipt: receipt ?? scope.alignmentReceipt }));
  document.dispatchEvent(new CustomEvent(ERROR_TASK_STATE_EVENT));
}
function requireScope(scope: TaskScope): void {
  scope.controller.signal.throwIfAborted();
  if (active !== scope) throw new DOMException('The error task changed.', 'AbortError');
}
function progressMessage(label: string, progress: ErrorTaskProgress): string {
  return `${label}: ${progress.phase.replaceAll('-', ' ')} (${Math.floor(progress.elapsedMs / 1000)}s).`;
}

/** Privacy boundary: neither raw/full transcripts nor optional notes cross it. */
function comparisonFor(diff: ErrorTaskSnapshot['diff'], alignment?: ErrorDiffAlignment): ErrorTaskComparison {
  const cropped = alignment ? cropAlignedErrorDiffContext(diff, alignment) : cropErrorDiffContext(diff, 10);
  return { language: cropped.language, humanText: cropped.humanNormalizedText,
    humanSpanStart: cropped.humanNormalizedSpanStart, humanSpanEnd: cropped.humanNormalizedSpanEnd,
    machineText: cropped.machineNormalizedText, machineSpanStart: cropped.machineNormalizedSpanStart,
    machineSpanEnd: cropped.machineNormalizedSpanEnd, ...(alignment ? { asrText: alignment.asrText } : {}) };
}

function ensureAlignment(scope: TaskScope, explicit = false): Promise<ErrorDiffAlignment | null> {
  if (scope.controller.signal.aborted) return Promise.resolve(null);
  if (scope.alignment) return Promise.resolve(scope.alignment);
  if (scope.alignFlight) return scope.alignFlight;
  if (scope.failed && !explicit) return Promise.resolve(null);
  scope.failed = false;
  const flight = (async () => {
    const { identity, diff, segment } = scope.snapshot, signal = scope.controller.signal;
    const comparison = comparisonFor(diff);
    /** Captures native audio for alignment; null while the target speaker's audio is still loading. */
    const capture = async (changed: string, audioRange?: ErrorDiffAudioInterval): Promise<NativeCapture | null> => {
      const captured = parseCapture(await requestNativeErrorTask({ operation: 'capture', purpose: 'align',
        identity, ...(audioRange ? { audioRange } : {}) }, signal));
      requireScope(scope);
      if (JSON.stringify(captured.snapshot) !== scope.signature) throw new Error(changed);
      if (!('pending' in captured)) return captured;
      publish(scope, 'waiting-audio', 'Waiting for the target speaker’s native audio.');
      return null;
    };
    const transcribe = async (captured: NativeCapture, label: string) => {
      const result = await requestErrorTask({ operation: 'align', identity, audio: captured.audio, comparison }, {
        signal, onProgress: progress => publish(scope, 'aligning', progressMessage(label, progress))
      });
      requireScope(scope);
      return result;
    };
    const accept = async (captured: NativeCapture, alignment: ErrorDiffAlignment, receipt: ErrorTaskReceipt, rejection: string) => {
      const ack = await requestNativeErrorTask({ operation: 'alignment', identity, captureId: captured.captureId, alignment }, signal);
      if (!isRecord(ack) || ack.aligned !== true) throw new Error(rejection);
      requireScope(scope);
      scope.alignment = alignment; scope.alignmentReceipt = receipt;
      publish(scope, 'aligned', alignment.boundaryNote === 'segment-only'
        ? 'Using the whole native segment, not a localized diff. Review the audio context and all Clef Omni choices before Submit.'
        : alignment.boundaryNote === 'overlapping-asr-words'
          ? 'Overlapping ASR timings require a wider neighboring-word interval. Review the bounded audio context and all Clef Omni choices before Submit.'
          : 'Audio context was bounded from ASR evidence. Review the context and all Clef Omni choices before Submit.');
      return alignment;
    };
    let audioRange: ErrorDiffAudioInterval | undefined;
    for (let window = 1; window <= 3; window++) {
      const captured = await capture('The diff changed before audio capture.', audioRange);
      if (!captured) return null;
      const label = `Local ASR alignment window ${window}/3`;
      publish(scope, 'aligning', `${label}: locating the smallest shared context…`);
      const result = await transcribe(captured, label);
      let alignment: ErrorDiffAlignment;
      try { alignment = alignErrorDiffContext(diff, result.words, captured.audio); }
      catch (error) {
        if (error instanceof ErrorDiffAlignmentMiss && segment.endSeconds - segment.startSeconds <= 10) {
          const segmentContext = 'The current native audio did not accept the segment context.';
          if (Math.abs(captured.audio.startSeconds - segment.startSeconds) <= 0.000125 &&
              Math.abs(captured.audio.endSeconds - segment.endSeconds) <= 0.000125) {
            return accept(captured, segmentErrorDiffContext(diff, result.words, captured.audio, segment), result.receipt, segmentContext);
          }
          const full = await capture('The diff changed before full-segment capture.', segment);
          if (!full) return null;
          const fullResult = await transcribe(full, 'Local ASR full segment');
          let fullAlignment: ErrorDiffAlignment;
          try { fullAlignment = alignErrorDiffContext(diff, fullResult.words, full.audio); }
          catch (fullError) {
            if (!(fullError instanceof ErrorDiffAlignmentMiss)) throw fullError;
            fullAlignment = segmentErrorDiffContext(diff, fullResult.words, full.audio, segment);
          }
          return accept(full, fullAlignment, fullResult.receipt, segmentContext);
        }
        if (!(error instanceof ErrorDiffClipMiss)) throw error;
        if (window === 3) throw new Error('The required diff context was not found in three bounded ASR windows. No estimated timing was applied.');
        audioRange = nextErrorDiffClip(error, captured.audio, segment);
        publish(scope, 'aligning', `Locating ${error.direction === 'after' ? 'later' : 'earlier'} context from confirmed ASR words…`, result.receipt);
        continue;
      }
      return accept(captured, alignment, result.receipt, 'The current native audio did not accept the alignment.');
    }
    throw new Error('The bounded alignment search did not produce a window.');
  })().catch(error => {
    if (!scope.controller.signal.aborted) {
      scope.failed = true;
      publish(scope, 'error', error instanceof Error ? error.message : 'Audio alignment failed. No estimated time was applied.');
    }
    throw error;
  }).finally(() => { if (scope.alignFlight === flight) scope.alignFlight = undefined; });
  scope.alignFlight = flight;
  return flight;
}

export async function runErrorTaskInitialFill(signal?: AbortSignal): Promise<boolean> {
  const snapshot = parseSnapshot(await requestNativeErrorTask({ operation: 'snapshot' }, signal));
  if (!snapshot) return false;
  if (snapshot.readOnly) throw new Error('This error-labeling questionnaire is read-only.');
  const scope = scopeFor(snapshot, true);
  if (scope.draftFlight) { await scope.draftFlight; return true; }
  const taskSignal = signal ? AbortSignal.any([signal, scope.controller.signal]) : scope.controller.signal;
  const flight = (async () => {
    let alignment = await ensureAlignment(scope, true);
    taskSignal.throwIfAborted(); requireScope(scope);
    if (!alignment) throw new Error('The native audio is still loading. Initial fill will be available when alignment completes.');
    publish(scope, 'drafting', 'Initial fill: loading the current project’s style guide…');
    const styleGuide = await fetchErrorTaskStyleGuide(snapshot.projectId, { signal: taskSignal });
    taskSignal.throwIfAborted(); requireScope(scope);
    const captureDraft = () => requestNativeErrorTask({ operation: 'capture', purpose: 'draft', identity: snapshot.identity }, taskSignal);
    let captured: unknown;
    try { captured = await captureDraft(); }
    catch (error) {
      if (!(error instanceof ErrorTaskError) || !STALE_ALIGNMENT_CODES.includes(error.code)) throw error;
      // Babel replaced the aligned source (e.g. re-decoded audio) under an unchanged snapshot: realign once.
      requireScope(scope);
      scope.alignment = undefined; scope.alignmentReceipt = undefined;
      alignment = await ensureAlignment(scope, true);
      taskSignal.throwIfAborted(); requireScope(scope);
      if (!alignment) throw new Error('The native audio is still loading. Initial fill will be available when alignment completes.');
      captured = await captureDraft();
    }
    const capture = parseCapture(captured);
    if ('pending' in capture) throw new Error('The aligned native audio source is no longer ready.');
    if (JSON.stringify(capture.snapshot) !== scope.signature) throw new Error('The project or diff changed while its style guide was loading.');
    if (Math.abs(capture.audio.startSeconds - alignment.contextStartSeconds) > 0.001 ||
        Math.abs(capture.audio.endSeconds - alignment.contextEndSeconds) > 0.001) {
      throw new Error('The captured audio no longer matches the aligned text window.');
    }
    publish(scope, 'drafting', 'Initial fill: requesting choices from Clef Omni…');
    const result = await requestErrorTask({ operation: 'draft', identity: snapshot.identity, audio: capture.audio,
      comparison: { ...comparisonFor(capture.snapshot.diff, alignment), styleGuide } }, {
      signal: taskSignal, onProgress: progress => publish(scope, 'drafting', progressMessage('Clef Omni', progress))
    });
    taskSignal.throwIfAborted(); requireScope(scope);
    const applied = await requestNativeErrorTask({ operation: 'apply', identity: snapshot.identity, captureId: capture.captureId, draft: result.draft }, taskSignal);
    if (!isRecord(applied) || typeof applied.applied !== 'boolean') throw new Error('Native Initial fill did not confirm its result.');
    publish(scope, 'filled', applied.applied ? 'Choices filled. Review them, then Submit. Notes were not touched.' : 'Your existing choices were preserved; nothing needed filling.', result.receipt);
  })().catch(error => {
    if (!scope.controller.signal.aborted) publish(scope, taskSignal.aborted ? 'cancelled' : 'error', error instanceof Error ? error.message : 'Initial fill failed.');
    throw error;
  }).finally(() => { if (scope.draftFlight === flight) scope.draftFlight = undefined; });
  scope.draftFlight = flight;
  await flight;
  return true;
}

export function registerErrorTaskContent(): void {
  if (installed) return;
  installed = true;
  const synchronize = () => {
    const ticket = ++revision;
    void requestNativeErrorTask({ operation: 'snapshot' }).then(parseSnapshot).then(snapshot => {
      if (ticket !== revision) return;
      if (!snapshot) {
        active?.controller.abort(); active = null;
        document.documentElement.removeAttribute(ERROR_TASK_STATE_ATTRIBUTE);
        document.dispatchEvent(new CustomEvent(ERROR_TASK_STATE_EVENT));
        return;
      }
      const scope = scopeFor(snapshot);
      void ensureAlignment(scope).catch(() => { /* The scope publishes the explicit failure; never retry on commits. */ });
    }).catch(() => { /* MAIN might not have a task yet; the native task-change event is the next opportunity. */ });
  };
  const cancel = () => {
    if (!active || active.controller.signal.aborted) return;
    publish(active, 'cancelled', 'Cancelled. A dispatched provider request may finish into the cache; no choices will be applied.');
    active.controller.abort();
  };
  document.addEventListener(ERROR_TASK_CANCEL_EVENT, cancel);
  document.addEventListener(ERROR_TASK_CHANGE_EVENT, synchronize);
  window.addEventListener('pagehide', () => {
    active?.controller.abort();
    document.removeEventListener(ERROR_TASK_CHANGE_EVENT, synchronize);
    document.removeEventListener(ERROR_TASK_CANCEL_EVENT, cancel);
  }, { once: true });
  synchronize();
}
