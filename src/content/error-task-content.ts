import {
  alignErrorDiffContext, segmentErrorDiffContext, cropErrorDiffContext, cropAlignedErrorDiffContext, ErrorDiffAlignmentMiss, ErrorDiffClipMiss, nextErrorDiffClip, sameErrorTaskIdentity,
  ERROR_TASK_CHANGE_EVENT, ERROR_TASK_CANCEL_EVENT, ERROR_TASK_STATE_EVENT, ERROR_TASK_STATE_ATTRIBUTE,
  ERROR_TASK_NATIVE_REQUEST, ERROR_TASK_NATIVE_RESPONSE,
  type ErrorDiffAlignment, type ErrorDiffAudioInterval, type ErrorDiffNormalizedFields
} from '@nominy/babel-babel-runtime';
import { requestErrorTask } from '../core/error-task-client';
import { isErrorTaskRequest, type ErrorTaskAudio, type ErrorTaskComparison, type ErrorTaskReceipt, type ErrorTaskProgress } from '../core/error-task-protocol';
import type { ErrorTaskSnapshot } from './error-task-native';
import { fetchErrorTaskStyleGuide } from './error-task-style-guide';

interface NativeCapture { captureId: string; snapshot: ErrorTaskSnapshot; audio: ErrorTaskAudio }
interface PendingCapture { pending: true; snapshot: ErrorTaskSnapshot }
interface TaskScope {
  signature: string; snapshot: ErrorTaskSnapshot; controller: AbortController;
  alignment?: ErrorDiffAlignment; alignmentReceipt?: ErrorTaskReceipt;
  alignFlight?: Promise<ErrorDiffAlignment | null>; draftFlight?: Promise<void>; failed: boolean;
}
let active: TaskScope | null = null, installed = false, revision = 0;
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function requestNativeErrorTask(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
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
    if (!record(value) || value.version !== 1 || value.requestId !== requestId) return;
    if (value.ok === true) finish(undefined, value.result);
    else if (record(value.error) && typeof value.error.message === 'string') {
      finish(new Error(value.error.message));
    } else finish(new Error('Initial fill got an unexpected reply. Reload the page and try again.'));
  };
  const timer = window.setTimeout(() => finish(new Error('Initial fill isn’t responding. Reload Gold Drafting and Babel.')), 3000);
  document.addEventListener(ERROR_TASK_NATIVE_RESPONSE, receive);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  else document.dispatchEvent(new CustomEvent(ERROR_TASK_NATIVE_REQUEST, { detail: JSON.stringify({ ...payload, version: 1, requestId }) }));
  return promise;
}

function parseSnapshot(value: unknown): ErrorTaskSnapshot | null {
  if (value === null) return null;
  if (!record(value) || !record(value.identity) || !sameErrorTaskIdentity(value.identity, value.identity) ||
      !record(value.diff) || !record(value.segment) || typeof value.readOnly !== 'boolean' ||
      typeof value.projectId !== 'string' || !value.projectId) throw new Error('Couldn’t read this task. Reload the page.');
  const d = value.diff, segment = value.segment;
  if (typeof d.id !== 'string' || typeof d.language !== 'string' || d.source !== 'real' || typeof d.diffType !== 'string' ||
      typeof d.humanNormalizedText !== 'string' || typeof d.machineNormalizedText !== 'string' ||
      typeof d.humanNormalizedSpanStart !== 'number' || typeof d.humanNormalizedSpanEnd !== 'number' ||
      typeof d.machineNormalizedSpanStart !== 'number' || typeof d.machineNormalizedSpanEnd !== 'number' ||
      typeof segment.startSeconds !== 'number' || typeof segment.endSeconds !== 'number' ||
      !Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds) || segment.endSeconds <= segment.startSeconds) throw new Error('Couldn’t read this diff or its audio. Reload the page.');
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
  if (!record(value)) throw new Error('Couldn’t capture audio. Try again.');
  const snapshot = parseSnapshot(value.snapshot);
  if (!snapshot) throw new Error('This task is no longer open.');
  if (value.pending === true) return { pending: true, snapshot };
  if (typeof value.captureId !== 'string' || !record(value.audio)) throw new Error('Couldn’t capture audio. Try again.');
  const request = { operation: 'align', identity: snapshot.identity, audio: value.audio };
  if (!isErrorTaskRequest(request)) throw new Error('This audio clip is too long.');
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
    message += ' Words overlap here; check the audio.';
  } else if (scope.alignment?.boundaryNote === 'segment-only' && phase !== 'aligned') {
    message += ' Using the whole segment; check the audio.';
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
  return `${label}… ${Math.floor(progress.elapsedMs / 1000)}s`;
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
    let audioRange: ErrorDiffAudioInterval | undefined;
    const comparison = comparisonFor(scope.snapshot.diff);
    for (let window = 1; window <= 3; window++) {
      const capture = parseCapture(await requestNativeErrorTask({ operation: 'capture', purpose: 'align',
        identity: scope.snapshot.identity, ...(audioRange ? { audioRange } : {}) }, scope.controller.signal));
      requireScope(scope);
      if (JSON.stringify(capture.snapshot) !== scope.signature) throw new Error('The diff changed. Try again.');
      if ('pending' in capture) { publish(scope, 'waiting-audio', 'Waiting for audio…'); return null; }
      const label = `Finding the words ${window}/3`;
      publish(scope, 'aligning', `${label}…`);
      const result = await requestErrorTask({ operation: 'align', identity: scope.snapshot.identity, audio: capture.audio, comparison }, {
        signal: scope.controller.signal,
        onProgress: progress => publish(scope, 'aligning', progressMessage(label, progress))
      });
      requireScope(scope);
      let alignment: ErrorDiffAlignment;
      try { alignment = alignErrorDiffContext(scope.snapshot.diff, result.words, capture.audio); }
      catch (error) {
        const segment = scope.snapshot.segment;
        if (error instanceof ErrorDiffAlignmentMiss && segment.endSeconds - segment.startSeconds <= 10) {
          let fullCapture = capture, fullResult = result;
          if (Math.abs(capture.audio.startSeconds - segment.startSeconds) > 0.000125 ||
              Math.abs(capture.audio.endSeconds - segment.endSeconds) > 0.000125) {
            const captured = parseCapture(await requestNativeErrorTask({ operation: 'capture', purpose: 'align',
              identity: scope.snapshot.identity, audioRange: segment }, scope.controller.signal));
            requireScope(scope);
            if (JSON.stringify(captured.snapshot) !== scope.signature) throw new Error('The diff changed. Try again.');
            if ('pending' in captured) { publish(scope, 'waiting-audio', 'Waiting for audio…'); return null; }
            fullCapture = captured;
            fullResult = await requestErrorTask({ operation: 'align', identity: scope.snapshot.identity, audio: captured.audio, comparison }, {
              signal: scope.controller.signal,
              onProgress: progress => publish(scope, 'aligning', progressMessage('Checking the whole segment', progress))
            });
            requireScope(scope);
          }
          if (fullCapture === capture) {
            alignment = segmentErrorDiffContext(scope.snapshot.diff, fullResult.words, fullCapture.audio, segment);
          } else {
            try { alignment = alignErrorDiffContext(scope.snapshot.diff, fullResult.words, fullCapture.audio); }
            catch (fullError) {
              if (!(fullError instanceof ErrorDiffAlignmentMiss)) throw fullError;
              alignment = segmentErrorDiffContext(scope.snapshot.diff, fullResult.words, fullCapture.audio, segment);
            }
          }
          const ack = await requestNativeErrorTask({ operation: 'alignment', identity: scope.snapshot.identity,
            captureId: fullCapture.captureId, alignment }, scope.controller.signal);
          if (!record(ack) || ack.aligned !== true) throw new Error('The audio changed. Try again.');
          requireScope(scope);
          scope.alignment = alignment; scope.alignmentReceipt = fullResult.receipt;
          publish(scope, 'aligned', alignment.boundaryNote === 'segment-only'
            ? 'Using the whole segment. Check the audio and choices before Submit.'
            : 'Audio found. Check it and the choices before Submit.');
          return alignment;
        }
        if (!(error instanceof ErrorDiffClipMiss)) throw error;
        if (window === 3) throw new Error('Couldn’t find these words in the audio.');
        audioRange = nextErrorDiffClip(error, capture.audio, scope.snapshot.segment);
        publish(scope, 'aligning', `Looking ${error.direction === 'after' ? 'later' : 'earlier'} in the audio…`, result.receipt);
        continue;
      }
      const ack = await requestNativeErrorTask({ operation: 'alignment', identity: scope.snapshot.identity, captureId: capture.captureId, alignment }, scope.controller.signal);
      if (!record(ack) || ack.aligned !== true) throw new Error('The audio changed. Try again.');
      requireScope(scope);
      scope.alignment = alignment; scope.alignmentReceipt = result.receipt;
      publish(scope, 'aligned', alignment.boundaryNote === 'overlapping-asr-words'
        ? 'Words overlap here. Check the audio and choices before Submit.'
        : 'Audio found. Check it and the choices before Submit.');
      return alignment;
    }
    throw new Error('Couldn’t find these words in the audio.');
  })().catch(error => {
    if (!scope.controller.signal.aborted) {
      scope.failed = true;
      publish(scope, 'error', error instanceof Error ? error.message : 'Couldn’t find these words in the audio.');
    }
    throw error;
  }).finally(() => { if (scope.alignFlight === flight) scope.alignFlight = undefined; });
  scope.alignFlight = flight;
  return flight;
}

export async function runErrorTaskInitialFill(signal?: AbortSignal): Promise<boolean> {
  const snapshot = parseSnapshot(await requestNativeErrorTask({ operation: 'snapshot' }, signal));
  if (!snapshot) return false;
  if (snapshot.readOnly) throw new Error('This questionnaire is read-only.');
  const scope = scopeFor(snapshot, true);
  if (scope.draftFlight) { await scope.draftFlight; return true; }
  const taskSignal = signal ? AbortSignal.any([signal, scope.controller.signal]) : scope.controller.signal;
  const flight = (async () => {
    const alignment = await ensureAlignment(scope, true);
    taskSignal.throwIfAborted(); requireScope(scope);
    if (!alignment) throw new Error('Audio is still loading. Try again in a moment.');
    publish(scope, 'drafting', 'Loading the style guide…');
    const styleGuide = await fetchErrorTaskStyleGuide(snapshot.projectId, { signal: taskSignal });
    taskSignal.throwIfAborted(); requireScope(scope);
    const capture = parseCapture(await requestNativeErrorTask({ operation: 'capture', purpose: 'draft', identity: snapshot.identity }, taskSignal));
    if ('pending' in capture) throw new Error('The audio isn’t ready. Try again.');
    if (JSON.stringify(capture.snapshot) !== scope.signature) throw new Error('The project or diff changed. Try again.');
    if (Math.abs(capture.audio.startSeconds - alignment.contextStartSeconds) > 0.001 ||
        Math.abs(capture.audio.endSeconds - alignment.contextEndSeconds) > 0.001) {
      throw new Error('The audio changed. Try again.');
    }
    publish(scope, 'drafting', 'Filling choices…');
    const result = await requestErrorTask({ operation: 'draft', identity: snapshot.identity, audio: capture.audio,
      comparison: { ...comparisonFor(capture.snapshot.diff, alignment), styleGuide } }, {
      signal: taskSignal, onProgress: progress => publish(scope, 'drafting', progressMessage('Filling choices', progress))
    });
    taskSignal.throwIfAborted(); requireScope(scope);
    const applied = await requestNativeErrorTask({ operation: 'apply', identity: snapshot.identity, captureId: capture.captureId, draft: result.draft }, taskSignal);
    if (!record(applied) || typeof applied.applied !== 'boolean') throw new Error('Couldn’t confirm the fill. Check the choices.');
    publish(scope, 'filled', applied.applied ? 'Choices filled. Review, then Submit. Notes untouched.' : 'Your choices were already complete.', result.receipt);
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
