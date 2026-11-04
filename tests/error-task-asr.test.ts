import test from 'node:test';
import assert from 'node:assert/strict';
import { createErrorTaskBroker, type ErrorTaskBrokerDependencies } from '../src/background/error-task-broker';
import { ERROR_TASK_LOCAL_MODEL } from '../src/background/error-task-asr';
import { ErrorTaskError, type ErrorTaskRequest, type ErrorTaskProgress } from '../src/core/error-task-protocol';
import { DEFAULT_SETTINGS, PUBLIC_L0_BASE_URL } from '../src/core/settings';
import type { LocalTranscriptResult } from '@nominy/babel-inference-runtime/types';
import type { ExtensionSettings } from '../src/core/types';
import type { L0TimingResponse } from '@nominy/babel-inference-core/contracts';
import { capability, capabilityResponse, remoteModels } from './remote-inference-fixtures';

const sender = { id: 'gold-extension', url: 'https://dashboard.babel.audio/tasks/1', origin: 'https://dashboard.babel.audio',
  frameId: 0, tab: { id: 1 } } as chrome.runtime.MessageSender;
const words = [{ text: 'Да.', startSeconds: 0.1, endSeconds: 0.6 }];
function localResult(): LocalTranscriptResult { return { text: 'Да.', durationSeconds: 1, tokens: structuredClone(words) }; }
function wav() {
  const bytes = new Uint8Array(44 + 32_000), view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index);
  }
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, 32000, true);
  bytes[44] = 23;
  return bytes;
}
function input(): ErrorTaskRequest {
  return { operation: 'align', identity: { reviewActionId: 'review-1', diffId: 'diff-1', annotationId: 'annotation-1', trackId: 'speaker-1' },
    audio: { wavBase64: Buffer.from(wav()).toString('base64'), startSeconds: 20, endSeconds: 21 },
    comparison: { language: 'ru', humanText: 'да', humanSpanStart: 0, humanSpanEnd: 2,
      machineText: 'нет', machineSpanStart: 0, machineSpanEnd: 3 } };
}
interface TimingFixture extends L0TimingResponse { accessToken: string; models: typeof remoteModels }
function timing(init: RequestInit): TimingFixture {
  assert.ok(init.body instanceof FormData);
  const payload = JSON.parse(String(init.body.get('payload'))) as { taskId: string; tracks: Array<{ lane: string; fieldName: string }> };
  return { taskId: payload.taskId, accessToken: new Headers(init.headers).get('Authorization')!.slice(7),
    tracks: [{ lane: payload.tracks[0].lane, pcmSha256: 'a'.repeat(64), sampleRate: 16000,
      tokens: words.map((word, index) => ({ id: `word-${index}`, ...word })), segments: [] }],
    summary: { tokenCount: 1 }, models: structuredClone(remoteModels) };
}
function harness(overrides: Partial<ErrorTaskBrokerDependencies> = {}, initial: Partial<ExtensionSettings> = {}) {
  let settings = { ...DEFAULT_SETTINGS, ...initial };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let localCalls = 0;
  const broker = createErrorTaskBroker({ extensionId: sender.id!,
    loadSettings: async () => settings,
    store: { async get() { throw new Error('ASR must not read paid decisions.'); }, async set() { throw new Error('ASR must not write paid decisions.'); } },
    transcribeLocal: async () => { localCalls++; return localResult(); },
    fetch: (async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/v1/e2e/capabilities')) return capabilityResponse();
      assert.ok(String(url).endsWith('/v1/e2e/transcribe'), 'no MAI or OpenRouter endpoint');
      return Response.json(timing(init));
    }) as typeof fetch,
    ...overrides });
  return { broker, calls, localCalls: () => localCalls,
    settings: (patch: Partial<ExtensionSettings>) => { settings = { ...settings, ...patch }; } };
}
const rejectsCode = (code: string) => (error: unknown) => error instanceof ErrorTaskError && error.code === code;

// All provider work is injected: these tests never download models or call a server.
test('Local ASR sends only the captured clip to offscreen with no cloud calls or key', async () => {
  let localCalls = 0;
  const progress: ErrorTaskProgress[] = [];
  const h = harness({ transcribeLocal: async (blob, signal) => {
    localCalls++;
    assert.equal(signal.aborted, false);
    assert.equal(blob.type, 'audio/wav');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), wav());
    return localResult();
  } });
  const result = await h.broker.handle(input(), sender, { onProgress: event => progress.push(event) });
  assert.ok('words' in result);
  assert.deepEqual(result.words, words, 'timestamps remain clip-relative, not offset by twenty seconds');
  assert.deepEqual(result.receipt, { provider: 'local', model: ERROR_TASK_LOCAL_MODEL });
  assert.equal(localCalls, 1);
  assert.equal(h.calls.length, 0);
  assert.ok(progress.some(event => event.phase === 'waiting-local'));
});

test('Local language and model failures never fall back to any remote provider', async () => {
  const h = harness();
  const english = input(); english.comparison!.language = 'en';
  await assert.rejects(h.broker.handle(english, sender), rejectsCode('unsupported-language'));
  const missing = input(); delete missing.comparison;
  await assert.rejects(h.broker.handle(missing, sender), rejectsCode('unsupported-language'));
  assert.equal(h.localCalls(), 0);
  assert.equal(h.calls.length, 0);
  const unavailable = harness({ transcribeLocal: async () => { throw new Error('WebGPU unavailable: sk-local-private'); } },
    { openRouterApiKey: 'sk-local-private' });
  await assert.rejects(unavailable.broker.handle(input(), sender), error =>
    error instanceof ErrorTaskError && error.code === 'local-model-unavailable' &&
    error.message.includes('WebGPU unavailable') && !error.message.includes('sk-local-private'));
  assert.equal(unavailable.calls.length, 0);
});

test('Local repairs imprecise timestamps into the clip and rejects only results without usable timed words', async () => {
  const repaired: Array<[unknown[], unknown[]]> = [
    [[{ ...words[0], endSeconds: 1.009 }], [{ ...words[0], endSeconds: 1 }]],
    [[{ ...words[0], startSeconds: -0.1 }], [{ ...words[0], startSeconds: 0 }]],
    [[{ ...words[0], endSeconds: 0.05 }], [{ ...words[0], endSeconds: 0.101 }]],
    [[{ ...words[0], startSeconds: 2, endSeconds: 2.5 }], [{ ...words[0], startSeconds: 0.999, endSeconds: 1 }]],
    [[words[0], { text: 'нет', startSeconds: 0.05, endSeconds: 0.7 }], [words[0], { text: 'нет', startSeconds: 0.1, endSeconds: 0.7 }]],
    [[{ ...words[0], startSeconds: NaN }, { ...words[0], text: ' ' }, words[0]], [words[0]]]
  ];
  for (const [tokens, expected] of repaired) {
    const h = harness({ transcribeLocal: async () => ({ ...localResult(), tokens: tokens as typeof words }) });
    const result = await h.broker.handle(input(), sender);
    assert.ok('words' in result);
    assert.deepEqual(result.words.map(word => ({ ...word, endSeconds: Math.round(word.endSeconds * 1000) / 1000 })), expected);
  }
  for (const tokens of [[], [{ ...words[0], startSeconds: NaN }], [{ ...words[0], text: ' ' }]]) {
    const h = harness({ transcribeLocal: async () => ({ ...localResult(), tokens }) });
    await assert.rejects(h.broker.handle(input(), sender), rejectsCode('word-timestamps-unavailable'));
    assert.equal(h.calls.length, 0);
  }
  const h = harness({ transcribeLocal: async () => ({ ...localResult(), durationSeconds: 20 }) });
  await assert.rejects(h.broker.handle(input(), sender), rejectsCode('invalid-provider-response'));
});

test('Remote works without local setup or API keys and uploads one Original crop to the existing coordinator', async () => {
  const h = harness({ transcribeLocal: async () => { throw new Error('No local model is installed.'); } }, { executionLocation: 'remote' });
  const progress: ErrorTaskProgress[] = [];
  const result = await h.broker.handle(input(), sender, { onProgress: event => progress.push(event) });
  assert.ok('words' in result);
  assert.deepEqual(result.words, words);
  assert.equal(result.receipt.provider, 'remote');
  assert.equal(result.receipt.model, capability.release);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].url, `${PUBLIC_L0_BASE_URL}/v1/e2e/capabilities`);
  const { url, init } = h.calls[1];
  assert.equal(url, `${PUBLIC_L0_BASE_URL}/v1/e2e/transcribe`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('X-Babel-E2E-Release'), capability.release);
  assert.equal(headers.has('X-Babel-Remote-Key'), false);
  assert.equal(headers.get('X-Babel-Local-Engine'), '1');
  assert.match(headers.get('Authorization')!, /^Bearer [A-Za-z0-9_-]{43}$/u);
  assert.ok(init.signal);
  const form = init.body as FormData;
  const payload = JSON.parse(String(form.get('payload')));
  assert.match(payload.taskId, /^error-task-clip:error-task-asr-v1:/u);
  assert.deepEqual(payload.tracks, [{ lane: 'speaker-1', fieldName: 'audio:1' }]);
  assert.deepEqual([...form.keys()], ['payload', 'audio:1']);
  assert.deepEqual(new Uint8Array(await (form.get('audio:1') as File).arrayBuffer()), wav());
  assert.equal(JSON.stringify(result).includes(headers.get('Authorization')!.slice(7)), false);
  assert.ok(progress.some(event => event.phase === 'checking-remote'));
  assert.ok(progress.some(event => event.phase === 'waiting-remote'));
});

test('Remote negotiation is operation-scoped even if provider and server settings change during discovery', async () => {
  const discovered = Promise.withResolvers<void>(), release = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const h = harness({ fetch: (async (url, init = {}) => {
    calls.push(String(url));
    if (String(url).endsWith('/capabilities')) { discovered.resolve(); return release.promise; }
    return Response.json(timing(init));
  }) as typeof fetch }, { executionLocation: 'remote', l0CustomBaseUrl: 'https://first.test/base///' });
  const pending = h.broker.handle(input(), sender);
  await discovered.promise;
  h.settings({ executionLocation: 'local', l0CustomBaseUrl: 'https://second.test' });
  release.resolve(capabilityResponse());
  assert.equal((await pending).receipt.provider, 'remote');
  assert.deepEqual(calls, ['https://first.test/base/v1/e2e/capabilities', 'https://first.test/base/v1/e2e/transcribe']);
  assert.equal(h.localCalls(), 0);
});

test('Remote rejects legacy capabilities before uploading audio', async () => {
  let calls = 0;
  const h = harness({ fetch: (async (_url, init) => {
    calls++; assert.notEqual(init?.method, 'POST'); return Response.json({ ready: true, release: 'old-ensemble' });
  }) as typeof fetch }, { executionLocation: 'remote' });
  await assert.rejects(h.broker.handle(input(), sender), rejectsCode('remote-unavailable'));
  assert.equal(calls, 1);
  assert.equal(h.localCalls(), 0);
});

test('Remote rejects mismatched owner, task, lane, model and timing identities without retries', async () => {
  const changes: Array<(payload: TimingFixture) => void> = [
    payload => { payload.accessToken = 'wrong-owner'; },
    payload => { payload.taskId = 'full-stream-task'; },
    payload => { payload.tracks[0].lane = 'another-speaker'; },
    payload => { payload.tracks.push(structuredClone(payload.tracks[0])); },
    payload => { payload.models.release = 'wrong-model'; },
    payload => { payload.models.execution.provider = 'cpu'; },
    payload => { payload.tracks[0].tokens[0].startSeconds = -1; },
    payload => { payload.tracks[0].tokens[0].endSeconds = NaN; }
  ];
  for (const change of changes) {
    let calls = 0;
    const h = harness({ fetch: (async (url, init = {}) => {
      calls++;
      if (String(url).endsWith('/capabilities')) return capabilityResponse();
      const payload = timing(init); change(payload); return Response.json(payload);
    }) as typeof fetch }, { executionLocation: 'remote' });
    await assert.rejects(h.broker.handle(input(), sender), rejectsCode('invalid-provider-response'));
    assert.equal(calls, 2);
    assert.equal(h.localCalls(), 0);
  }
});

test('Remote clamps unsorted and beyond-clip words and rejects only an empty result', async () => {
  for (const tokens of [[{ id: 'word', ...words[0], endSeconds: 1.2 }],
    [{ id: 'word', ...words[0], startSeconds: 20, endSeconds: 20.6 }],
    [{ id: 'word-1', ...words[0] }, { id: 'word-2', ...words[0], startSeconds: 0.05 }]]) {
    const h = harness({ fetch: (async (url, init = {}) => String(url).endsWith('/capabilities') ? capabilityResponse()
      : Response.json({ ...timing(init), tracks: [{ ...timing(init).tracks[0], tokens }] })) as typeof fetch }, { executionLocation: 'remote' });
    const result = await h.broker.handle(input(), sender);
    assert.ok('words' in result);
    assert.ok(result.words.every((word, index) => word.startSeconds >= 0 && word.endSeconds <= 1 &&
      word.endSeconds > word.startSeconds && (!index || word.startSeconds >= result.words[index - 1].startSeconds)));
  }
  const h = harness({ fetch: (async (url, init = {}) => String(url).endsWith('/capabilities') ? capabilityResponse()
    : Response.json({ ...timing(init), tracks: [{ ...timing(init).tracks[0], tokens: [] }] })) as typeof fetch }, { executionLocation: 'remote' });
  await assert.rejects(h.broker.handle(input(), sender), rejectsCode('word-timestamps-unavailable'));
});

test('same-input Local subscribers share inference, and cancelling one cannot cancel the other', async () => {
  const dispatched = Promise.withResolvers<void>(), joined = Promise.withResolvers<void>(), result = Promise.withResolvers<LocalTranscriptResult>();
  let calls = 0, signal: AbortSignal | undefined;
  const h = harness({ transcribeLocal: async (_blob, current) => { calls++; signal = current; dispatched.resolve(); return result.promise; } });
  const controller = new AbortController();
  const first = h.broker.handle(input(), sender, { signal: controller.signal });
  const rejected = assert.rejects(first, rejectsCode('cancelled'));
  await dispatched.promise;
  const second = h.broker.handle(input(), sender, { onProgress: event => { if (event.phase === 'waiting-local') joined.resolve(); } });
  await joined.promise;
  controller.abort();
  await rejected;
  assert.equal(signal!.aborted, false);
  result.resolve(localResult());
  assert.equal((await second).receipt.provider, 'local');
  assert.equal(calls, 1);
});

test('cancelling every Local subscriber aborts inference and a fresh request does not join the cancelled flight', async () => {
  const dispatched = Promise.withResolvers<void>(), drained = Promise.withResolvers<void>();
  let calls = 0;
  const h = harness({ transcribeLocal: async (_blob, signal) => {
    calls++;
    if (calls > 1) return localResult();
    dispatched.resolve();
    const stopped = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => {
      drained.resolve(); stopped.reject(signal.reason);
    }, { once: true });
    await stopped.promise;
    return localResult();
  } });
  const controller = new AbortController();
  const pending = h.broker.handle(input(), sender, { signal: controller.signal });
  const rejected = assert.rejects(pending, rejectsCode('cancelled'));
  await dispatched.promise;
  controller.abort();
  await rejected;
  await drained.promise;
  assert.equal((await h.broker.handle(input(), sender)).receipt.provider, 'local');
  assert.equal(calls, 2);
});

test('cancellation at discovery or upload aborts Remote work and admits no subsequent upload', async () => {
  for (const phase of ['capability', 'upload']) {
    const dispatched = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
    let posts = 0;
    const h = harness({ fetch: (async (url, init = {}) => {
      const discovery = String(url).endsWith('/capabilities');
      if (!discovery) posts++;
      if (phase === 'upload' && discovery) return capabilityResponse();
      dispatched.resolve();
      const stopped = Promise.withResolvers<Response>();
      init.signal!.addEventListener('abort', () => {
        aborted.resolve(); stopped.reject(init.signal!.reason);
      }, { once: true });
      return stopped.promise;
    }) as typeof fetch }, { executionLocation: 'remote' });
    const controller = new AbortController();
    const pending = h.broker.handle(input(), sender, { signal: controller.signal });
    const rejected = assert.rejects(pending, rejectsCode('cancelled'));
    await dispatched.promise;
    controller.abort();
    await rejected;
    await aborted.promise;
    assert.equal(posts, phase === 'upload' ? 1 : 0);
    assert.equal(h.localCalls(), 0);
  }
});

test('cancellation in provider progress prevents even the next dispatch', async () => {
  for (const location of ['local', 'remote'] as const) {
    const h = harness({}, { executionLocation: location });
    const controller = new AbortController();
    await assert.rejects(h.broker.handle(input(), sender, { signal: controller.signal, onProgress: event => {
      if (event.phase === 'waiting-local' || event.phase === 'waiting-remote') controller.abort();
    } }), rejectsCode('cancelled'));
    assert.equal(h.localCalls(), 0);
    assert.equal(h.calls.filter(call => call.init.method === 'POST').length, 0);
  }
});

test('provider choice and coordinator address separate concurrent coalescing keys', async () => {
  const localDispatched = Promise.withResolvers<void>(), localGate = Promise.withResolvers<LocalTranscriptResult>();
  const remoteDispatched = Promise.withResolvers<void>(), remoteGate = Promise.withResolvers<void>();
  const calls: Array<{ url: string; taskId: string }> = [];
  const h = harness({
    transcribeLocal: async () => { localDispatched.resolve(); return localGate.promise; },
    fetch: (async (url, init = {}) => {
      if (String(url).endsWith('/capabilities')) return capabilityResponse();
      const payload = timing(init);
      calls.push({ url: String(url), taskId: payload.taskId });
      remoteDispatched.resolve();
      await remoteGate.promise;
      return Response.json(payload);
    }) as typeof fetch
  });
  const local = h.broker.handle(input(), sender);
  await localDispatched.promise;
  h.settings({ executionLocation: 'remote', l0CustomBaseUrl: 'https://first.test' });
  const remote = h.broker.handle(input(), sender);
  await remoteDispatched.promise;
  h.settings({ l0CustomBaseUrl: 'https://second.test' });
  const secondServer = h.broker.handle(input(), sender);
  localGate.resolve(localResult()); remoteGate.resolve();
  assert.equal((await local).receipt.provider, 'local');
  assert.equal((await remote).receipt.provider, 'remote');
  assert.equal((await secondServer).receipt.provider, 'remote');
  assert.deepEqual(calls.map(call => call.url), ['https://first.test/v1/e2e/transcribe', 'https://second.test/v1/e2e/transcribe']);
  assert.notEqual(calls[0].taskId, calls[1].taskId);
});

test('remote clip task namespace binds native task, diff, annotation, track, audio and time bounds', async () => {
  const h = harness({}, { executionLocation: 'remote' });
  const cases = [input()];
  for (const field of ['reviewActionId', 'diffId', 'annotationId', 'trackId'] as const) {
    const changed = input(); changed.identity[field] += '-new'; cases.push(changed);
  }
  const moved = input(); moved.audio.startSeconds++; moved.audio.endSeconds++; cases.push(moved);
  const changedAudio = input(), bytes = wav(); bytes[44]++;
  changedAudio.audio.wavBase64 = Buffer.from(bytes).toString('base64'); cases.push(changedAudio);
  for (const request of cases) await h.broker.handle(request, sender);
  const prefixes = h.calls.filter(call => call.init.method === 'POST').map(call => {
    const taskId = JSON.parse(String((call.init.body as FormData).get('payload'))).taskId as string;
    return taskId.slice(0, taskId.lastIndexOf(':'));
  });
  assert.equal(new Set(prefixes).size, cases.length, 'input hash, not just random dispatch id, scopes every clip');
});

test('Remote connection and HTTP failures never retry or fall back to local/MAI', async () => {
  for (const failure of ['connection', 'rejection']) {
    let calls = 0;
    const h = harness({ fetch: (async (url) => {
      calls++;
      if (String(url).endsWith('/capabilities')) return capabilityResponse();
      if (failure === 'connection') throw new Error('private coordinator failure');
      return new Response('private coordinator response', { status: 503 });
    }) as typeof fetch }, { executionLocation: 'remote' });
    await assert.rejects(h.broker.handle(input(), sender), error => error instanceof ErrorTaskError &&
      error.code === (failure === 'connection' ? 'remote-unavailable' : 'provider-rejected') && !error.message.includes('private'));
    assert.equal(calls, 2);
    assert.equal(h.localCalls(), 0);
  }
});

test('Remote never forwards an echoed task bearer or configured coordinator credential', async () => {
  for (const echo of ['owner', 'coordinator']) {
    const h = harness({ fetch: (async (url, init = {}) => {
      if (String(url).endsWith('/capabilities')) return capabilityResponse();
      const payload = timing(init);
      payload.tracks[0].tokens[0].text = echo === 'owner' ? payload.accessToken : 'private-coordinator-key';
      return Response.json(payload);
    }) as typeof fetch }, { executionLocation: 'remote', remoteInferenceApiKey: 'private-coordinator-key' });
    await assert.rejects(h.broker.handle(input(), sender), rejectsCode('invalid-provider-response'));
  }
});
