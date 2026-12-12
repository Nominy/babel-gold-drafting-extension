import {D1_LOCAL_BUILD,requestD1} from '@nominy/babel-lfm3/d1-channel';
import { loadSettings } from '../core/settings';
import {
  ERROR_TASK_PORT_NAME, ERROR_TASK_MAX_AUDIO_BYTES, ERROR_TASK_PROVIDER_TIMEOUT_MS, ERROR_TASK_CATEGORY_KEYS, ERROR_TASK_CATEGORY_GROUPS,
  ErrorTaskError, isErrorTaskRequest, isErrorTaskRequestEnvelope, isErrorLabelDraft, isErrorTaskStyleGuide,
  type ErrorTaskRequest, type ErrorTaskAudio, type ErrorTaskComparison, type ErrorTaskProgress,
  type ErrorTaskReceipt, type ErrorTaskResult, type ErrorLabelDraft, type ErrorTaskResponseEnvelope
} from '../core/error-task-protocol';
import { parseMaiPcmWav, type MaiPcmAudio } from './mai-audio';
import { createLocalModelClient } from '../core/local-model-client';
import type { ExtensionSettings } from '../core/types';
import { sendLocalModelFromBackground } from './local-model-offscreen';
import { ERROR_TASK_LOCAL_MODEL, snapshotErrorTaskAsrSettings, transcribeErrorTaskClip, type ErrorTaskLocalTranscriber } from './error-task-asr';
import { createMaiResultStore, type MaiStore } from './mai-store';

export const ERROR_TASK_CLEF_MODEL = 'cloudflare/clef-omni';
const D1_MODEL='LiquidAI/d1-Omni-2B-ONNX@1b702520';
const SCHEMA_VERSION = 'error-task-choices-v1';
const CATEGORY_CRITERIA: Record<string, string> = {
  hard_to_hear: 'Audio is too unclear to determine what was said.',
  false_starts: 'An abandoned partial word or utterance is omitted or completed differently. Shared false starts are not the difference.',
  repetition: 'The number of repeated whole words differs between transcripts. Merely having repetitions on both sides does not qualify.',
  self_corrections: 'A spoken correction is transcribed differently.',
  filler_words: 'A filler, hesitation or short listener reaction is omitted or changed.',
  script: 'The same word is represented in different writing systems.',
  diacritics: 'Only diacritics, stress marks or tone marks differ.',
  compound_words: 'Only joining, spaces or hyphens differ; no letters or speech sounds are added or removed.',
  contractions: 'A contracted, expanded or colloquial form of the same word differs.',
  abbrev_acronym: 'An abbreviation or acronym differs from its expanded form.',
  spelled_out: 'A word spoken letter by letter is represented differently.',
  punctuation: 'Only punctuation or capitalization differs.',
  spelling: 'The same pronounced word is spelled differently, without adding or removing a speech sound.',
  dates: 'A calendar date is represented differently.', times: 'A clock time is represented differently.',
  currency: 'A currency symbol or monetary unit differs.', measurements: 'A measurement unit or its representation differs.',
  phone_numbers: 'A phone number is grouped or represented differently.', addresses: 'A postal, email or web address is represented differently.',
  alphanumerics: 'An alphanumeric identifier differs.', numbers: 'A number or numerical value differs.',
  word_added_or_dropped: 'A whole word is present only on one side, not a changed part of a word.',
  phrase_added_or_dropped: 'A multiword phrase is present only on one side.',
  named_entities: 'A proper name or named entity is recognized as a different name or word.',
  code_switching: 'Speech switches languages and the words or language are transcribed incorrectly.',
  homophones: 'A different lexical word with exactly the same pronunciation.', different_tone: 'A lexical tone differs.',
  affix: 'A word prefix, suffix, infix or ending is added, removed or changed; the rest of the word remains. Includes grammatical endings.',
  near_homophones: 'A different lexical word with similar pronunciation, rather than just a changed affix.',
  possessives: 'The possessive construction itself differs, not ordinary gender or number endings.',
  different_phrase: 'Two or more words are replaced by different words; no earlier category describes the change.',
  different_word: 'A different, phonetically dissimilar lexical word; no earlier category describes the change.',
  not_sure: 'Audio is clear but none of the other categories describes the difference.',
  typo: 'An apparent typographical error not covered by an earlier category.'
};
const SECONDARY_CATEGORY_KEYS = ERROR_TASK_CATEGORY_KEYS.filter(key => ![
  'word_added_or_dropped', 'phrase_added_or_dropped', 'named_entities', 'code_switching', 'homophones',
  'different_tone', 'near_homophones', 'possessives', 'different_phrase', 'different_word'
].includes(key));
const CLEF_QUESTIONS = {
  errorOutsideHighlight: { type: 'choice', instructions: 'Is any part of the selected error outside the highlighted strings? Inspect only `unhighlightedSelectionEdges` and `selectedComparison`, not independent errors elsewhere.', criteria: {
    yes: { what: 'This same changed word or directly connected omission/insertion continues into unhighlighted neighboring text.', example: 'The replacement is highlighted but a missing adjacent word belonging to that same phrase is outside the selection.' },
    no: { what: 'All of this particular discrepancy is inside the selection. Adjacent unchanged text needs no highlighting.', example: 'An entire differing ending is highlighted; the identical rest of the word and its unchanged neighboring words need not be highlighted.' }
  } },
  onlyNonSemanticDifference: { type: 'choice', instructions: 'Is the selected difference ONLY a non-semantic representation change, filler or speech disfluency, preserving the same lexical and grammatical meaning?', criteria: {
    yes: { what: 'Same lexical/grammatical meaning; only writing format, punctuation, case, an equivalent number representation, a filler or a pronunciation variant differs.', examples: ['24 versus twenty-four', 'окей versus окэй', 'э versus an omitted hesitation'] },
    no: { what: 'A lexical word or its grammatical meaning changes; this is not merely another spelling of the same pronounced word.', examples: ['сестра versus брат', 'несправедливо versus справедливо'] }
  } },
  humanTranscriptWrong: { type: 'choice', instructions: 'Does `selectedComparison.human` mistranscribe the target-speaker audio? Ignore independent issues outside this selection.', criteria: {
    yes: 'The Human transcript does not match the speech.',
    no: 'The Human transcript faithfully represents the speech, including disfluencies and word fragments; punctuation is normalized.'
  } },
  primaryCategory: { type: 'choice', instructions: 'Which category describes the change from `selectedComparison.human` to `selectedComparison.machine`? Select the first applicable category in native priority order. Classify what differs, not features shared by both strings.', criteria: {
    ...CATEGORY_CRITERIA,
    affix: { what: 'A prefix, suffix, infix or word ending is added, removed or changed while the rest of the word remains.', examples: ['несправедливый versus справедливый', 'животные versus животное'], not_for: 'Only spaces/hyphens change with no letters added: compound_words. An abandoned word is completed: false_starts.' },
    compound_words: { what: 'Only spaces or hyphens differ; both sides contain exactly the same letters.', not_for: 'A letter or sound is added or removed from a word ending.' },
    spelling: { what: 'Two spellings of the same word with exactly the same pronunciation.', not_for: 'Adding or removing a speech sound or a grammatical ending.' }
  } },
  hasSecondaryCategory: { type: 'choice', instructions: 'Does the highlighted comparison contain TWO DISTINCT TYPES of error, rather than repeated instances of one type?', criteria: {
    yes: 'Two independent, different error types are needed to describe the highlighted difference.',
    no: 'One error type explains it, even if that same change occurs more than once in the selection.'
  } },
  secondaryCategory: { type: 'choice', instructions: 'Usually none. Select a second category only for a separate additional TYPE of error inside the highlight. Never repeat the primary category. hard_to_hear stands alone. If the primary is in the first four groups, the secondary must also be in those groups. A secondary cannot be Missing/extra or Wrong words except affix.', criteria: {
    none: 'One category already describes the highlighted difference; no separate second type is present.',
    ...Object.fromEntries(SECONDARY_CATEGORY_KEYS.map(key => [key, CATEGORY_CRITERIA[key]]))
  } }
} as const;

function textEditFeatures(human: string, machine: string) {
  const a = human.trim() ? human.trim().split(/\s+/u) : [], b = machine.trim() ? machine.trim().split(/\s+/u) : [];
  const counts = { humanTokenCount: a.length, machineTokenCount: b.length };
  if (a.length !== b.length) return counts;
  return { ...counts, positionalTokenComparisons: a.map((word, index) => {
    const left = Array.from(word), right = Array.from(b[index]);
    let start = 0, end = 0;
    while (start < left.length && start < right.length && left[start] === right[start]) start++;
    while (end < left.length - start && end < right.length - start && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
    return { human: word, machine: b[index], commonBeginning: left.slice(0, start).join(''),
      humanChangedCharacters: left.slice(start, left.length - end).join(''), machineChangedCharacters: right.slice(start, right.length - end).join(''),
      commonEnding: end ? left.slice(-end).join('') : '' };
  }) };
}
export function buildErrorTaskDraftBody(comparison: ErrorTaskComparison, audio: ErrorTaskAudio) {
  const guide = comparison.styleGuide;
  if (!isErrorTaskStyleGuide(guide)) throw new ErrorTaskError('style-guide-required', 'Initial fill requires the current project’s complete style guide.');
  if (typeof comparison.asrText !== 'string' || !comparison.asrText.trim() || comparison.asrText.length > 16_000) {
    throw new ErrorTaskError('alignment-required', 'Initial fill requires the ASR transcript of the aligned audio window.');
  }
  const human = { before: comparison.humanText.slice(0, comparison.humanSpanStart),
    highlighted: comparison.humanText.slice(comparison.humanSpanStart, comparison.humanSpanEnd), after: comparison.humanText.slice(comparison.humanSpanEnd) };
  const machine = { before: comparison.machineText.slice(0, comparison.machineSpanStart),
    highlighted: comparison.machineText.slice(comparison.machineSpanStart, comparison.machineSpanEnd), after: comparison.machineText.slice(comparison.machineSpanEnd) };
  return {
    model: ERROR_TASK_CLEF_MODEL,
    state: [
      {
        task: 'Classify the difference in selectedComparison. surroundingContext is not another comparison. asrTranscript is auxiliary evidence from the attached audio, not ground truth.',
        language: comparison.language,
        selectedComparison: { human: human.highlighted, machine: machine.highlighted },
        surroundingContext: { before: human.before, after: human.after },
        asrTranscript: comparison.asrText,
        unhighlightedSelectionEdges: {
          before: { human: human.before.trim().split(/\s+/u).at(-1) ?? '', machine: machine.before.trim().split(/\s+/u).at(-1) ?? '' },
          after: { human: human.after.trim().split(/\s+/u)[0] ?? '', machine: machine.after.trim().split(/\s+/u)[0] ?? '' },
          remainingWordTails: { human: human.after.match(/^\S*/u)![0], machine: machine.after.match(/^\S*/u)![0] },
          precedingWordFragments: { human: human.before.match(/\S*$/u)![0], machine: machine.before.match(/\S*$/u)![0] }
        },
        observedTextFeatures: textEditFeatures(human.highlighted, machine.highlighted),
        categoryGroupsInNativeOrder: ERROR_TASK_CATEGORY_GROUPS
      },
      { type: 'input_audio', input_audio: { data: audio.wavBase64, format: 'wav' } },
      `Current project style guide:\n${guide.content}`
    ],
    questions: CLEF_QUESTIONS,
    provider: { allow_fallbacks: false }
  };
}
export function parseErrorTaskDraftResponse(value: unknown): ErrorLabelDraft {
  const object = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
  const answers = object(value) ? value.answers : null;
  if (!object(answers) || Object.keys(answers).length !== Object.keys(CLEF_QUESTIONS).length ||
      Object.keys(answers).some(key => !Object.hasOwn(CLEF_QUESTIONS, key))) {
    throw new ErrorTaskError('invalid-provider-response', 'Clef returned an incomplete answer. Nothing was applied.');
  }
  for (const [key, question] of Object.entries(CLEF_QUESTIONS)) {
    const answer = answers[key];
    if (!object(answer) || answer.type !== 'choice' || typeof answer.choice !== 'string' || !Object.hasOwn(question.criteria, answer.choice)) {
      throw new ErrorTaskError('invalid-provider-response', 'Clef returned an unexpected choice. Nothing was applied.');
    }
  }
  const choices = answers as Record<keyof typeof CLEF_QUESTIONS, { choice: string }>;
  const whole = choices.errorOutsideHighlight.choice === 'no';
  const secondary = whole && choices.hasSecondaryCategory.choice === 'yes';
  if (secondary && choices.secondaryCategory.choice === 'none') {
    throw new ErrorTaskError('invalid-provider-response', 'Clef’s answer was incomplete. Please review by hand.');
  }
  const draft = { capturesWholeError: whole, meaningChanged: choices.onlyNonSemanticDifference.choice === 'no',
    humanTranscriptWrong: choices.humanTranscriptWrong.choice === 'yes',
    categoryKeys: whole ? [choices.primaryCategory.choice, ...(secondary ? [choices.secondaryCategory.choice] : [])] : [] };
  if (!isErrorLabelDraft(draft)) {
    throw new ErrorTaskError('invalid-provider-response', 'Clef’s questionnaire violates native category rules. Paid output is retained; no choices were applied.');
  }
  return draft;
}
export async function validateErrorTaskWav(audio: ErrorTaskAudio): Promise<MaiPcmAudio> {
  const encoded = audio.wavBase64;
  if (!encoded.length || encoded.length > Math.ceil(ERROR_TASK_MAX_AUDIO_BYTES / 3) * 4 || encoded.length % 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
    throw new ErrorTaskError('invalid-audio', 'A bounded base64 PCM16 mono WAV is required.');
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(encoded);
    if (binary.length > ERROR_TASK_MAX_AUDIO_BYTES || btoa(binary) !== encoded) throw new Error();
    bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch { throw new ErrorTaskError('invalid-audio', 'Audio base64 is invalid or exceeds the byte limit.'); }
  let parsed: MaiPcmAudio;
  try { parsed = await parseMaiPcmWav(bytes); }
  catch { throw new ErrorTaskError('invalid-audio', 'Audio must be a valid PCM16 WAV with complete sample geometry.'); }
  if (parsed.channels !== 1 || parsed.durationSeconds <= 0 || parsed.durationSeconds > 10 ||
      !Number.isFinite(audio.startSeconds) || !Number.isFinite(audio.endSeconds) || audio.startSeconds < 0 ||
      audio.endSeconds <= audio.startSeconds || audio.endSeconds - audio.startSeconds > 10 ||
      Math.abs(parsed.durationSeconds - (audio.endSeconds - audio.startSeconds)) > 1 / parsed.sampleRate + 1e-9) {
    throw new ErrorTaskError('invalid-audio', 'Supply only the target-speaker mono crop, at most ten seconds, with matching clip boundaries.');
  }
  return parsed;
}
export function assertErrorTaskSender(sender: chrome.runtime.MessageSender | undefined, extensionId: string,
  contentMatches: readonly string[] = ['https://dashboard.babel.audio/*']): void {
  if (!extensionId || sender?.id !== extensionId || !sender.url) throw new ErrorTaskError('invalid-sender', 'Only trusted same-extension error-task ports are accepted.');
  let url: URL;
  try { url = new URL(sender.url); } catch { throw new ErrorTaskError('invalid-sender', 'Error-task sender URL is invalid.'); }
  const extension = url.protocol === 'chrome-extension:' && url.hostname === extensionId;
  const dashboard = sender.tab?.id !== undefined && sender.frameId === 0 && contentMatches.some(match => {
    try {
      const allowed = new URL(match);
      return ['http:', 'https:'].includes(allowed.protocol) && !allowed.hostname.includes('*') &&
        !allowed.username && !allowed.password && allowed.protocol === url.protocol && allowed.hostname === url.hostname &&
        allowed.pathname.endsWith('/*') && url.pathname.startsWith(allowed.pathname.slice(0, -1));
    } catch { return false; }
  });
  if ((!extension && !dashboard) || (sender.origin !== undefined && sender.origin !== (extension ? `chrome-extension://${extensionId}` : url.origin))) {
    throw new ErrorTaskError('invalid-sender', 'Error-task sender origin is not trusted.');
  }
}
export interface ErrorTaskBrokerDependencies {
  extensionId: string;
  contentMatches?: readonly string[];
  loadSettings: () => Promise<ExtensionSettings>;
  fetch: typeof fetch;
  store: MaiStore;
  transcribeLocal: ErrorTaskLocalTranscriber;
  now?: () => number;
  keepAlive?: () => Promise<unknown>;
}
type Checkpoint =
  | { status: 'pending' | 'uncertain' | 'not-dispatched'; attemptId: string; startedAt: number; providerRequestId?: string }
  | { status: 'rejected'; attemptId: string; startedAt: number; httpStatus: number }
  | { status: 'completed'; attemptId: string; startedAt: number; payload: unknown; receipt: ErrorTaskReceipt; unsafeOutput: boolean; providerRequestId?: string };
interface Flight {
  promise: Promise<ErrorTaskResult>;
  listeners: Set<(progress: ErrorTaskProgress) => void>;
  subscribers: Set<{ signal?: AbortSignal }>;
  controller: AbortController;
  phase: ErrorTaskProgress['phase'];
  startedAt: number;
}
function providerReceipt(payload: unknown, model: string, secret: string): ErrorTaskReceipt {
  const raw = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const receipt: ErrorTaskReceipt = { provider: 'openrouter', model };
  if (typeof raw.model === 'string' && (raw.model === model || raw.model.startsWith(`${model}-`)) &&
      /^[A-Za-z0-9_./:-]{1,256}$/u.test(raw.model) && !raw.model.includes(secret)) receipt.model = raw.model;
  if (typeof raw.id === 'string' && raw.id.length <= 256 && /^[A-Za-z0-9_.:-]+$/u.test(raw.id) && !raw.id.includes(secret) && !raw.id.startsWith('sk-')) receipt.id = raw.id;
  const usage = raw.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const safe: Record<string, number> = {};
    for (const key of ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'cost', 'total_cost']) {
      const number = (usage as Record<string, unknown>)[key];
      if (typeof number === 'number' && Number.isFinite(number) && number >= 0) safe[key] = number;
    }
    if (Object.keys(safe).length) receipt.usage = safe;
    if (safe.cost !== undefined || safe.total_cost !== undefined) receipt.cost = safe.cost ?? safe.total_cost;
  }
  if (receipt.cost === undefined && typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0) receipt.cost = raw.cost;
  return receipt;
}
export function createErrorTaskBroker(deps: ErrorTaskBrokerDependencies) {
  const flights = new Map<string, Flight>();
  const now = deps.now ?? Date.now;
  async function execute(request: ErrorTaskRequest, audio: MaiPcmAudio, key: string, flight: Flight, model: string,
    asrSettings: ExtensionSettings | null): Promise<ErrorTaskResult> {
    const publish = (phase: ErrorTaskProgress['phase']) => {
      flight.phase = phase;
      for (const listener of flight.listeners) {
        try { listener({ phase, elapsedMs: Math.max(0, now() - flight.startedAt), completed: 0, total: 1, providerStreaming: false }); }
        catch { /* Progress consumers cannot fail provider work. */ }
      }
    };
    const admitted = () => [...flight.subscribers].some(({ signal }) => !signal?.aborted);
    if (asrSettings) {
      if (!admitted()) throw new ErrorTaskError('cancelled', 'ASR alignment cancelled before dispatch.');
      const signal = AbortSignal.any([flight.controller.signal, AbortSignal.timeout(ERROR_TASK_PROVIDER_TIMEOUT_MS)]);
      const heartbeat = setInterval(() => {
        publish(flight.phase);
        void deps.keepAlive?.().catch(() => undefined);
      }, 5_000);
      try {
        return await transcribeErrorTaskClip({ request, audio, key, settings: asrSettings, signal,
          fetch: deps.fetch, transcribeLocal: deps.transcribeLocal, publish });
      } catch (error) {
        if (signal.aborted) throw new ErrorTaskError(flight.controller.signal.aborted ? 'cancelled' : 'provider-timeout',
          flight.controller.signal.aborted ? 'ASR alignment cancelled.' : 'ASR alignment timed out. No provider fallback was used.');
        throw error;
      } finally { clearInterval(heartbeat); }
    }
    publish('cache');
    if(D1_LOCAL_BUILD){
      const saved=await deps.store.get<ErrorTaskResult>(key);
      if(saved && 'draft' in saved && isErrorLabelDraft(saved.draft) && saved.receipt.model===D1_MODEL && saved.receipt.provider==='local')return saved;
      const body=buildErrorTaskDraftBody(request.comparison!,request.audio);
      flight.controller.signal.throwIfAborted();publish('waiting-local');
      const heartbeat=setInterval(()=>{publish('waiting-local');void deps.keepAlive?.().catch(()=>undefined);},5000);
      try{
        const reply=await requestD1({kind:'gold',id:request.identity.diffId,wav:request.audio.wavBase64,state:[body.state[0],body.state[2]],questions:body.questions},flight.controller.signal);
        const answers=Object.fromEntries(Object.entries(reply.choices??{}).map(([id,choice])=>[id,{type:'choice',choice}]));
        const result={draft:parseErrorTaskDraftResponse({answers}),receipt:{provider:'local' as const,model:D1_MODEL,cost:0}};
        flight.controller.signal.throwIfAborted();publish('persisting');await deps.store.set(key,result);return result;
      }catch(e){throw new ErrorTaskError('local-decision-failed',e instanceof Error?e.message:'Local D1 failed. Nothing was applied.');}
      finally{clearInterval(heartbeat);}
    }
    let record = await deps.store.get<Checkpoint>(key);
    if (record && record.status !== 'completed' && record.status !== 'not-dispatched') {
      if (record.status === 'rejected') throw new ErrorTaskError('provider-rejected', `The previous provider request was rejected (HTTP ${record.httpStatus}). No automatic paid retry is permitted.`);
      throw new ErrorTaskError('outcome-uncertain', 'A previous paid request has no durable result. Its outcome and charge are uncertain. Reconcile it before any new paid attempt.');
    }
    if (record?.status !== 'completed') {
      if (!admitted()) throw new ErrorTaskError('cancelled', 'Cancelled.');
      const settings = await deps.loadSettings();
      const secret = typeof settings.openRouterApiKey === 'string' ? settings.openRouterApiKey.trim() : '';
      if (!secret) throw new ErrorTaskError('missing-key', 'Add an OpenRouter API key in Gold Drafting settings first.');
      if (secret.length > 1024 || /[\s\u0000-\u001f\u007f]/u.test(secret)) throw new ErrorTaskError('invalid-key', 'Your OpenRouter API key looks invalid. Check it in settings.');
      const body = JSON.stringify(buildErrorTaskDraftBody(request.comparison!, request.audio));
      if (!admitted()) throw new ErrorTaskError('cancelled', 'Cancelled.');
      const pending: Extract<Checkpoint, { status: 'pending' | 'uncertain' | 'not-dispatched' }> = {
        status: 'pending', attemptId: crypto.randomUUID(), startedAt: now()
      };
      await deps.store.set(key, pending);
      if (!admitted()) {
        await deps.store.set(key, { ...pending, status: 'not-dispatched' });
        throw new ErrorTaskError('cancelled', 'Cancelled.');
      }
      publish('waiting-provider');
      // Once dispatched, cancellation detaches consumers, not the paid request.
      // Drain is bounded to 240 seconds including body read; no tokens are streamed.
      const timeout = AbortSignal.timeout(ERROR_TASK_PROVIDER_TIMEOUT_MS);
      const heartbeat = setInterval(() => {
        publish(flight.phase);
        void deps.keepAlive?.().catch(() => undefined);
      }, 5_000);
      try {
        let response: Response;
        try {
          response = await deps.fetch('https://openrouter.ai/api/alpha/decisions', {
            method: 'POST', headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', 'Content-Type': 'application/json' },
            body, signal: timeout, redirect: 'error'
          });
        } catch {
          await deps.store.set(key, { ...pending, status: 'uncertain' });
          throw new ErrorTaskError('outcome-uncertain', 'Couldn’t reach the AI service. You may still be charged. Try again if needed.');
        }
        if (!response.ok) {
          // 5xx can occur after a paid provider call, so never erase uncertainty.
          await deps.store.set(key, response.status >= 500 ? { ...pending, status: 'uncertain' } : { ...pending, status: 'rejected', httpStatus: response.status });
          throw new ErrorTaskError(response.status >= 500 ? 'outcome-uncertain' : 'provider-rejected', `OpenRouter rejected the request (HTTP ${response.status}). No fallback or automatic paid retry was made.`);
        }
        const providerRequestId = response.headers.get('x-request-id');
        if (providerRequestId && /^[A-Za-z0-9_.:-]{1,256}$/u.test(providerRequestId) && !providerRequestId.includes(secret) && !providerRequestId.startsWith('sk-')) {
          pending.providerRequestId = providerRequestId;
          await deps.store.set(key, pending);
        }
        let payload: unknown;
        try { payload = await response.json(); }
        catch {
          await deps.store.set(key, { ...pending, status: 'uncertain' });
          throw new ErrorTaskError('outcome-uncertain', 'The AI service sent an unreadable reply. You may still be charged. Try again if needed.');
        }
        publish('persisting');
        const unsafeOutput = JSON.stringify(payload).includes(secret);
        record = { status: 'completed', attemptId: pending.attemptId, startedAt: pending.startedAt,
          providerRequestId: pending.providerRequestId, payload: unsafeOutput ? null : payload,
          receipt: providerReceipt(payload, model, secret), unsafeOutput };
        if (!record.receipt.id && pending.providerRequestId) record.receipt.id = pending.providerRequestId;
        // Store the paid native response BEFORE response/model/timing adaptation.
        await deps.store.set(key, record);
      } finally { clearInterval(heartbeat); }
    }
    publish('adapting');
    if (!record || record.status !== 'completed') throw new ErrorTaskError('cache-unavailable', 'No durable provider result is available.');
    // Safety rejection is durable too: a cache hit must never release an echoed credential.
    if (record.unsafeOutput) throw new ErrorTaskError('invalid-provider-response', 'The AI reply was unsafe and was discarded.');
    const payload = record.payload;
    const expectedModel = model;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || 'error' in payload ||
        ('model' in payload && payload.model !== expectedModel &&
          !(typeof payload.model === 'string' && payload.model.startsWith(`${expectedModel}-`)))) {
      throw new ErrorTaskError('invalid-provider-response', 'The AI service sent an unexpected reply.');
    }
    return { draft: parseErrorTaskDraftResponse(payload), receipt: record.receipt };
  }
  async function handle(request: ErrorTaskRequest, sender: chrome.runtime.MessageSender | undefined,
    options: { signal?: AbortSignal; onProgress?: (progress: ErrorTaskProgress) => void } = {}): Promise<ErrorTaskResult> {
    try {
      assertErrorTaskSender(sender, deps.extensionId, deps.contentMatches);
      if (!isErrorTaskRequest(request)) throw new ErrorTaskError('invalid-request', 'Invalid error-task identity, audio, or comparison.');
      if (options.signal?.aborted) throw new ErrorTaskError('cancelled', 'Cancelled.');
      options.onProgress?.({ phase: 'validating', elapsedMs: 0, completed: 0, total: 1, providerStreaming: false });
      const asrSettings = request.operation === 'align' ? snapshotErrorTaskAsrSettings(await deps.loadSettings()) : null;
      if(D1_LOCAL_BUILD && asrSettings && asrSettings.executionLocation!=='local')throw new ErrorTaskError('local-asr-required','Local decisions require Run on: This PC for alignment. No audio was uploaded.');
      const audio = await validateErrorTaskWav(request.audio);
      const decisionSchema = request.operation === 'draft'
        ? buildErrorTaskDraftBody(request.comparison!, { ...request.audio, wavBase64: '' }) : null;
      const model = decisionSchema ? (D1_LOCAL_BUILD ? D1_MODEL : decisionSchema.model) : (asrSettings!.executionLocation === 'local' ? ERROR_TASK_LOCAL_MODEL : 'remote-e2e');
      const schema = request.operation === 'align' ? 'error-task-asr-v1' : D1_LOCAL_BUILD?'error-task-d1-tiles-v1':SCHEMA_VERSION;
      const signature = JSON.stringify([schema, decisionSchema, model,
        ...(asrSettings ? [asrSettings.executionLocation, asrSettings.l0CustomBaseUrl, asrSettings.remoteInferenceApiKey] : []),
        request.identity.reviewActionId, request.identity.diffId,
        request.identity.annotationId, request.identity.trackId, audio.pcmSha256, audio.sampleRate, audio.channels,
        request.audio.startSeconds, request.audio.endSeconds, request.comparison ? [request.comparison.language,
          request.comparison.humanText, request.comparison.humanSpanStart, request.comparison.humanSpanEnd,
          request.comparison.machineText, request.comparison.machineSpanStart, request.comparison.machineSpanEnd,
          ...(request.operation === 'draft' ? [request.comparison.styleGuide!.projectId, request.comparison.styleGuide!.id,
            request.comparison.styleGuide!.version, request.comparison.styleGuide!.createdAt] : [])] : null]);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
      const key = `${schema}:${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      if (options.signal?.aborted) throw new ErrorTaskError('cancelled', 'Cancelled.');
      let flight = flights.get(key);
      if (!flight || flight.controller.signal.aborted) {
        // Queue execution one microtask later so the first subscriber is admitted.
        const deferred = Promise.withResolvers<ErrorTaskResult>();
        flight = { promise: deferred.promise, listeners: new Set(), subscribers: new Set(), controller: new AbortController(),
          phase: 'cache', startedAt: now() };
        const current = flight;
        const remove = () => { if (flights.get(key) === current) flights.delete(key); };
        void Promise.resolve().then(() => execute(request, audio, key, current, model, asrSettings)).then(
          (result) => { remove(); deferred.resolve(result); },
          (error: unknown) => { remove(); deferred.reject(error); }
        );
        flights.set(key, flight);
      }
      const subscriber = { signal: options.signal };
      flight.subscribers.add(subscriber);
      if (options.onProgress) {
        flight.listeners.add(options.onProgress);
        try { options.onProgress({ phase: flight.phase, elapsedMs: Math.max(0, now() - flight.startedAt),
          completed: 0, total: 1, providerStreaming: false }); } catch { /* Progress consumers cannot fail provider work. */ }
      }
      const cancelled = Promise.withResolvers<never>();
      const abort = () => {
        if ((D1_LOCAL_BUILD||request.operation === 'align') && ![...flight.subscribers].some(({ signal }) => !signal?.aborted)) flight.controller.abort();
        cancelled.reject(new ErrorTaskError('cancelled', D1_LOCAL_BUILD?'Local inference cancelled.':request.operation === 'align'
          ? 'ASR alignment cancelled.' : 'Request cancelled; a dispatched paid result will be retained but not applied.'));
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      try {
        const result = await Promise.race([flight.promise, cancelled.promise]);
        if (options.signal?.aborted) throw new ErrorTaskError('cancelled', 'Cancelled. Nothing was applied.');
        return result;
      } finally {
        flight.subscribers.delete(subscriber);
        options.signal?.removeEventListener('abort', abort);
        if (options.onProgress) flight.listeners.delete(options.onProgress);
        if ((D1_LOCAL_BUILD||request.operation === 'align') && ![...flight.subscribers].some(({ signal }) => !signal?.aborted)) flight.controller.abort();
      }
    } catch (error) {
      if (error instanceof ErrorTaskError) throw error;
      throw new ErrorTaskError('cache-unavailable', 'Error-task settings or durable storage are unavailable. No fallback or automatic paid retry was made.');
    }
  }
  function connect(port: chrome.runtime.Port): void {
    if (port.name !== ERROR_TASK_PORT_NAME) return;
    try { assertErrorTaskSender(port.sender, deps.extensionId, deps.contentMatches); } catch { port.disconnect(); return; }
    let active = false;
    let closed = false;
    let requestId = '';
    const controller = new AbortController();
    const post = (message: ErrorTaskResponseEnvelope) => {
      if (closed || controller.signal.aborted) return;
      try { port.postMessage(message); } catch { closed = true; controller.abort(); }
    };
    const disconnect = () => {
      closed = true;
      controller.abort();
      port.onMessage.removeListener(onMessage);
      port.onDisconnect.removeListener(disconnect);
    };
    const onMessage = (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'cancel' &&
          'version' in message && message.version === 1 && 'requestId' in message && message.requestId === requestId) {
        controller.abort(); return;
      }
      if (active || !isErrorTaskRequestEnvelope(message)) { disconnect(); try { port.disconnect(); } catch { /* Closed. */ } return; }
      active = true;
      requestId = message.requestId;
      void handle(message.request, port.sender, { signal: controller.signal,
        onProgress: (progress) => post({ type: 'progress', version: 1, requestId, progress })
      }).then((result) => post({ type: 'result', version: 1, requestId, result }), (error: ErrorTaskError) =>
        post({ type: 'error', version: 1, requestId, error: { code: error.code, message: error.message } }));
    };
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(disconnect);
  }
  return { handle, connect };
}
const runtime = globalThis.chrome?.runtime;
if (runtime?.onConnect?.addListener) {
  const localClient = createLocalModelClient(sendLocalModelFromBackground);
  const broker = createErrorTaskBroker({ extensionId: runtime.id, loadSettings,
    contentMatches: runtime.getManifest().content_scripts?.flatMap(script => script.matches ?? []) ?? [],
    fetch: globalThis.fetch.bind(globalThis), store: createMaiResultStore(), keepAlive: () => runtime.getPlatformInfo(),
    transcribeLocal: (audio, signal) => localClient.testLocalModelSample(audio, { maxDurationSeconds: 10, signal }) });
  runtime.onConnect.addListener(broker.connect);
}
