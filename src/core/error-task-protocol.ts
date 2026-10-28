export const ERROR_TASK_PORT_NAME = 'babel-gold-error-task-v1';
export const ERROR_TASK_VERSION = 1;
export const ERROR_TASK_MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export const ERROR_TASK_PROVIDER_TIMEOUT_MS = 240_000;
export const ERROR_TASK_MAX_GUIDE_CHARACTERS = 64_000;
export interface ErrorTaskIdentity { reviewActionId: string; diffId: string; annotationId: string; trackId: string }
export interface ErrorTaskAudio { wavBase64: string; startSeconds: number; endSeconds: number }
export interface ErrorTaskStyleGuide { projectId: string; id: string; version: number; createdAt: string; content: string }
export interface ErrorTaskComparison {
  language: string;
  humanText: string; humanSpanStart: number; humanSpanEnd: number;
  machineText: string; machineSpanStart: number; machineSpanEnd: number;
  styleGuide?: ErrorTaskStyleGuide;
  asrText?: string;
}
export interface ErrorLabelDraft {
  capturesWholeError: boolean; meaningChanged: boolean; humanTranscriptWrong: boolean; categoryKeys: string[];
}
export interface ErrorTaskReceipt {
  provider: 'local' | 'remote' | 'openrouter'; model: string; id?: string;
  usage?: Record<string, number>; cost?: number;
}
export interface ErrorTaskWord { text: string; startSeconds: number; endSeconds: number }
export interface ErrorTaskAlignResult { words: ErrorTaskWord[]; receipt: ErrorTaskReceipt }
export interface ErrorTaskDraftResult { draft: ErrorLabelDraft; receipt: ErrorTaskReceipt }
export type ErrorTaskResult = ErrorTaskAlignResult | ErrorTaskDraftResult;
export type ErrorTaskRequest = {
  operation: 'align' | 'draft'; identity: ErrorTaskIdentity; audio: ErrorTaskAudio; comparison?: ErrorTaskComparison;
};
export interface ErrorTaskRequestEnvelope { type: 'request'; version: 1; requestId: string; request: ErrorTaskRequest }
export interface ErrorTaskCancelEnvelope { type: 'cancel'; version: 1; requestId: string }
export interface ErrorTaskProgress {
  phase: 'validating' | 'cache' | 'waiting-local' | 'checking-remote' | 'waiting-remote' | 'waiting-provider' | 'persisting' | 'adapting';
  elapsedMs: number; completed: number; total: 1;
  // ASR and decisions return complete responses, not generated-token streams.
  providerStreaming: false;
}
export type ErrorTaskResponseEnvelope =
  | { type: 'progress'; version: 1; requestId: string; progress: ErrorTaskProgress }
  | { type: 'result'; version: 1; requestId: string; result: ErrorTaskResult }
  | { type: 'error'; version: 1; requestId: string; error: { code: string; message: string } };
export class ErrorTaskError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'ErrorTaskError'; }
}
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const id = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
export function isErrorTaskStyleGuide(value: unknown): value is ErrorTaskStyleGuide {
  return object(value) && exact(value, ['projectId', 'id', 'version', 'createdAt', 'content']) &&
    id(value.projectId) && id(value.id) && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version >= 1 &&
    typeof value.createdAt === 'string' && value.createdAt.length <= 64 && Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.content === 'string' && Boolean(value.content.trim()) && value.content.length <= ERROR_TASK_MAX_GUIDE_CHARACTERS;
}
export function isErrorTaskRequestEnvelope(value: unknown): value is ErrorTaskRequestEnvelope {
  return object(value) && exact(value, ['type', 'version', 'requestId', 'request']) && value.type === 'request' &&
    value.version === 1 && id(value.requestId) && isErrorTaskRequest(value.request);
}
export function isErrorTaskRequest(value: unknown): value is ErrorTaskRequest {
  if (!object(value) || !exact(value, ['operation', 'identity', 'audio', 'comparison']) ||
      (value.operation !== 'align' && value.operation !== 'draft')) return false;
  const identity = value.identity;
  if (!object(identity) || !exact(identity, ['reviewActionId', 'diffId', 'annotationId', 'trackId']) ||
      !['reviewActionId', 'diffId', 'annotationId', 'trackId'].every((key) => id(identity[key]))) return false;
  const audio = value.audio;
  if (!object(audio) || !exact(audio, ['wavBase64', 'startSeconds', 'endSeconds']) ||
      typeof audio.wavBase64 !== 'string' || !audio.wavBase64.length ||
      audio.wavBase64.length > Math.ceil(ERROR_TASK_MAX_AUDIO_BYTES / 3) * 4 ||
      !Number.isFinite(audio.startSeconds) || !Number.isFinite(audio.endSeconds) ||
      typeof audio.startSeconds !== 'number' || typeof audio.endSeconds !== 'number' ||
      audio.startSeconds < 0 || audio.endSeconds <= audio.startSeconds || audio.endSeconds - audio.startSeconds > 10) return false;
  const c = value.comparison;
  if (c === undefined) return value.operation === 'align';
  if (!object(c) || !exact(c, ['language', 'humanText', 'humanSpanStart', 'humanSpanEnd', 'machineText', 'machineSpanStart', 'machineSpanEnd', 'styleGuide', 'asrText']) ||
      typeof c.language !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(c.language)) return false;
  if (value.operation === 'draft'
    ? !isErrorTaskStyleGuide(c.styleGuide) || typeof c.asrText !== 'string' || !c.asrText.trim() || c.asrText.length > 16_000
    : c.styleGuide !== undefined || c.asrText !== undefined) return false;
  return ['human', 'machine'].every((side) => {
    const text = c[`${side}Text`], start = c[`${side}SpanStart`], end = c[`${side}SpanEnd`];
    return typeof text === 'string' && text.length <= 16_000 && typeof start === 'number' && typeof end === 'number' &&
      Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end <= text.length;
  });
}

// Native order and pairing rules: recovered 72857.js sF/lh (4096, 6117-6129).
export const ERROR_TASK_CATEGORY_GROUPS = [
  ['hard_to_hear'], ['false_starts', 'repetition', 'self_corrections', 'filler_words'],
  ['script', 'diacritics', 'compound_words', 'contractions', 'abbrev_acronym', 'spelled_out', 'punctuation', 'spelling'],
  ['dates', 'times', 'currency', 'measurements', 'phone_numbers', 'addresses', 'alphanumerics', 'numbers'],
  ['word_added_or_dropped', 'phrase_added_or_dropped'],
  ['named_entities', 'code_switching', 'homophones', 'different_tone', 'affix', 'near_homophones', 'possessives', 'different_phrase', 'different_word'],
  ['not_sure', 'typo']
] as const;
export const ERROR_TASK_CATEGORY_KEYS: readonly string[] = ERROR_TASK_CATEGORY_GROUPS.flat();
export function validErrorTaskCategories(keys: readonly string[]): boolean {
  if (!keys.length || keys.length > 2 || new Set(keys).size !== keys.length || keys.some((key) => !ERROR_TASK_CATEGORY_KEYS.includes(key))) return false;
  if (keys.length === 1) return true;
  if (keys.includes('hard_to_hear')) return false;
  const [first, second] = [...keys].sort((a, b) => ERROR_TASK_CATEGORY_KEYS.indexOf(a) - ERROR_TASK_CATEGORY_KEYS.indexOf(b));
  const group = (key: string) => ERROR_TASK_CATEGORY_GROUPS.findIndex((items) => (items as readonly string[]).includes(key));
  return !([4, 5].includes(group(second)) && second !== 'affix') && !(group(first) <= 3 && group(second) > 3);
}
export function isErrorLabelDraft(value: unknown): value is ErrorLabelDraft {
  return object(value) && exact(value, ['capturesWholeError', 'meaningChanged', 'humanTranscriptWrong', 'categoryKeys']) &&
    typeof value.capturesWholeError === 'boolean' && typeof value.meaningChanged === 'boolean' && typeof value.humanTranscriptWrong === 'boolean' &&
    Array.isArray(value.categoryKeys) && value.categoryKeys.every((key) => typeof key === 'string') &&
    (value.capturesWholeError ? validErrorTaskCategories(value.categoryKeys) : value.categoryKeys.length === 0);
}
export function parseErrorLabelDraft(value: unknown): ErrorLabelDraft {
  if (!isErrorLabelDraft(value)) {
    throw new ErrorTaskError('invalid-draft', 'Error-task choices are incomplete, unsupported, or violate native category rules.');
  }
  return {
    capturesWholeError: value.capturesWholeError,
    meaningChanged: value.meaningChanged,
    humanTranscriptWrong: value.humanTranscriptWrong,
    categoryKeys: [...value.categoryKeys]
  };
}
