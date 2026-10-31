import {
  findBabelEditorFiber, readBabelPlaybackBindings, subscribeBabelEditorCommits,
  estimateErrorDiffClip, cropAlignedErrorDiffContext, validErrorDiffAlignment, sameErrorTaskIdentity,
  ERROR_TASK_NATIVE_REQUEST, ERROR_TASK_NATIVE_RESPONSE,
  type ErrorDiffAlignment, type ErrorDiffAudioInterval, type ErrorDiffNormalizedFields, type BabelNativePlaybackBindings
} from '@nominy/babel-babel-runtime';
import { parseErrorLabelDraft, validErrorTaskCategories, type ErrorTaskIdentity, type ErrorTaskAudio } from '../core/error-task-protocol';

type NativeHook = { memoizedState?: unknown; next?: NativeHook; queue?: { dispatch?: unknown } };
type NativeFiber = { child?: NativeFiber; sibling?: NativeFiber; memoizedProps?: Record<string, unknown>; memoizedState?: NativeHook };
type NativeChoices = { capturesWholeError: boolean | null; meaningChanged: boolean | null; humanTranscriptWrong: boolean | null;
  categoryKeys: string[]; notes: string; otherIssues: string };
export interface ErrorTaskSnapshot {
  identity: ErrorTaskIdentity;
  projectId: string;
  diff: ErrorDiffNormalizedFields & { id: string; language: string; source: string; diffType: string };
  segment: { startSeconds: number; endSeconds: number };
  readOnly: boolean;
}
type NativeErrorDiff = ErrorTaskSnapshot['diff'] & { segmentId: string };
interface NativeErrorTask { editor: NativeFiber; diff: NativeErrorDiff; snapshot: ErrorTaskSnapshot }
type ChoiceDispatch = (update: (previous: NativeChoices) => NativeChoices) => void;
type NativeRequest = { version: 1; requestId: string; identity?: unknown } & (
  { operation: 'snapshot' } | { operation: 'capture'; purpose: 'align' | 'draft'; audioRange?: ErrorDiffAudioInterval } |
  { operation: 'alignment'; captureId: string; alignment: unknown } |
  { operation: 'apply'; captureId: string; draft: unknown });

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function errorDiff(value: unknown): value is NativeErrorDiff {
  if (!record(value) || !['id', 'segmentId', 'language', 'diffType'].every(key => typeof value[key] === 'string' && value[key]) ||
      value.source !== 'real') return false;
  return ['human', 'machine'].every(side => {
    const text = value[`${side}NormalizedText`], start = value[`${side}NormalizedSpanStart`], end = value[`${side}NormalizedSpanEnd`];
    return typeof text === 'string' && typeof start === 'number' && typeof end === 'number' &&
      Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= text.length;
  });
}
function choicesState(value: unknown): value is NativeChoices {
  return record(value) && ['capturesWholeError', 'meaningChanged', 'humanTranscriptWrong'].every(key =>
    value[key] === null || typeof value[key] === 'boolean') && Array.isArray(value.categoryKeys) &&
    value.categoryKeys.every(key => typeof key === 'string') && typeof value.notes === 'string' && typeof value.otherIssues === 'string';
}
function parseNativeRequest(value: unknown): NativeRequest | null {
  if (!record(value) || value.version !== 1 || typeof value.requestId !== 'string' || !value.requestId || value.requestId.length > 128) return null;
  const base = { version: 1 as const, requestId: value.requestId, identity: value.identity };
  if (value.operation === 'snapshot') return { ...base, operation: 'snapshot' };
  if (value.operation === 'capture' && (value.purpose === 'align' || value.purpose === 'draft')) {
    let audioRange: ErrorDiffAudioInterval | undefined;
    if (value.audioRange !== undefined) {
      const range = value.audioRange;
      if (value.purpose !== 'align' || !record(range) ||
          typeof range.startSeconds !== 'number' || !Number.isFinite(range.startSeconds) ||
          typeof range.endSeconds !== 'number' || !Number.isFinite(range.endSeconds) ||
          range.startSeconds < 0 || range.endSeconds <= range.startSeconds || range.endSeconds - range.startSeconds > 10.001) return null;
      audioRange = { startSeconds: range.startSeconds, endSeconds: range.endSeconds };
    }
    return { ...base, operation: 'capture', purpose: value.purpose, ...(audioRange ? { audioRange } : {}) };
  }
  if (typeof value.captureId !== 'string' || !value.captureId || value.captureId.length > 128) return null;
  if (value.operation === 'alignment') return { ...base, operation: 'alignment', captureId: value.captureId, alignment: value.alignment };
  if (value.operation === 'apply') return { ...base, operation: 'apply', captureId: value.captureId, draft: value.draft };
  return null;
}
class NativeErrorTaskError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function currentTask(documentRef: Document): NativeErrorTask | null {
  // The shared reader returns the current committed React Fiber, not a DOM model.
  const editor = findBabelEditorFiber(documentRef) as NativeFiber | null;
  const props = editor?.memoizedProps;
  if (!props || props.projectCategory !== 'error-categorization') return null;
  const bar = record(props.playerBar) && record(props.playerBar.props) ? props.playerBar.props : null;
  const diff = bar?.diff;
  if (!record(diff) || diff.source !== 'real') return null;
  const annotation = Array.isArray(props.annotations) ? props.annotations.find((turn: unknown) => record(turn) && turn.id === props.focusSegmentId) as unknown : null;
  if (!errorDiff(diff) || typeof props.reviewActionId !== 'string' || !props.reviewActionId ||
      typeof props.projectId !== 'string' || !props.projectId || !record(annotation) ||
      typeof annotation.id !== 'string' || typeof annotation.processedRecordingId !== 'string' ||
      typeof annotation.startTimeInSeconds !== 'number' || typeof annotation.endTimeInSeconds !== 'number' ||
      diff.segmentId !== annotation.id) {
    throw new NativeErrorTaskError('invalid-task', 'Babel did not supply a matching error ID and target segment.');
  }
  const snapshot: ErrorTaskSnapshot = {
    identity: { reviewActionId: props.reviewActionId, diffId: diff.id, annotationId: annotation.id, trackId: annotation.processedRecordingId },
    projectId: props.projectId,
    diff: { id: diff.id, language: diff.language, source: diff.source, diffType: diff.diffType,
      humanNormalizedText: diff.humanNormalizedText, humanNormalizedSpanStart: diff.humanNormalizedSpanStart, humanNormalizedSpanEnd: diff.humanNormalizedSpanEnd,
      machineNormalizedText: diff.machineNormalizedText, machineNormalizedSpanStart: diff.machineNormalizedSpanStart, machineNormalizedSpanEnd: diff.machineNormalizedSpanEnd },
    segment: { startSeconds: annotation.startTimeInSeconds, endSeconds: annotation.endTimeInSeconds },
    readOnly: props.readOnly === true
  };
  return { editor: editor!, diff, snapshot };
}

function questionnaire(task: NativeErrorTask) {
  const pending = [task.editor];
  let found: { state: NativeChoices; dispatch: ChoiceDispatch } | null = null;
  while (pending.length) {
    const fiber = pending.pop()!, props = fiber.memoizedProps;
    if (props?.reviewActionId === task.snapshot.identity.reviewActionId && props.diff === task.diff && typeof props.onSubmitting === 'function') {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) {
        const state = hook.memoizedState;
        if (choicesState(state) && typeof hook.queue?.dispatch === 'function') {
          if (found) throw new NativeErrorTaskError('unsupported-form', 'More than one native questionnaire owns this task.');
          // Verified lP useState queue; React supplies the functional state dispatcher.
          const dispatch = hook.queue.dispatch as ChoiceDispatch;
          found = { state, dispatch };
        }
      }
    }
    for (let child = fiber.child; child; child = child.sibling) pending.push(child);
  }
  if (!found || task.snapshot.readOnly) throw new NativeErrorTaskError('read-only', 'The current native questionnaire is not editable.');
  return found;
}

/** Encode only the requested window of this already isolated native recording. */
export function encodeErrorTaskWav(buffer: AudioBuffer, range: { startSeconds: number; endSeconds: number }): ErrorTaskAudio {
  const rate = buffer.sampleRate;
  if (!Number.isInteger(rate) || rate < 8000 || rate > 96000 || buffer.numberOfChannels < 1 || buffer.numberOfChannels > 8 ||
      !Number.isFinite(range.startSeconds) || !Number.isFinite(range.endSeconds) || range.startSeconds < 0 ||
      range.endSeconds <= range.startSeconds || range.endSeconds - range.startSeconds > 10.001 || range.endSeconds > buffer.duration + 0.001) {
    throw new NativeErrorTaskError('invalid-audio', 'The selected native audio window is invalid or exceeds ten seconds.');
  }
  const first = Math.floor(range.startSeconds * rate), last = Math.min(buffer.length, Math.floor(range.endSeconds * rate), first + rate * 10);
  if (last <= first) throw new NativeErrorTaskError('invalid-audio', 'The selected native audio window is empty.');
  const bytes = new Uint8Array(44 + (last - first) * 2), view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index);
  }
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, bytes.length - 44, true);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
  for (let sample = first; sample < last; sample++) {
    let value = 0;
    for (const channel of channels) value += channel[sample];
    value = Math.max(-1, Math.min(1, value / channels.length));
    view.setInt16(44 + (sample - first) * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  return { wavBase64: btoa(chunks.join('')), startSeconds: first / rate, endSeconds: last / rate };
}

export function registerErrorTaskNativeBridge(documentRef: Document = document): () => void {
  type Lease = { task: NativeErrorTask; binding: BabelNativePlaybackBindings;
    wave: { getDecodedData(): AudioBuffer | null }; buffer: AudioBuffer; audio: ErrorTaskAudio; baseline?: NativeChoices };
  const leases = new Map<string, Lease>();
  let aligned: { captureId: string; alignment: ErrorDiffAlignment } | null = null;
  let scope = '', disposed = false;
  const owned = (captureId: string) => {
    const lease = leases.get(captureId), current = currentTask(documentRef);
    if (!lease || !current || !sameErrorTaskIdentity(current.snapshot.identity, lease.task.snapshot.identity) ||
        current.snapshot.projectId !== lease.task.snapshot.projectId ||
        current.diff !== lease.task.diff || !lease.binding.isCurrent() || lease.wave.getDecodedData() !== lease.buffer) {
      throw new NativeErrorTaskError('stale-source', 'The task, diff, or audio changed. Align this diff again before filling choices.');
    }
    return { lease, current };
  };
  const handle = async (request: NativeRequest): Promise<unknown> => {
    const task = currentTask(documentRef);
    if (request.operation === 'snapshot') return task?.snapshot ?? null;
    if (!task || request.identity && !sameErrorTaskIdentity(request.identity, task.snapshot.identity)) {
      throw new NativeErrorTaskError('stale-task', 'The error-categorization task changed.');
    }
    const key = JSON.stringify(task.snapshot.identity);
    if (scope !== key) { leases.clear(); aligned = null; scope = key; }
    if (request.operation === 'capture') {
      const binding = readBabelPlaybackBindings(documentRef);
      const wave = binding?.waveTracks.find(track => track.trackId === task.snapshot.identity.trackId)?.wave as Lease['wave'] | undefined;
      const buffer = wave?.getDecodedData?.();
      if (!binding || binding.reviewActionId !== task.snapshot.identity.reviewActionId || !binding.isCurrent() || !buffer) {
        return { pending: true, snapshot: task.snapshot };
      }
      let range = request.audioRange ?? estimateErrorDiffClip(task.snapshot.diff, task.snapshot.segment);
      if (request.audioRange && (range.startSeconds < task.snapshot.segment.startSeconds - 1 / buffer.sampleRate ||
          range.endSeconds > task.snapshot.segment.endSeconds + 1 / buffer.sampleRate)) {
        throw new NativeErrorTaskError('invalid-audio', 'The requested alignment window is outside the native target segment.');
      }
      let baseline: NativeChoices | undefined;
      if (request.purpose === 'draft') {
        if (!aligned) throw new NativeErrorTaskError('alignment-required', 'Align the diff audio before requesting Initial fill.');
        owned(aligned.captureId);
        range = { startSeconds: aligned.alignment.contextStartSeconds, endSeconds: aligned.alignment.contextEndSeconds };
        baseline = questionnaire(task).state;
      } else if (request.purpose !== 'align') throw new NativeErrorTaskError('invalid-request', 'Unknown error-task capture purpose.');
      const audio = encodeErrorTaskWav(buffer, range), captureId = crypto.randomUUID();
      if (leases.size >= 8) leases.delete(leases.keys().next().value!);
      leases.set(captureId, { task, binding, wave: wave!, buffer, audio, baseline });
      return { captureId, snapshot: task.snapshot, audio };
    }
    if (request.operation === 'alignment') {
      const { lease } = owned(request.captureId);
      const value = request.alignment;
      if (!validErrorDiffAlignment(value) || value.contextStartSeconds < lease.audio.startSeconds - 0.001 ||
          value.contextEndSeconds > lease.audio.endSeconds + 0.001) throw new NativeErrorTaskError('invalid-alignment', 'Alignment is outside the captured source audio.');
      cropAlignedErrorDiffContext(lease.task.snapshot.diff, value);
      aligned = { captureId: request.captureId, alignment: value };
      return { aligned: true };
    }
    if (request.operation === 'apply') {
      const { lease, current } = owned(request.captureId), draft = parseErrorLabelDraft(request.draft);
      const form = questionnaire(current), baseline = lease.baseline;
      if (!baseline || form.state !== baseline) throw new NativeErrorTaskError('answers-changed', 'You changed the questionnaire while Initial fill was running. Nothing was overwritten.');
      const whole = baseline.capturesWholeError ?? draft.capturesWholeError;
      const categories = baseline.categoryKeys.length ? baseline.categoryKeys : whole ? draft.categoryKeys : baseline.categoryKeys;
      if (whole && !validErrorTaskCategories(categories)) throw new NativeErrorTaskError('incompatible-draft', 'The model’s categories do not fit your existing first answer. Your choices were left unchanged.');
      const next: NativeChoices = { ...baseline, capturesWholeError: whole,
        meaningChanged: whole ? baseline.meaningChanged ?? draft.meaningChanged : baseline.meaningChanged,
        humanTranscriptWrong: whole ? baseline.humanTranscriptWrong ?? draft.humanTranscriptWrong : baseline.humanTranscriptWrong,
        categoryKeys: categories };
      if (next.capturesWholeError === baseline.capturesWholeError && next.meaningChanged === baseline.meaningChanged &&
          next.humanTranscriptWrong === baseline.humanTranscriptWrong && next.categoryKeys === baseline.categoryKeys) return { applied: false };
      const { promise, resolve, reject } = Promise.withResolvers<{ applied: boolean }>();
      let stop = () => {}, timer: number, finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer); stop();
        if (error) reject(error); else resolve({ applied: true });
      };
      stop = subscribeBabelEditorCommits(() => {
        try {
          if (disposed) throw new Error('The native bridge was released.');
          const latest = questionnaire(owned(request.captureId).current).state;
          if (latest === next) finish();
          else if (latest !== baseline) finish(new NativeErrorTaskError('answers-changed', 'The questionnaire changed before Initial fill could commit.'));
        } catch (error) { finish(error instanceof Error ? error : new Error('Native questionnaire verification failed.')); }
      }, documentRef);
      timer = window.setTimeout(() => finish(new NativeErrorTaskError('commit-timeout', 'The native questionnaire did not confirm Initial fill. Check its visible choices.')), 2000);
      try { form.dispatch(previous => previous === baseline ? next : previous); }
      catch (error) { finish(error instanceof Error ? error : new Error('Native questionnaire update failed.')); }
      return promise;
    }
    throw new NativeErrorTaskError('invalid-request', 'Unknown error-task bridge operation.');
  };
  const receive = (event: Event) => {
    if (disposed || event.target !== documentRef || !(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
    let request: NativeRequest | null;
    try { request = parseNativeRequest(JSON.parse(event.detail)); } catch { return; }
    if (!request) return;
    void handle(request).then(result => documentRef.dispatchEvent(new CustomEvent(ERROR_TASK_NATIVE_RESPONSE, {
      detail: JSON.stringify({ version: 1, requestId: request.requestId, ok: true, result })
    })), error => documentRef.dispatchEvent(new CustomEvent(ERROR_TASK_NATIVE_RESPONSE, {
      detail: JSON.stringify({ version: 1, requestId: request.requestId, ok: false,
        error: { code: error instanceof NativeErrorTaskError ? error.code : 'native-failed', message: error instanceof Error ? error.message : 'Native error-task operation failed.' } })
    })));
  };
  documentRef.addEventListener(ERROR_TASK_NATIVE_REQUEST, receive);
  return () => { disposed = true; leases.clear(); aligned = null; documentRef.removeEventListener(ERROR_TASK_NATIVE_REQUEST, receive); };
}
