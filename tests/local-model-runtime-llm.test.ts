import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localInference } from '../src/core/inference-host';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import { assembleLane, createE2EModel, hydrateE2ETiming, llmRowChunk, llmRowText, renderTimingRows,
  type LaneScores } from '@nominy/babel-inference-core/e2e-record';
import { LocalTimingUnavailableError } from '@nominy/babel-inference-core/errors';
import { float32ToFloat16 } from '@nominy/babel-inference-core/audio-dsp';
import { createE2ETargetEncoder } from '@nominy/babel-inference-core/e2e-encode';
import { rowDecodeWindow, rowFrameSpan } from '@nominy/babel-inference-core/e2e-shared';
import { alignE2ELiteral, e2eLiteralRow, e2eLiteralUnitTargets } from '@nominy/babel-inference-core/e2e-literal';
import type { E2ETextResources } from '@nominy/babel-inference-core/e2e-numerals';
import type { L0LlmChunk, L0TimingResponse } from '@nominy/babel-inference-core/contracts';

// The runtime's task caches (resolveCachedTask) over record hydration/rendering, which live in core e2e-record.
const runtime = { ...localInference.testing, renderTimingRows };
const coreFixture = (name: string) => new URL(import.meta.resolve(`@nominy/babel-inference-core/test-fixtures/${name}`));
// LLM lanes (pipeline shared-encoder-learned-rows-llm-v1): verbatim LLM row text, units force-aligned on cached CTC frames.
Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: '5'.repeat(64), __BABEL_APPLICATION_SOURCE_SHA256__: '6'.repeat(64) });
const RATE = 16_000, STRIDE = 640, BUNDLE = 'declared-unit-model-bundle', DECLARATION_SHA256 = '7'.repeat(64);
const INPUT_AUDIO = { decoder: 'native-wav' as const, decodedSampleRate: RATE, exactNativeRate: true };
const document = JSON.parse(readFileSync(coreFixture('e2e-encode/ctc-targets.json'), 'utf8'));
const fixture = JSON.parse(readFileSync(coreFixture('e2e/e2e-tag.json'), 'utf8'));
// The LLM bundle's CTC head: the current vocabulary (atomic `--`/`...`, quote class) and no angle head.
const sidecar = { ...fixture, specialTokens: document.specialTokens, blankId: document.blankId, numClasses: document.numClasses,
  angleClasses: document.angleClasses, thresholds: Object.fromEntries(document.angleClasses.map((tag: string) => [tag, 0.5])),
  geometry: { sample_rate: RATE, frame_stride_samples: STRIDE } };
const targets = createE2ETargetEncoder(document);
const model = { ...createE2EModel(sidecar), audioEmbeddings: true, targets };
const V = model.config.vocabularySize, BLANK = model.config.blankId;
const resources: E2ETextResources = { numeralValues: {}, casefold: {}, morphology: { lookup: () => ({ lemma: '', yoForms: [], dateWord: false }) } };

/** CTC log-probs where each target id wins one frame, then one blank frame, after `lead` blank frames. */
function scoresFor(ids: readonly number[], lead: number, frames: number): Float32Array {
  const scores = new Float32Array(frames * V).fill(-30);
  for (let frame = 0; frame < frames; frame++) scores[frame * V + BLANK] = 0;
  ids.forEach((id, index) => {
    const frame = lead + 2 * index;
    scores[frame * V + BLANK] = -30;
    scores[frame * V + id] = 0;
  });
  return scores;
}

/** One LLM row decoded on a window starting `lead` frames before the row. */
function llmChunk(text: string, segment: { startSample: number; endSample: number }, lead = 4): L0LlmChunk & { segmentIndex: number } {
  const row = e2eLiteralRow(text, document), unitTargets = e2eLiteralUnitTargets(targets, row, resources);
  const frames = Math.ceil((segment.endSample - segment.startSample) / STRIDE) + lead;
  const aligned = alignE2ELiteral(scoresFor(unitTargets.ids.flat(), lead + 2, frames), frames, V, BLANK, unitTargets.ids, [lead, frames]);
  return { segmentIndex: -1, ...segment, frameOriginSample: segment.startSample - lead * STRIDE, frames, text, alignment: aligned.alignment,
    approximateUnits: unitTargets.approximate, pieces: [{ ...segment, generatedTokens: 40, stoppedBy: 'stop' }],
    units: row.units.map((unit, index) => ({ text: unit.surface, startFrame: aligned.frames[index]![0], endFrame: aligned.frames[index]![1] })) };
}

const TEXTS = [
  'и от этого у тебя сразу другое настроение. В этой стране, я так понимаю, там только 1 {СКАЗ: одна} погода, и отсутствие <смех-в-речи>солнца.</смех-в-речи> Ам, а как ты вот--',
  '[смешок]',
  'Да, <иностранная-речь="EN">drago fruit</иностранная-речь> как, энרגетикам "Зачем?"',
];

async function llmTiming(texts: readonly string[] = TEXTS) {
  const segments = [[1, 9], [10, 11], [12, 16], [17, 18]].map(([start, end]) => ({ startSample: start * RATE, endSample: end * RATE }));
  const chunks = texts.map((text, index) => ({ ...llmChunk(text, segments[index]!), segmentIndex: index }));
  const lane = await assembleLane('task', 'A', 'a'.repeat(64), segments, chunks, model, runtime.recordProvenance(BUNDLE, '5'.repeat(64)), INPUT_AUDIO,
    { decodeConfigSha256: DECLARATION_SHA256 });
  const timing: L0TimingResponse = { taskId: 'task', tracks: [lane.track], summary: {}, models: { release: INFERENCE_RELEASE.id } };
  return { timing, lanes: new Map([['A', lane.cached]]), chunks };
}

test('contract C-LEASE-1: a render-only lease replaces a different cached draft text of its task instead of failing', async () => {
  const cache = new Map(), hydrate = async (record: L0TimingResponse) => hydrateE2ETiming(record, model);
  // This worker already holds draft text of the task (its own earlier draft-text lease or pass).
  const earlier = await llmTiming();
  await runtime.resolveCachedTask(cache, 'task', BUNDLE, earlier.timing, hydrate);
  // The render-only lease carries another volunteer's draft text of the same task.
  const texts = ['Совсем другой текст первой строки.', '[смешок]', 'И другой ответ.'];
  const leased = JSON.parse(JSON.stringify((await llmTiming(texts)).timing)) as L0TimingResponse;
  const cached = await runtime.resolveCachedTask(cache, 'task', BUNDLE, leased, hydrate);
  assert.equal(cached.timing, leased);
  assert.deepEqual(runtime.renderTimingRows(cached.timing, cached.lanes, model).rows.map(item => item.text), texts);
  assert.equal(await runtime.resolveCachedTask(cache, 'task', BUNDLE, undefined, hydrate), cached, 'later renders use the replacement');
  // A supplied record also replaces an entry hydrated under an older bundle.
  assert.equal((await runtime.resolveCachedTask(cache, 'task', 'newer-bundle', leased, hydrate)).identity, 'newer-bundle');
  // Without a supplied record, a missing or older-bundle entry still fails.
  await assert.rejects(runtime.resolveCachedTask(cache, 'task', 'third-bundle', undefined, hydrate), LocalTimingUnavailableError);
  await assert.rejects(runtime.resolveCachedTask(new Map(), 'task', BUNDLE, undefined, hydrate), LocalTimingUnavailableError);
});

test('contract C-TEXT-2: a runaway LLM row is drafted from its CTC text and counted; other rows keep the decoder text under the ё rule and numeral consistency', async () => {
  // One learned row where the CTC head hears nine words.
  const heard = 'и там не- неохота искать в пдфе [смешок] 3 {СКАЗ: три} раза.';
  const frames = 400, row = { startSample: 0, endSample: frames * STRIDE }, window = rowDecodeWindow(row, frames)!;
  const ids = e2eLiteralUnitTargets(targets, e2eLiteralRow(heard, document), resources).ids.flat();
  const own: LaneScores = { frames, logProbs: Uint16Array.from(scoresFor(ids, 4, frames), float32ToFloat16), angleLogits: null };
  const diagnostic = { ctcFallbackRows: 0 };
  /** The draft row the user gets for the decoder's `decoded` text: stored text -> LLM record -> rendered row. */
  const draftRow = async (decoded: string) => {
    const text = llmRowText(decoded, own, row, 0, window, model, resources, diagnostic);
    const chunk = llmRowChunk(0, window, rowFrameSpan(row, frames), own.logProbs, text,
      [{ ...row, generatedTokens: 240, stoppedBy: 'length' }], model, resources);
    const lane = await assembleLane('task', 'A', 'a'.repeat(64), [row], [chunk], model, runtime.recordProvenance(BUNDLE, '5'.repeat(64)),
      INPUT_AUDIO, { decodeConfigSha256: DECLARATION_SHA256 });
    const timing: L0TimingResponse = { taskId: 'task', tracks: [lane.track], summary: {}, models: { release: INFERENCE_RELEASE.id } };
    return runtime.renderTimingRows(timing, new Map([['A', lane.cached]]), model).rows[0]!.text;
  };
  // 16 words against 9 CTC words (the limit is 1.2 x 9 + 4 = 14.8): a loop. The row shows the CTC text and is counted.
  assert.equal(await draftRow(`и там не- ${'неохота '.repeat(12)}раза.`), heard);
  assert.equal(diagnostic.ctcFallbackRows, 1);
  // 14 words stay the decoder's text: no CTC polish (the repeated word and `--` are kept), only unnecessary ё becomes е.
  assert.equal(await draftRow('Ещё раз, и там всё-таки не-- неохота её её искать в пдфе [смешок] три раза,ёлки.'),
    'Ещё раз, и там всё-таки не-- неохота ее ее искать в пдфе [смешок] три раза,елки.');
  assert.equal(diagnostic.ctcFallbackRows, 1);
  // Numeral consistency: the digits beside a СКАЗ tag are what its words say; untagged numerals and tags stay as decoded.
  const lemmas: Record<string, string> = { девятого: 'девятый', первая: 'первый', три: 'три' };
  const numerals: E2ETextResources = { casefold: {}, morphology: { lookup: word => ({ lemma: lemmas[word] ?? '', yoForms: [], dateWord: false }) },
    numeralValues: { девятый: { value: 9, kind: 'ordinal' }, первый: { value: 1, kind: 'ordinal' }, три: { value: 3, kind: 'unit' } } };
  assert.equal(llmRowText('Часов в 1:30 {СКАЗ: полдевятого} и 1 {СКАЗ: первая} смена, три раза, 3 {СКАЗ: три} дня, 7:00 утра.', own, row, 0, window, model, numerals, diagnostic),
    'Часов в 8:30 {СКАЗ: полдевятого} и 1-я {СКАЗ: первая} смена, три раза, 3 {СКАЗ: три} дня, 7:00 утра.');
  assert.equal(diagnostic.ctcFallbackRows, 1);
});
