export const MODEL_CACHE_CHUNK_BYTES = 16 * 1024 * 1024;
const STORAGE_HEADER = 'x-babel-model-storage';
const STORAGE_SCHEMA = 'babel-model-chunks-v1';

export interface ModelCacheFile {
  path: string;
  bytes: number;
  sha256?: string;
}
interface StoredChunk { bytes: number }
interface ChunkFile extends ModelCacheFile {
  schema: typeof STORAGE_SCHEMA;
  chunkBytes: typeof MODEL_CACHE_CHUNK_BYTES;
  chunkKey?: string;
  complete: boolean;
  chunks: StoredChunk[];
}
export interface ModelCacheProgress {
  phase: 'downloading' | 'verifying' | 'saving';
  fileBytes: number;
  fileTotalBytes: number;
}

function chunkUrl(file: ChunkFile, index: number): string {
  // Old descriptors use their stored SHA as an opaque cache key, never as a checksum.
  const prefix = file.chunkKey === undefined && file.sha256 !== undefined
    ? `chunks-v1/${file.sha256}` : `files-v1/${file.chunkKey ?? encodeURIComponent(file.path)}`;
  return `https://babel-model-cache.invalid/${prefix}/${index}`;
}
function stop(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Model download stopped. Saved chunks are retained; click Download to resume.', 'AbortError');
}
function decode(value: unknown, file: ModelCacheFile): ChunkFile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const stored = value as Partial<ChunkFile>;
  if (stored.schema !== STORAGE_SCHEMA || stored.path !== file.path || stored.bytes !== file.bytes ||
      stored.chunkBytes !== MODEL_CACHE_CHUNK_BYTES || typeof stored.complete !== 'boolean' ||
      !Array.isArray(stored.chunks) || stored.chunks.length > Math.ceil(file.bytes / MODEL_CACHE_CHUNK_BYTES)) return null;
  const chunks: StoredChunk[] = [];
  for (const [index, chunk] of stored.chunks.entries()) {
    const bytes = Math.min(MODEL_CACHE_CHUNK_BYTES, file.bytes - index * MODEL_CACHE_CHUNK_BYTES);
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk) || chunk.bytes !== bytes) return null;
    chunks.push({ bytes });
  }
  if (stored.complete && chunks.length !== Math.ceil(file.bytes / MODEL_CACHE_CHUNK_BYTES)) return null;
  return { path: file.path, bytes: file.bytes,
    ...(typeof stored.sha256 === 'string' ? { sha256: stored.sha256 } : {}),
    ...(typeof stored.chunkKey === 'string' ? { chunkKey: stored.chunkKey } : {}),
    schema: STORAGE_SCHEMA, chunkBytes: MODEL_CACHE_CHUNK_BYTES, complete: stored.complete, chunks };
}
async function descriptor(cache: Cache, url: string, file: ModelCacheFile): Promise<ChunkFile | null> {
  const response = await cache.match(url);
  if (!response?.ok || response.headers.get(STORAGE_HEADER) !== STORAGE_SCHEMA) return null;
  try { return decode(await response.json(), file); } catch { return null; }
}
async function saveDescriptor(cache: Cache, url: string, value: ChunkFile): Promise<void> {
  await cache.put(url, new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json', [STORAGE_HEADER]: STORAGE_SCHEMA }
  }));
}
export async function isCachedModelFileComplete(
  cache: Cache, url: string, file: ModelCacheFile, keys?: ReadonlySet<string>
): Promise<boolean> {
  const response = await cache.match(url);
  if (!response?.ok) return false;
  if (response.headers.get(STORAGE_HEADER) !== STORAGE_SCHEMA) return true;
  let stored: ChunkFile | null;
  try { stored = decode(await response.json(), file); } catch { return false; }
  if (!stored?.complete) return false;
  const available = keys ?? new Set((await cache.keys()).map(request => request.url));
  return stored.chunks.every((_chunk, index) => available.has(chunkUrl(stored, index)));
}

export async function openCachedModelFile(cache: Cache, url: string, file: ModelCacheFile): Promise<Response | null> {
  const response = await cache.match(url);
  if (!response?.ok) return null;
  let stored: ChunkFile | null = null;
  if (response.headers.get(STORAGE_HEADER) === STORAGE_SCHEMA) {
    try { stored = decode(await response.json(), file); } catch { return null; }
    if (!stored?.complete) return null;
  }
  const chunks = stored?.chunks ?? [{ bytes: file.bytes }];
  let index = 0, readBytes = 0, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (!reader) {
            if (index === chunks.length) { controller.close(); return; }
            const part = stored ? await cache.match(chunkUrl(stored, index)) : response;
            if (!part?.ok || !part.body) throw new Error(`Cached model chunk is missing: ${file.path} (${index + 1}/${chunks.length})`);
            reader = part.body.getReader(); readBytes = 0;
          }
          const value = await reader.read();
          if (value.done) {
            if (readBytes !== chunks[index].bytes) throw new Error(`Cached model chunk is truncated: ${file.path} (${index + 1})`);
            reader.releaseLock(); reader = undefined; index++; continue;
          }
          readBytes += value.value.byteLength;
          if (readBytes > chunks[index].bytes) throw new Error(`Cached model chunk has invalid length: ${file.path} (${index + 1})`);
          controller.enqueue(value.value); return;
        }
      } catch (error) { await reader?.cancel().catch(() => undefined); controller.error(error); }
    },
    async cancel(reason) { await reader?.cancel(reason); }
  });
  return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.bytes) } });
}

/** Each completed, length-checked part is durable before progress advances. */
export async function storeModelFileChunks(
  cache: Cache, url: string, file: ModelCacheFile,
  loadChunk: (offset: number, bytes: number) => Promise<Uint8Array<ArrayBuffer>>,
  progress: (value: ModelCacheProgress) => Promise<void>, signal?: AbortSignal
): Promise<void> {
  let stored = await descriptor(cache, url, file);
  if (!stored) stored = { path: file.path, bytes: file.bytes, chunkKey: encodeURIComponent(file.path),
    schema: STORAGE_SCHEMA, chunkBytes: MODEL_CACHE_CHUNK_BYTES, complete: false, chunks: [] };
  let offset = 0;
  // Retain complete saved parts, while rejecting truncated data before activation.
  for (let index = 0; index < stored.chunks.length; index++) {
    stop(signal);
    const response = await cache.match(chunkUrl(stored, index));
    if (!response?.ok) { stored.chunks.length = index; stored.complete = false; await saveDescriptor(cache, url, stored); break; }
    const bytes = new Uint8Array(await response.arrayBuffer()), expected = stored.chunks[index];
    if (bytes.byteLength !== expected.bytes) {
      await cache.delete(chunkUrl(stored, index));
      stored.chunks.length = index; stored.complete = false; await saveDescriptor(cache, url, stored);
      throw new Error(`Cached model chunk has invalid length: ${file.path} (${index + 1}). Click Download to resume from the retained prefix.`);
    }
    offset += bytes.byteLength;
    await progress({ phase: 'verifying', fileBytes: offset, fileTotalBytes: file.bytes });
  }
  stored.complete = false;
  await saveDescriptor(cache, url, stored);
  while (offset < file.bytes) {
    stop(signal);
    const count = Math.min(MODEL_CACHE_CHUNK_BYTES, file.bytes - offset);
    await progress({ phase: 'downloading', fileBytes: offset, fileTotalBytes: file.bytes });
    const bytes = await loadChunk(offset, count);
    if (bytes.byteLength !== count) throw new Error(`Local model file ${file.path} has size ${bytes.byteLength}; expected chunk size ${count}`);
    await progress({ phase: 'saving', fileBytes: offset + bytes.byteLength, fileTotalBytes: file.bytes });
    const index = stored.chunks.length;
    try {
      await cache.put(chunkUrl(stored, index), new Response(bytes, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) }
      }));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to save model chunk ${index + 1} for ${file.path}. Check available disk/browser storage. ${detail}`, { cause: error });
    }
    stored.chunks.push({ bytes: bytes.byteLength });
    offset += bytes.byteLength;
    await saveDescriptor(cache, url, stored);
    await progress({ phase: 'saving', fileBytes: offset, fileTotalBytes: file.bytes });
  }
  stop(signal);
  stored.complete = true;
  await saveDescriptor(cache, url, stored);
}

/** Stream an existing file into bounded entries without a giant Cache.put or clone buffer. */
export async function copyModelResponseChunks(
  cache: Cache, url: string, file: ModelCacheFile, response: Response,
  progress: (value: ModelCacheProgress) => Promise<void>, signal?: AbortSignal
): Promise<void> {
  if (!response.body) throw new Error(`Cached model file is unreadable: ${file.path}`);
  const reader = response.body.getReader();
  let pending: Uint8Array | undefined, pendingAt = 0, position = 0;
  try {
    await storeModelFileChunks(cache, url, file, async (offset, count) => {
      const output = new Uint8Array(count);
      let used = 0;
      while (used < count) {
        stop(signal);
        if (!pending || pendingAt === pending.byteLength) {
          const next = await reader.read();
          if (next.done) throw new Error(`Cached model file is truncated: ${file.path}`);
          pending = next.value; pendingAt = 0;
        }
        if (position < offset) {
          const skip = Math.min(offset - position, pending.byteLength - pendingAt);
          pendingAt += skip; position += skip; continue;
        }
        const take = Math.min(count - used, pending.byteLength - pendingAt);
        output.set(pending.subarray(pendingAt, pendingAt + take), used);
        pendingAt += take; used += take; position += take;
      }
      if (position === file.bytes) {
        if (pending && pendingAt !== pending.byteLength) throw new Error(`Cached model file has invalid length: ${file.path}`);
        for (;;) {
          stop(signal);
          const next = await reader.read();
          if (next.done) break;
          if (next.value.byteLength) throw new Error(`Cached model file has invalid length: ${file.path}`);
        }
      }
      return output;
    }, progress, signal);
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
