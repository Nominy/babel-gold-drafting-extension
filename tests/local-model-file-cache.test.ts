import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_CACHE_CHUNK_BYTES, copyModelResponseChunks, isCachedModelFileComplete,
  openCachedModelFile, storeModelFileChunks
} from '../src/core/local-model-file-cache';

class MemoryCache {
  readonly entries = new Map<string, { bytes: ArrayBuffer; headers: Headers; status: number }>();
  async match(url: string): Promise<Response | undefined> {
    const entry = this.entries.get(url);
    return entry ? new Response(entry.bytes, { headers: entry.headers, status: entry.status }) : undefined;
  }
  async put(url: string, response: Response): Promise<void> {
    this.entries.set(url, { bytes: await response.arrayBuffer(), headers: response.headers, status: response.status });
  }
  async delete(url: string): Promise<boolean> { return this.entries.delete(url); }
  async keys(): Promise<Request[]> { return [...this.entries.keys()].map(url => new Request(url)); }
}

const url = 'https://models.example.test/model.onnx';
const file = { path: 'model.onnx', bytes: 4 };
const data = new Uint8Array([1, 2, 3, 4]);
const legacySha = 'a'.repeat(64);
const legacyUrl = `https://babel-model-cache.invalid/chunks-v1/${legacySha}/0`;

async function legacyDescriptor(cache: Cache, bytes = file.bytes, complete = true): Promise<void> {
  await cache.put(url, new Response(JSON.stringify({
    schema: 'babel-model-chunks-v1', path: file.path, bytes, sha256: legacySha,
    chunkBytes: MODEL_CACHE_CHUNK_BYTES, complete,
    chunks: [{ bytes: Math.min(bytes, MODEL_CACHE_CHUNK_BYTES), sha256: 'not-a-checksum' }]
  }), { headers: { 'x-babel-model-storage': 'babel-model-chunks-v1' } }));
}

test('new cached files need no digest and ignore informational file hashes', async () => {
  for (const metadata of [file, { ...file, sha256: 'not-the-content-hash' }]) {
    const cache = new MemoryCache() as unknown as Cache;
    await storeModelFileChunks(cache, url, metadata, async () => data, async () => undefined);
    assert.equal(await isCachedModelFileComplete(cache, url, file), true);
    const descriptor = await (await cache.match(url))!.json();
    assert.equal(descriptor.sha256, undefined);
    assert.deepEqual(descriptor.chunks, [{ bytes: data.byteLength }]);
    const response = await openCachedModelFile(cache, url, file);
    assert.ok(response);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), data);
  }
});

test('legacy chunk hashes remain opaque storage keys after metadata hashes change or disappear', async () => {
  const cache = new MemoryCache() as unknown as Cache;
  await legacyDescriptor(cache);
  await cache.put(legacyUrl, new Response(data));
  for (const metadata of [file, { ...file, sha256: 'changed' }]) {
    assert.equal(await isCachedModelFileComplete(cache, url, metadata), true);
    const response = await openCachedModelFile(cache, url, metadata);
    assert.ok(response);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), data);
    await storeModelFileChunks(cache, url, metadata, async () => {
      throw new Error('A complete legacy file must not be downloaded again');
    }, async () => undefined);
  }
  const saved = await (await cache.match(url))!.json();
  assert.equal(saved.sha256, legacySha);
  assert.deepEqual(saved.chunks, [{ bytes: data.byteLength }]);
});

test('a partial legacy file resumes from its saved prefix without checking chunk hashes', async () => {
  const cache = new MemoryCache() as unknown as Cache;
  const largeFile = { path: file.path, bytes: MODEL_CACHE_CHUNK_BYTES + 1 };
  await legacyDescriptor(cache, largeFile.bytes, false);
  await cache.put(legacyUrl, new Response(new Uint8Array(MODEL_CACHE_CHUNK_BYTES)));
  const requests: Array<[number, number]> = [];
  await storeModelFileChunks(cache, url, largeFile, async (offset, count) => {
    requests.push([offset, count]);
    return new Uint8Array([7]);
  }, async () => undefined);
  assert.deepEqual(requests, [[MODEL_CACHE_CHUNK_BYTES, 1]]);
  assert.equal(await isCachedModelFileComplete(cache, url, largeFile), true);
});

test('contract C-MODEL-2: STOP retains a durable prefix and does not activate an incomplete download', async () => {
  const cache = new MemoryCache() as unknown as Cache;
  const largeFile = { path: file.path, bytes: MODEL_CACHE_CHUNK_BYTES + 1 };
  const controller = new AbortController();
  await assert.rejects(storeModelFileChunks(cache, url, largeFile, async (_offset, count) => new Uint8Array(count), async progress => {
    if (progress.phase === 'saving') controller.abort();
  }, controller.signal), (error: Error) => error.name === 'AbortError');
  assert.equal(await isCachedModelFileComplete(cache, url, largeFile), false);
  const descriptor = await (await cache.match(url))!.json();
  assert.deepEqual(descriptor.chunks, [{ bytes: MODEL_CACHE_CHUNK_BYTES }]);
  const offsets: number[] = [];
  await storeModelFileChunks(cache, url, largeFile, async (offset, count) => {
    offsets.push(offset);
    return new Uint8Array(count);
  }, async () => undefined);
  assert.deepEqual(offsets, [MODEL_CACHE_CHUNK_BYTES]);
  assert.equal(await isCachedModelFileComplete(cache, url, largeFile), true);
});

test('cached raw files and legacy chunks still reject truncated or oversized bodies', async () => {
  for (const length of [3, 5]) {
    for (const chunked of [false, true]) {
      const cache = new MemoryCache() as unknown as Cache;
      if (chunked) await legacyDescriptor(cache);
      await cache.put(chunked ? legacyUrl : url, new Response(new Uint8Array(length)));
      const response = await openCachedModelFile(cache, url, file);
      assert.ok(response);
      await assert.rejects(response.arrayBuffer(), /truncated|invalid length/);
    }
  }
});

test('contract C-MODEL-1: copying a truncated or oversized whole file never marks it complete', async () => {
  for (const length of [3, 5]) {
    const cache = new MemoryCache() as unknown as Cache;
    await assert.rejects(copyModelResponseChunks(cache, url, file, new Response(new Uint8Array(length)), async () => undefined),
      /truncated|invalid length/);
    assert.equal(await isCachedModelFileComplete(cache, url, file), false);
  }
});

test('resuming a damaged chunk retains only the complete prefix for a later retry', async () => {
  const cache = new MemoryCache() as unknown as Cache;
  await legacyDescriptor(cache);
  await cache.put(legacyUrl, new Response(new Uint8Array(3)));
  await assert.rejects(storeModelFileChunks(cache, url, file, async () => data, async () => undefined), /damaged/);
  assert.equal(await isCachedModelFileComplete(cache, url, file), false);
  assert.deepEqual((await (await cache.match(url))!.json()).chunks, []);
  await storeModelFileChunks(cache, url, file, async () => data, async () => undefined);
  assert.equal(await isCachedModelFileComplete(cache, url, file), true);
});
