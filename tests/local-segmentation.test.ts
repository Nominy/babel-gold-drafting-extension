import test from 'node:test';
import assert from 'node:assert/strict';
import { buildActivityRows, segmentSamplesByActivity } from '../src/core/local-audio-segmentation';
import { buildSegmentWindows } from '../src/core/c-denoise-runtime';
import { shouldRunGoldLlmAfterL0 } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { __localModelRuntimeTesting as runtime } from '../src/core/local-model-runtime';

const rate = 16_000;
function waveform(seconds: number, active: Array<[number, number]>): Float32Array {
  const samples = new Float32Array(seconds * rate);
  for (const [start, end] of active) samples.fill(0.2, start * rate, end * rate);
  return samples;
}

test('audio rows retain a long thought across word-count, duration and short-pause cuts', () => {
  const words = Array.from({ length: 80 }, (_, index) => ({ text: `w${index}`, startSeconds: index * 0.3, endSeconds: index * 0.3 + 0.15 }));
  const audio = waveform(25, [[0, 10], [10.9, 24]]);
  assert.equal(segmentSamplesByActivity(audio).length, 1);
  const rows = buildActivityRows(words, audio);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].wordStart, rows[0].wordEnd], [0, 80]);
});

test('a real audio pause separates rows with the original activity boundaries', () => {
  const words = [
    { text: 'один', startSeconds: 0.5, endSeconds: 1 },
    { text: 'тихо', startSeconds: 1.1, endSeconds: 1.2 },
    { text: 'два', startSeconds: 4, endSeconds: 4.5 }
  ];
  const rows = buildActivityRows(words, waveform(6, [[0.4, 1.4], [3.8, 5]]));
  assert.deepEqual(rows.map(row => [row.wordStart, row.wordEnd]), [[0, 2], [2, 3]]);
  assert.ok(rows[0].endSample <= rows[1].startSample);
  assert.deepEqual(rows.map(row => [row.startSample / rate, row.endSample / rate]), [[0.4, 1.4], [3.8, 5]]);
  assert.throws(() => buildActivityRows(words, new Float32Array(6 * rate)), /outside audio activity/);
});

test('words spanning silence cannot extend or join detected speech regions', () => {
  assert.throws(() => buildActivityRows([
    { text: 'один', startSeconds: 0.5, endSeconds: 1 },
    { text: 'да', startSeconds: 3, endSeconds: 8.5 }
  ], waveform(10, [[0.4, 1.4], [8, 9]])), /inside their audio activity/);
});

test('ASR runs inside speech regions and keeps a long silence outside both rows', async () => {
  const audio = waveform(10, [[0.4, 1.4], [8, 9]]), calls: Array<[number, number]> = [];
  const result = await runtime.recognizeActivitySegments(audio, segmentSamplesByActivity(audio), async (chunk, start) => {
    calls.push([start / rate, chunk.length / rate]);
    return { durationSeconds: chunk.length / rate, tokens: [{ text: 'да', startSeconds: 0.1, endSeconds: 0.5 }] };
  });
  assert.deepEqual(calls, [[0.4, 1], [8, 1]]);
  assert.deepEqual(result.ranges.map(row => [row.startSample / rate, row.endSample / rate]), [[0.4, 1.4], [8, 9]]);
  assert.deepEqual(result.tokens.map(word => word.text), ['да', 'да']);
  assert.equal(result.tokens[1].startSeconds, 8.1);
});

test('activity boundaries follow the audio clock through the afftdn denoiser', () => {
  for (const sourceRate of [44_100, 48_000]) {
    let seed = 1;
    const samples = new Float32Array(4 * sourceRate);
    for (let index = 0; index < samples.length; index += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      const speech = index >= sourceRate && index < 2 * sourceRate;
      samples[index] = (speech ? 0.4 : 0.002) * (seed / 2 ** 31 - 0.5);
    }
    const [segment] = segmentSamplesByActivity(runtime.activityPcm(samples, sourceRate, 4 * rate));
    // One 10 ms activity frame of tolerance; the uncompensated denoiser put both edges 25 ms late.
    assert.ok(Math.abs(segment.startSample - rate) <= rate / 100, `${sourceRate} Hz start ${segment.startSample / rate} s`);
    assert.ok(Math.abs(segment.endSample - 2 * rate) <= rate / 100, `${sourceRate} Hz end ${segment.endSample / rate} s`);
  }
});

test('punctuation owns a complete fitting segment in a single joint pass', () => {
  const windows = buildSegmentWindows([{ wordStart: 0, wordEnd: 80 }], Array(80).fill(3));
  assert.deepEqual(windows, [{ left: 0, coreLeft: 0, coreRight: 80, right: 80 }]);
});

test('long segments have overlapping punctuation context with complete unique word ownership', () => {
  const costs = Array(200).fill(3);
  const windows = buildSegmentWindows([{ wordStart: 0, wordEnd: 200 }], costs);
  assert.equal(windows[0].coreLeft, 0);
  assert.equal(windows.at(-1)!.coreRight, 200);
  windows.forEach((window, index) => {
    assert.ok((window.right - window.left) * 3 + 2 <= 256);
    if (index) {
      assert.equal(window.coreLeft, windows[index - 1].coreRight);
      assert.ok(window.left < window.coreLeft);
      assert.ok(window.left < windows[index - 1].right);
    }
  });
  assert.throws(() => buildSegmentWindows([{ wordStart: 1, wordEnd: 2 }], [3, 3]), /exactly once/);
});

test('only intentional Advanced drafting can run Gold LLM rewriting', () => {
  for (const mode of ['local', 'simple'] as const) {
    for (const openRouterApiKey of ['', 'key']) {
      for (const l0DontRunLlm of [false, true]) {
        assert.equal(shouldRunGoldLlmAfterL0({ ...DEFAULT_SETTINGS, mode, openRouterApiKey, l0DontRunLlm }), false);
      }
    }
  }
  for (const localModelsEnabled of [false, true]) {
    assert.equal(shouldRunGoldLlmAfterL0({ ...DEFAULT_SETTINGS, mode: 'advanced', localModelsEnabled, l0DontRunLlm: false }), true);
    assert.equal(shouldRunGoldLlmAfterL0({ ...DEFAULT_SETTINGS, mode: 'advanced', localModelsEnabled, l0DontRunLlm: true }), false);
  }
});
