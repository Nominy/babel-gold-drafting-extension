import test from 'node:test';
import assert from 'node:assert/strict';
import { createL0TimingTokenHandler, MAX_L0_TIMING_TOKENS, type L0TimingTokenHandler } from '../src/background/l0-timing-token';
import {
  L0_TIMING_TOKEN_MESSAGE_TYPE,
  L0_TIMING_TOKEN_VERSION,
  isL0TimingTokenResponse,
  type L0TimingTokenRequest,
  type L0TimingTokenResponse
} from '../src/core/l0-timing-token-protocol';

const request: L0TimingTokenRequest = {
  type: L0_TIMING_TOKEN_MESSAGE_TYPE,
  version: L0_TIMING_TOKEN_VERSION,
  taskId: '{"version":1,"baseTaskId":"task-1","stableLaneIds":[]}'
};
const sender = { id: 'gold-extension' };

function send(handler: L0TimingTokenHandler, message = request) {
  return new Promise<L0TimingTokenResponse>((resolve, reject) => {
    if (!handler(JSON.parse(JSON.stringify(message)), sender, resolve)) reject(new Error('Request rejected'));
  });
}

function pick(stored: Record<string, unknown>, keys: string | string[] | null): Record<string, unknown> {
  if (keys === null) return { ...stored };
  return Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map((key) => [key, stored[key]]));
}
function memoryStorage(stored: Record<string, unknown> = {}) {
  return {
    stored,
    get: async (keys: string | string[] | null) => pick(stored, keys),
    set: async (items: Record<string, unknown>) => { Object.assign(stored, items); },
    remove: async (keys: string[]) => { for (const key of keys) delete stored[key]; }
  };
}
const tokenKeys = (stored: Record<string, unknown>) =>
  Object.keys(stored).filter((key) => key.startsWith('babel-gold-drafting:l0-timing-token:'));

test('concurrent tabs share one durable credential across delayed storage reads and writes and worker restart', async () => {
  const stored: Record<string, unknown> = {};
  const readStarted = Promise.withResolvers<void>();
  const readGate = Promise.withResolvers<void>();
  const writeStarted = Promise.withResolvers<void>();
  const writeGate = Promise.withResolvers<void>();
  let reads = 0;
  let writes = 0;
  const storage = {
    get: async (keys: string[] | null) => {
      reads += 1;
      const snapshot = pick(stored, keys);
      readStarted.resolve();
      await readGate.promise;
      return snapshot;
    },
    set: async (items: Record<string, unknown>) => {
      writes += 1;
      writeStarted.resolve();
      await writeGate.promise;
      Object.assign(stored, items);
    },
    remove: async () => { assert.fail('one task never evicts credentials'); }
  };
  const handler = createL0TimingTokenHandler(storage, sender.id);
  const first = send(handler);
  const second = send(handler);
  await readStarted.promise;
  assert.equal(reads, 1);
  readGate.resolve();
  await writeStarted.promise;
  const third = send(handler);
  let delivered = false;
  void third.then(() => { delivered = true; });
  await Promise.resolve();
  assert.equal(delivered, false, 'a credential is not usable until persisted');
  writeGate.resolve();
  const responses = await Promise.all([first, second, third]);
  assert.ok(responses.every((response) => isL0TimingTokenResponse(response, request) && response.ok));
  assert.deepEqual(responses, [responses[0], responses[0], responses[0]]);
  assert.equal(writes, 1);
  const restarted = createL0TimingTokenHandler(storage, sender.id);
  assert.deepEqual(await send(restarted), responses[0]);
  assert.equal(writes, 1);
  const another = await send(handler, { ...request, taskId: 'another-task' });
  assert.equal(another.ok, true);
  if (another.ok && responses[0].ok) assert.notEqual(another.token, responses[0].token);
});

test('failed persistence never hands out a credential and a later request can allocate successfully', async () => {
  const stored: Record<string, unknown> = {};
  let fail = true;
  const handler = createL0TimingTokenHandler({
    get: async (keys) => pick(stored, keys),
    set: async (items) => {
      if (fail) throw new Error('storage unavailable');
      Object.assign(stored, items);
    },
    remove: async () => undefined
  }, sender.id);
  const failed = await send(handler);
  assert.deepEqual(failed, { ...request, ok: false, error: 'storage unavailable' });
  fail = false;
  const response = await send(handler);
  assert.equal(response.ok, true);
  if (response.ok) assert.equal(stored[tokenKeys(stored)[0]], response.token);
});

test('credential messages reject other extensions and malformed requests without touching storage', () => {
  const handler = createL0TimingTokenHandler({
    get: async () => { assert.fail('invalid messages must not access storage'); },
    set: async () => { assert.fail('invalid messages must not write storage'); },
    remove: async () => { assert.fail('invalid messages must not remove storage'); }
  }, sender.id);
  const respond = () => assert.fail('invalid messages must not receive credentials');
  for (const message of [null, [], { ...request, type: 'other' }, { ...request, version: 2 },
    { ...request, taskId: '' }, { ...request, taskId: '  ' }, { ...request, taskId: 42 }]) {
    assert.equal(handler(message, sender, respond), false);
  }
  assert.equal(handler(request, { id: 'other-extension' }, respond), false);
  assert.equal(handler(request, {}, respond), false);
  assert.equal(isL0TimingTokenResponse({ ...request, ok: true, token: 'a'.repeat(43), taskId: 'wrong' }, request), false);
  assert.equal(isL0TimingTokenResponse({ ...request, ok: true, token: 'not-a-capability' }, request), false);
});

test('stored credentials are bounded to the most recently used tasks', async () => {
  const storage = memoryStorage();
  const handler = createL0TimingTokenHandler(storage, sender.id);
  const token = async (taskId: string) => {
    const response = await send(handler, { ...request, taskId });
    assert.equal(response.ok, true);
    return response.ok ? response.token : '';
  };
  const first = await token('task-0');
  const reused = await token('task-1');
  for (let index = 2; index < MAX_L0_TIMING_TOKENS; index++) await token(`task-${index}`);
  // Using task-1 again makes it recent; task-0 is now the least recently used credential.
  assert.equal(await token('task-1'), reused);
  await token('task-new');
  assert.equal(tokenKeys(storage.stored).length, MAX_L0_TIMING_TOKENS);
  assert.equal(await token('task-1'), reused, 'a recently used task keeps its coordinator capability');
  assert.notEqual(await token('task-0'), first, 'only the least recently used task lost its capability');
  assert.equal(tokenKeys(storage.stored).length, MAX_L0_TIMING_TOKENS);
});

test('credentials stored before the recency index are adopted and bounded', async () => {
  const legacy = Object.fromEntries(Array.from({ length: MAX_L0_TIMING_TOKENS + 5 }, (_, index) =>
    [`babel-gold-drafting:l0-timing-token:legacy-${index}`, String(index).padStart(43, 'a')]));
  const storage = memoryStorage({ ...legacy, unrelated: 'setting' });
  const handler = createL0TimingTokenHandler(storage, sender.id);
  const kept = await send(handler, { ...request, taskId: `legacy-${MAX_L0_TIMING_TOKENS + 4}` });
  assert.deepEqual(kept.ok && kept.token, String(MAX_L0_TIMING_TOKENS + 4).padStart(43, 'a'));
  assert.equal(tokenKeys(storage.stored).length, MAX_L0_TIMING_TOKENS);
  assert.equal(storage.stored.unrelated, 'setting');
});
