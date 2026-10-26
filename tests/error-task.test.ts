import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  createErrorTaskBroker, validateErrorTaskWav, parseErrorTaskDecisions, buildErrorTaskDecisionsBody,
  assertErrorTaskSender, ERROR_TASK_MAI_MODEL, ERROR_TASK_CLEF_MODEL
} from '../src/background/error-task-broker';
import { createErrorTaskClient } from '../src/core/error-task-client';
import {
  ERROR_TASK_CATEGORY_KEYS, ERROR_TASK_PORT_NAME, ErrorTaskError, isErrorTaskRequest, validErrorTaskCategories, parseErrorLabelDraft,
  type ErrorTaskRequest, type ErrorTaskProgress
} from '../src/core/error-task-protocol';
import type { MaiStore } from '../src/background/mai-store';

const secret = 'sk-or-test-secret';
const sender = { id: 'gold-extension', url: 'https://dashboard.babel.audio/tasks/1', origin: 'https://dashboard.babel.audio',
  frameId: 0, tab: { id: 1 } } as chrome.runtime.MessageSender;
const styleGuide = Object.freeze({ projectId: 'project-1', id: 'guide-1', version: 1,
  createdAt: '2026-10-23T16:54:14.392Z', content: '# Project policy\nJudge this highlighted discrepancy, not independent differences elsewhere.' });
function wav(seconds = 1, channels = 1, sampleRate = 16000) {
  const frames = Math.round(seconds * sampleRate);
  const bytes = new Uint8Array(44 + frames * channels * 2);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index);
  }
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, channels, true); view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); view.setUint32(40, bytes.length - 44, true);
  return bytes;
}
function request(operation: 'align' | 'draft' = 'draft'): ErrorTaskRequest {
  return { operation, identity: { reviewActionId: 'review-1', diffId: 'diff-1', annotationId: 'segment-1', trackId: 'speaker-1' },
    audio: { wavBase64: Buffer.from(wav()).toString('base64'), startSeconds: 20, endSeconds: 21 },
    comparison: { language: 'ru', humanText: 'да', humanSpanStart: 0, humanSpanEnd: 2, machineText: 'нет', machineSpanStart: 0, machineSpanEnd: 3,
      ...(operation === 'draft' ? { styleGuide: { ...styleGuide } } : {}) } };
}
function decisions(positive = ['different_word'], capturesWholeError = true) {
  const answers: Record<string, { type: string; noul: number }> = {
    capturesWholeError: { type: 'noul', noul: capturesWholeError ? 0.9 : 0.1 },
    meaningChanged: { type: 'noul', noul: 0.8 }, humanTranscriptWrong: { type: 'noul', noul: 0.2 }
  };
  for (const key of ERROR_TASK_CATEGORY_KEYS) answers[`category_${key}`] = { type: 'noul', noul: positive.includes(key) ? 0.9 : 0.1 };
  return { answers, id: 'gen-dec-test', model: ERROR_TASK_CLEF_MODEL, provider: 'Cloudflare',
    usage: { input_tokens: 500, output_tokens: 0, cost: 0.001 } };
}
function storeHarness() {
  const records = new Map<string, unknown>();
  const store: MaiStore = {
    async get<T>(key: string) { return structuredClone(records.get(key)) as T | undefined; },
    async set<T>(key: string, value: T) { records.set(key, structuredClone(value)); }
  };
  return { records, store };
}
function firstRecordStatus(records: Map<string, unknown>) {
  const record = records.values().next().value;
  assert.ok(record && typeof record === 'object' && 'status' in record);
  return record.status;
}
function harness(provider: (url: string, init: RequestInit) => Response | Promise<Response>, store = storeHarness().store) {
  let calls = 0;
  const broker = createErrorTaskBroker({ extensionId: sender.id!, store,
    loadSettings: async () => ({ executionLocation: 'local', openRouterApiKey: secret }),
    fetch: (async (url: string | URL | Request, init: RequestInit) => { calls++; return provider(String(url), init); }) as typeof fetch });
  return { broker, calls: () => calls };
}
const native = { model: ERROR_TASK_MAI_MODEL, text: 'Да.', words: [{ word: 'Да.', start: 0.1, end: 0.6 }] };

// The tests below use only injected fetch implementations; no provider calls.
test('complete choices-only questions, native order, threshold and all pair restrictions', () => {
  const input = request();
  const body = buildErrorTaskDecisionsBody(input.comparison!, input.audio);
  assert.equal(body.model, ERROR_TASK_CLEF_MODEL);
  assert.equal(Object.keys(body.questions).length, ERROR_TASK_CATEGORY_KEYS.length + 3);
  assert.equal(Object.hasOwn(body.questions, 'notes'), false);
  assert.equal(Object.hasOwn(body.questions, 'otherIssues'), false);
  assert.deepEqual(body.provider, { allow_fallbacks: false });
  assert.deepEqual(parseErrorTaskDecisions(decisions()), { capturesWholeError: true, meaningChanged: true, humanTranscriptWrong: false, categoryKeys: ['different_word'] });
  assert.deepEqual(parseErrorTaskDecisions(decisions(['false_starts', 'dates', 'different_word'])).categoryKeys, ['false_starts', 'dates']);
  assert.deepEqual(parseErrorTaskDecisions(decisions(['hard_to_hear', 'dates'])).categoryKeys, ['hard_to_hear']);
  assert.deepEqual(parseErrorTaskDecisions(decisions([], false)).categoryKeys, []);
  assert.throws(() => parseErrorTaskDecisions(decisions([])), /no applicable category/);
  const malformed = decisions();
  delete malformed.answers.category_typo;
  assert.throws(() => parseErrorTaskDecisions(malformed), /incomplete/);
  const invalid = decisions(); invalid.answers.meaningChanged.noul = NaN;
  assert.throws(() => parseErrorTaskDecisions(invalid), /probabilities/);
  const extra = decisions(); extra.answers.notes = { type: 'noul', noul: 1 };
  assert.throws(() => parseErrorTaskDecisions(extra), /unexpected/);
  const boundary = decisions(); boundary.answers.humanTranscriptWrong.noul = 0.5;
  assert.equal(parseErrorTaskDecisions(boundary).humanTranscriptWrong, true);
  assert.equal(validErrorTaskCategories(['dates', 'affix']), false);
  assert.equal(validErrorTaskCategories(['word_added_or_dropped', 'affix']), true);
  assert.equal(validErrorTaskCategories(['different_word', 'not_sure']), true);
  assert.equal(validErrorTaskCategories(['hard_to_hear', 'not_sure']), false);
  assert.equal(validErrorTaskCategories(['named_entities', 'homophones']), false);
  assert.equal(validErrorTaskCategories(['dates', 'dates']), false);
  assert.equal(validErrorTaskCategories(['unknown']), false);
  assert.equal(validErrorTaskCategories(['dates', 'times', 'currency']), false);
  // Every possible double-positive output obeys the recovered native predicate.
  for (const first of ERROR_TASK_CATEGORY_KEYS) for (const second of ERROR_TASK_CATEGORY_KEYS) {
    assert.ok(validErrorTaskCategories(parseErrorTaskDecisions(decisions([first, second])).categoryKeys));
  }
});

test('native application parser validates exact choices and returns an independent snapshot', () => {
  const draft = parseErrorTaskDecisions(decisions());
  const parsed = parseErrorLabelDraft(draft);
  assert.deepEqual(parsed, draft);
  assert.notEqual(parsed, draft);
  assert.notEqual(parsed.categoryKeys, draft.categoryKeys);
  for (const invalid of [null, {}, { ...draft, meaningChanged: null }, { ...draft, notes: 'untouched' },
    { ...draft, otherIssues: 'untouched' }, { ...draft, categoryKeys: [] },
    { ...draft, categoryKeys: ['hard_to_hear', 'dates'] }, { ...draft, categoryKeys: ['unknown'] },
    { ...draft, capturesWholeError: false }]) {
    assert.throws(() => parseErrorLabelDraft(invalid), (error) => error instanceof ErrorTaskError && error.code === 'invalid-draft');
  }
  assert.deepEqual(parseErrorLabelDraft({ ...draft, capturesWholeError: false, categoryKeys: [] }).categoryKeys, []);
});

test('strict mono PCM validation and UTF-16 comparison bounds', async () => {
  const input = request();
  assert.equal((await validateErrorTaskWav(input.audio)).durationSeconds, 1);
  for (const bytes of [wav(1, 2), wav(10.01), wav(0)]) {
    await assert.rejects(validateErrorTaskWav({ ...input.audio, wavBase64: Buffer.from(bytes).toString('base64') }), /Audio|audio|crop/);
  }
  await assert.rejects(validateErrorTaskWav({ ...input.audio, endSeconds: 21.01 }), /boundaries/);
  await assert.rejects(validateErrorTaskWav({ ...input.audio, wavBase64: 'data:audio/wav;base64,AAAA' }), /base64/);
  const broken = wav(); broken[4] = 0;
  await assert.rejects(validateErrorTaskWav({ ...input.audio, wavBase64: Buffer.from(broken).toString('base64') }), /geometry/);
  assert.equal(isErrorTaskRequest({ ...input, audio: { ...input.audio, url: 'https://full-audio.invalid/' } }), false);
  assert.equal(isErrorTaskRequest({ ...input, comparison: { ...input.comparison, notes: 'do not send' } }), false);
  assert.equal(isErrorTaskRequest({ ...input, comparison: undefined }), false);
  assert.equal(isErrorTaskRequest({ ...input, comparison: { ...input.comparison, humanSpanEnd: 99 } }), false);
  assert.equal(isErrorTaskRequest({ ...input, identity: { ...input.identity, trackId: '' } }), false);
});

test('same-extension sender and source origin must both be trusted', () => {
  assert.doesNotThrow(() => assertErrorTaskSender(sender, sender.id!));
  assert.doesNotThrow(() => assertErrorTaskSender({ id: sender.id, url: 'chrome-extension://gold-extension/options.html', origin: 'chrome-extension://gold-extension' }, sender.id!));
  for (const source of [{ ...sender, id: 'helper' }, { ...sender, url: 'https://evil.invalid/' }, { ...sender, origin: 'null' },
    { ...sender, url: undefined }, { ...sender, frameId: 1 }, { ...sender, tab: undefined }]) {
    assert.throws(() => assertErrorTaskSender(source as chrome.runtime.MessageSender, sender.id!), /sender|origin|trusted/);
  }
});

test('local mode explicitly permits this Clef path; receipts are sanitized and successes persist before adaptation', async () => {
  const storage = storeHarness();
  const payload = decisions();
  payload.model = `${ERROR_TASK_CLEF_MODEL}-20261025`;
  const h = harness((url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/alpha/decisions');
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${secret}`);
    const body = JSON.parse(init.body as string);
    assert.equal(body.model, ERROR_TASK_CLEF_MODEL);
    assert.equal(JSON.stringify(body).includes(secret), false);
    assert.equal(init.redirect, 'error');
    return Response.json(payload);
  }, storage.store);
  const result = await h.broker.handle(request(), sender);
  assert.ok('draft' in result);
  assert.equal(result.receipt.cost, 0.001);
  assert.equal(result.receipt.id, 'gen-dec-test');
  assert.equal(result.receipt.model, payload.model);
  assert.equal(JSON.stringify(result).includes(secret), false);
  await h.broker.handle(request(), sender);
  assert.equal(h.calls(), 1);
  assert.equal(firstRecordStatus(storage.records), 'completed');
  const changed = request(); changed.comparison!.machineText = 'нет!';
  await h.broker.handle(changed, sender);
  assert.equal(h.calls(), 2);
});

test('decisions receive the full guide once and explicit partial-word/empty highlights', () => {
  const input = request();
  Object.assign(input.comparison!, { humanText: 'до слову после', humanSpanStart: 7, humanSpanEnd: 8,
    machineText: 'до слов после', machineSpanStart: 7, machineSpanEnd: 7 });
  const body = buildErrorTaskDecisionsBody(input.comparison!, input.audio);
  assert.equal(body.state.filter(part => typeof part === 'string' && part.includes(styleGuide.content)).length, 1);
  const context = body.state.flatMap(part => typeof part === 'string' && part.startsWith('{') ? [JSON.parse(part)] : [])
    .find(part => part.human && part.machine);
  assert.deepEqual(context.human, { before: 'до слов', highlighted: 'у', after: ' после' });
  assert.deepEqual(context.machine, { before: 'до слов', highlighted: '', after: ' после' });
  const missing = request(); delete missing.comparison!.styleGuide;
  assert.equal(isErrorTaskRequest(missing), false);
  assert.throws(() => buildErrorTaskDecisionsBody(missing.comparison!, missing.audio), /style guide/);
  const alignment = request('align');
  assert.equal(isErrorTaskRequest(alignment), true);
  alignment.comparison!.styleGuide = { ...styleGuide };
  assert.equal(isErrorTaskRequest(alignment), false, 'the guide belongs only to the decision request');
});

test('changed guide content or revision invalidates only the guided decision result', async () => {
  const h = harness(() => Response.json(decisions()));
  const original = request();
  await h.broker.handle(original, sender);
  await h.broker.handle(original, sender);
  assert.equal(h.calls(), 1);
  const revised = request();
  revised.comparison!.styleGuide!.content += '\nA newly clarified rule.';
  await h.broker.handle(revised, sender);
  assert.equal(h.calls(), 2);
  await h.broker.handle(revised, sender);
  assert.equal(h.calls(), 2);
  revised.comparison!.styleGuide!.version = 2;
  await h.broker.handle(revised, sender);
  assert.equal(h.calls(), 3);
});

test('MAI returns only real clip-relative words and refuses repairs, absent words and mismatch', async () => {
  const h = harness((url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/audio/transcriptions');
    const form = init.body as FormData;
    assert.equal(form.get('model'), ERROR_TASK_MAI_MODEL);
    assert.deepEqual(form.getAll('timestamp_granularities[]'), ['segment', 'word']);
    assert.equal(JSON.parse(String(form.get('provider'))).allow_fallbacks, false);
    return Response.json(native);
  });
  const result = await h.broker.handle(request('align'), sender);
  assert.ok('words' in result);
  assert.deepEqual(result.words, [{ text: 'Да.', startSeconds: 0.1, endSeconds: 0.6 }]);
  for (const payload of [{ text: 'Да.' }, { text: 'Да.', words: [] }, { ...native, words: [{ word: 'Да.', start: -1, end: 0.5 }] },
    { ...native, words: [{ word: 'Да.', start: 0.1, end: 2 }] }, { ...native, text: 'Нет.' },
    { text: 'Да да', words: [{ word: 'Да', start: 0, end: 0.5 }, { word: 'да', start: 0.4, end: 0.8 }] }]) {
    const bad = harness(() => Response.json(payload));
    await assert.rejects(bad.broker.handle(request('align'), sender), /timestamps|cover/);
    await assert.rejects(bad.broker.handle(request('align'), sender));
    assert.equal(bad.calls(), 1);
  }
});

test('input-bound coalescing, cancellation and durable provider drain', async () => {
  const gate = Promise.withResolvers<Response>();
  const dispatched = Promise.withResolvers<void>();
  const storage = storeHarness();
  const h = harness(() => { dispatched.resolve(); return gate.promise; }, storage.store);
  const controller = new AbortController();
  const progress: ErrorTaskProgress[] = [];
  const first = h.broker.handle(request('align'), sender, { signal: controller.signal, onProgress: (event) => progress.push(event) });
  await dispatched.promise;
  const second = h.broker.handle(request('align'), sender);
  controller.abort();
  const cancelled = assert.rejects(first, (error) => error instanceof ErrorTaskError && error.code === 'cancelled');
  gate.resolve(Response.json(native));
  await cancelled;
  assert.ok('words' in await second);
  assert.equal(h.calls(), 1);
  assert.ok(progress.some((event) => event.phase === 'waiting-provider' && event.providerStreaming === false));
  const fresh = harness(() => { throw new Error('must use cache'); }, storage.store);
  await fresh.broker.handle(request('align'), sender);
  assert.equal(fresh.calls(), 0);
});

test('uncertain paid outcomes survive retries and broker restarts without erasing markers', async () => {
  const storage = storeHarness();
  const h = harness(() => { throw new Error(`private provider error ${secret}`); }, storage.store);
  await assert.rejects(h.broker.handle(request('align'), sender), (error) => error instanceof ErrorTaskError && error.code === 'outcome-uncertain' && !error.message.includes(secret));
  const restarted = harness(() => Response.json(native), storage.store);
  await assert.rejects(restarted.broker.handle(request('align'), sender), /uncertain/);
  await assert.rejects(restarted.broker.handle(request('align'), sender), /uncertain/);
  assert.equal(restarted.calls(), 0);
  assert.equal(firstRecordStatus(storage.records), 'uncertain');
});

test('malformed successes and unsafe echoes are durably retained but never forwarded', async () => {
  for (const payload of [{ model: ERROR_TASK_CLEF_MODEL, answers: {} }, { error: { message: secret } },
    { ...native, text: secret, words: [{ word: secret, start: 0.1, end: 0.5 }] },
    { ...native, model: 'unrequested/model' }]) {
    const storage = storeHarness();
    const h = harness(() => Response.json(payload), storage.store);
    const input = request('answers' in payload ? 'draft' : 'align');
    for (let index = 0; index < 2; index++) await assert.rejects(h.broker.handle(input, sender), (error) =>
      error instanceof ErrorTaskError && !error.message.includes(secret));
    assert.equal(h.calls(), 1);
    assert.equal(firstRecordStatus(storage.records), 'completed');
  }
});

test('provider rejection, missing settings and durable-store failure do not trigger fallback', async () => {
  const h = harness(() => new Response(secret, { status: 401 }));
  await assert.rejects(h.broker.handle(request(), sender), /HTTP 401/);
  await assert.rejects(h.broker.handle(request(), sender), /HTTP 401/);
  assert.equal(h.calls(), 1);
  let calls = 0;
  const fetcher = (async () => { calls++; return Response.json(native); }) as typeof fetch;
  const noKey = createErrorTaskBroker({ extensionId: sender.id!, fetch: fetcher, store: storeHarness().store, loadSettings: async () => ({ openRouterApiKey: '' }) });
  await assert.rejects(noKey.handle(request(), sender), /API key/);
  const brokenStore: MaiStore = { async get() { return undefined; }, async set() { throw new Error(secret); } };
  const noStore = createErrorTaskBroker({ extensionId: sender.id!, fetch: fetcher, store: brokenStore, loadSettings: async () => ({ openRouterApiKey: secret }) });
  await assert.rejects(noStore.handle(request(), sender), /durable storage/);
  assert.equal(calls, 0);
});

test('a paid success whose durable commit fails leaves a pending marker and cannot be charged again', async () => {
  const storage = storeHarness();
  const failing: MaiStore = {
    get: storage.store.get,
    async set<T>(key: string, value: T) {
      if (value && typeof value === 'object' && 'status' in value && value.status === 'completed') throw new Error('disk failure');
      await storage.store.set(key, value);
    }
  };
  const h = harness(() => Response.json(native), failing);
  await assert.rejects(h.broker.handle(request('align'), sender), /durable storage/);
  assert.equal(h.calls(), 1);
  assert.equal(firstRecordStatus(storage.records), 'pending');
  const restarted = harness(() => Response.json(native), storage.store);
  await assert.rejects(restarted.broker.handle(request('align'), sender), /uncertain/);
  assert.equal(restarted.calls(), 0);
});

function event<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>();
  return { addListener(listener: (...args: T) => void) { listeners.add(listener); },
    removeListener(listener: (...args: T) => void) { listeners.delete(listener); },
    emit(...args: T) { for (const listener of [...listeners]) listener(...args); } };
}
function portPair() {
  const clientMessage = event<[unknown]>(), backgroundMessage = event<[unknown]>(), disconnect = event<[]>();
  let closed = false;
  const messages: unknown[] = [];
  const close = () => { if (!closed) { closed = true; disconnect.emit(); } };
  // This duplex fixture implements the port events used by the client/broker,
  // not Chrome's unrelated declarative-event rule APIs.
  const background = { name: ERROR_TASK_PORT_NAME, sender, onMessage: backgroundMessage, onDisconnect: disconnect,
    postMessage(message: unknown) { if (closed) throw new Error('closed'); messages.push(message); queueMicrotask(() => clientMessage.emit(message)); }, disconnect: close } as unknown as chrome.runtime.Port;
  const client = { name: ERROR_TASK_PORT_NAME, onMessage: clientMessage, onDisconnect: disconnect,
    postMessage(message: unknown) { if (closed) throw new Error('closed'); messages.push(message); queueMicrotask(() => backgroundMessage.emit(message)); }, disconnect: close } as unknown as chrome.runtime.Port;
  return { client, background, messages, close };
}

test('same-extension client/port integration and client cancellation prevent stale application', async () => {
  const ports = portPair();
  const h = harness(() => Response.json(native));
  h.broker.connect(ports.background);
  const client = createErrorTaskClient(() => ports.client);
  const result = await client(request('align'));
  assert.ok('words' in result);
  assert.equal(JSON.stringify(ports.messages).includes(secret), false);
  const gate = Promise.withResolvers<Response>();
  const dispatched = Promise.withResolvers<void>();
  const cancelledPorts = portPair();
  const storage = storeHarness();
  const pending = harness(() => { dispatched.resolve(); return gate.promise; }, storage.store);
  pending.broker.connect(cancelledPorts.background);
  const cancelClient = createErrorTaskClient(() => cancelledPorts.client);
  const controller = new AbortController();
  const promise = cancelClient(request('align'), { signal: controller.signal });
  await dispatched.promise;
  controller.abort();
  await assert.rejects(promise, (error) => error instanceof Error && error.name === 'AbortError');
  gate.resolve(Response.json(native));
  await nextTurn();
  await pending.broker.handle(request('align'), sender);
  assert.equal(pending.calls(), 1);
  assert.equal(cancelledPorts.messages.some((message) => message && typeof message === 'object' && 'type' in message && message.type === 'result'), false);
});

test('abort before dispatch and malformed envelope never start provider work', async () => {
  const h = harness(() => Response.json(native));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.broker.handle(request('align'), sender, { signal: controller.signal }), /cancelled/);
  const ports = portPair(); h.broker.connect(ports.background);
  ports.client.postMessage({ type: 'request', version: 1, requestId: 'r', request: { ...request(), notes: 'forbidden' } });
  await nextTurn();
  assert.equal(h.calls(), 0);
});
