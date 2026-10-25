import test from 'node:test';
import assert from 'node:assert/strict';
import { interpolatedPercentile, segmentSamplesByActivity } from '../src/core/local-audio-segmentation';
import { shouldRunGoldLlmAfterL0 } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { __localModelRuntimeTesting as runtime } from '../src/core/local-model-runtime';

const rate = 16_000;
function waveform(seconds: number, active: Array<[number, number]>): Float32Array {
  const samples = new Float32Array(seconds * rate);
  for (const [start, end] of active) samples.fill(0.2, start * rate, end * rate);
  return samples;
}

test('a long thought with a short pause stays one segment and is cut into <=24 s graph calls', () => {
  const audio = waveform(31, [[0, 14], [14.9, 30]]);
  const segments = segmentSamplesByActivity(audio);
  assert.equal(segments.length, 1);
  const plans = runtime.planChunks(audio, segments);
  assert.ok(plans.length >= 2);
  assert.ok(plans.every(plan => plan.segmentIndex === 0 && plan.endSample - plan.startSample <= 24 * rate));
  assert.equal(plans[0].startSample, segments[0].startSample);
  assert.equal(plans.at(-1)!.endSample, segments[0].endSample);
  plans.slice(1).forEach((plan, index) => assert.equal(plan.startSample, plans[index].endSample));
});

test('a real audio pause separates segments; graph calls stay inside speech regions on absolute samples', () => {
  const audio = waveform(10, [[0.4, 1.4], [8, 9]]);
  const segments = segmentSamplesByActivity(audio);
  assert.deepEqual(segments.map(segment => [segment.startSample / rate, segment.endSample / rate]), [[0.4, 1.4], [8, 9]]);
  assert.deepEqual(runtime.planChunks(audio, segments).map(plan => [plan.segmentIndex, plan.startSample / rate, plan.endSample / rate]),
    [[0, 0.4, 1.4], [1, 8, 9]]);
  assert.deepEqual(runtime.planChunks(new Float32Array(6 * rate), []), []);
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

test('percentile selection equals the prior sorted interpolation without mutating energies', () => {
  let seed = 47;
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let trial = 0; trial < 300; trial++) {
    const values = Float64Array.from({ length: 1 + Math.floor(next() * 700) }, () => {
      const special = [NaN, -Infinity, Infinity, -0, 0, -60, -36];
      return next() < 0.3 ? special[Math.floor(next() * special.length)] : next() * 100 - 100;
    });
    const before = values.slice(), sorted = values.slice().sort();
    for (const fraction of [0, 0.2, 0.5, 1, next()]) {
      const position = (values.length - 1) * fraction, weight = position - Math.floor(position);
      const expected = sorted[Math.floor(position)] * (1 - weight) + sorted[Math.ceil(position)] * weight;
      assert.ok(Object.is(interpolatedPercentile(values, fraction), expected), `trial ${trial}, percentile ${fraction}`);
    }
    assert.deepEqual(values, before);
  }
});
