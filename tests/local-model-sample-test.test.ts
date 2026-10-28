import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalModelClient, LocalModelBridgeError } from '../src/core/local-model-client';
import { createLocalModelOffscreenBridge } from '../src/background/local-model-offscreen';
import { createLocalModelHost } from '../src/offscreen/local-model-host';
import {
  LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
  LOCAL_MODEL_OFFSCREEN_VERSION,
  isLocalModelOffscreenRequest,
  isLocalModelOffscreenResponse,
  type LocalModelOffscreenRequest,
  type LocalModelSampleTestRequest,
  type LocalModelSampleTestResult
} from '../src/core/local-model-offscreen-protocol';

const result: LocalModelSampleTestResult = {
  text: 'Sample transcript.', durationSeconds: 1,
  tokens: [{ text: 'Sample', startSeconds: 0, endSeconds: 1 }]
};

function sampleRequest(): LocalModelSampleTestRequest {
  return {
    type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
    target: 'background', operation: 'sampleTest', requestId: 'sample-test',
    audioTrack: { trackId: 'test', source: 'selected-test', audioTransferId: 'sample-audio', mimeType: 'audio/wav' },
    maxDurationSeconds: 15
  };
}

test('sample test uses background/offscreen upload ownership and explicitly admits an untested bundle', async () => {
  const bytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3]);
  const requests: LocalModelOffscreenRequest[] = [];
  let transcriptions = 0;
  const host = createLocalModelHost(async () => { throw new Error('Sample test must not load the task timing cache.'); }, {
    transcribeSample: async (blob, options) => {
      transcriptions += 1;
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
      assert.equal(blob.type, 'audio/wav');
      assert.equal(options?.maxDurationSeconds, 15);
      assert.equal(options?.signal?.aborted, false);
      return result;
    }
  });
  let documentExists = false;
  let creations = 0;
  const bridge = createLocalModelOffscreenBridge({
    hasDocument: async () => documentExists,
    createDocument: async () => { documentExists = true; creations += 1; },
    closeDocument: async () => { documentExists = false; },
    workersReason: 'WORKERS' as chrome.offscreen.Reason,
    sendMessage: async message => {
      assert.equal(message.target, 'offscreen');
      assert.ok(isLocalModelOffscreenRequest(message, 'offscreen'));
      return host.handleRequest(JSON.parse(JSON.stringify(message)));
    }
  });
  const client = createLocalModelClient(async message => {
    requests.push(message);
    assert.ok(isLocalModelOffscreenRequest(message, 'background'));
    return bridge.handleRequest(message);
  });

  assert.deepEqual(await client.testLocalModelSample(new Blob([bytes], { type: 'audio/wav' }), { maxDurationSeconds: 15 }), result);
  assert.equal(transcriptions, 1);
  assert.equal(creations, 1);
  assert.deepEqual(requests.map(message => message.operation), ['upload', 'sampleTest', 'release']);
  const sample = requests.find((message): message is LocalModelSampleTestRequest => message.operation === 'sampleTest')!;
  assert.equal('blob' in sample.audioTrack, false);
  const replay = await host.handleRequest(sample);
  assert.equal(replay.ok, false, 'The host consumes sample audio after completing inference.');
  assert.equal(transcriptions, 1);
});

test('failed sample inference releases its uploaded audio and retains the original failure', async () => {
  const requests: LocalModelOffscreenRequest[] = [];
  const host = createLocalModelHost(undefined, {
    transcribeSample: async () => { throw new Error('hardware proof failed'); }
  });
  const client = createLocalModelClient(async message => {
    requests.push(message);
    return host.handleRequest(message);
  });
  await assert.rejects(client.testLocalModelSample(new Blob(['speech'], { type: 'audio/wav' }), { maxDurationSeconds: 15 }),
    (error: unknown) => error instanceof LocalModelBridgeError && error.code === 'inference-failed' && /hardware proof failed/.test(error.message));
  assert.deepEqual(requests.map(message => message.operation), ['upload', 'sampleTest', 'release']);
  const sample = requests.find((message): message is LocalModelSampleTestRequest => message.operation === 'sampleTest')!;
  const replay = await host.handleRequest(sample);
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.error.code, 'invalid-request');
});

test('error ASR cancellation releases audio and aborts the executing sample without returning a stale result', async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const drain = Promise.withResolvers<void>();
  const host = createLocalModelHost(undefined, {
    transcribeSample: async (_blob, options) => {
      started.resolve(options!.signal!);
      await drain.promise;
      return result;
    }
  });
  const client = createLocalModelClient(message => host.handleRequest(message));
  const controller = new AbortController();
  const pending = client.testLocalModelSample(new Blob(['speech']), { maxDurationSeconds: 10, signal: controller.signal });
  const signal = await started.promise;
  const rejected = assert.rejects(pending, /abort/i);
  controller.abort();
  assert.equal(signal.aborted, true);
  drain.resolve();
  await rejected;
});

test('cancelled error ASR starts no upload or queued inference', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const client = createLocalModelClient(async () => { calls++; });
  await assert.rejects(client.testLocalModelSample(new Blob(['speech']), { maxDurationSeconds: 10, signal: controller.signal }), /abort/i);
  assert.equal(calls, 0);
});

test('sample requests and responses reject unbounded duration, extra audio ownership and malformed results', async () => {
  const request = sampleRequest();
  assert.ok(isLocalModelOffscreenRequest(request));
  for (const maxDurationSeconds of [0, -1, 16, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isLocalModelOffscreenRequest({ ...request, maxDurationSeconds }), false);
  }
  assert.equal(isLocalModelOffscreenRequest({ ...request, audioTrack: { ...request.audioTrack, originalAudioTransferId: 'other', originalMimeType: 'audio/wav', originalSource: 'other' } }), false);
  const response = { type: request.type, version: request.version, requestId: request.requestId, operation: request.operation, ok: true, result };
  assert.ok(isLocalModelOffscreenResponse(response, request));
  assert.equal(isLocalModelOffscreenResponse({ ...response, result: { ...result, durationSeconds: 16 } }, request), false);
  assert.equal(isLocalModelOffscreenResponse({ ...response, result: { ...result, tokens: [{ text: 'invalid', startSeconds: 2, endSeconds: 1 }] } }, request), false);
  assert.equal(isLocalModelOffscreenResponse({ ...response, requestId: 'stale' }, request), false);
  let messages = 0;
  const client = createLocalModelClient(async () => { messages += 1; });
  await assert.rejects(client.testLocalModelSample(new Blob(['speech']), { maxDurationSeconds: 16 }), /at most 15 seconds/);
  assert.equal(messages, 0);
});
