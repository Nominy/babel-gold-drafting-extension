import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SCHEMA = 'babel-gold-build-cache-v1';

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Full verification: every input is hashed and every output copied. */
export const uncachedBuildInputs = {
  sha256: sha256File,
  async copy(source, target) {
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
  },
  async save() {}
};

// Any content edit or replacement changes size/mtime/ctime or the file identity.
const fileState = ({ dev, ino, size, mtimeMs, ctimeMs }) => `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

async function stateOrNull(file) {
  try { return fileState(await stat(file)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/**
 * Development builds reuse digests of unchanged inputs and skip copies whose source and
 * previously written target are both unchanged. The cache never substitutes for checks:
 * callers still compare every digest against its pinned value.
 */
export async function openBuildCache(rootDir) {
  // node_modules may be shared through a junction (E2E staging), so scope the record to this checkout.
  const scope = createHash('sha256').update(path.resolve(rootDir)).digest('hex').slice(0, 16);
  const cacheFile = path.join(rootDir, `node_modules/.cache/babel-gold-build/inputs-${scope}.json`);
  let hashes = {}, copies = {};
  try {
    const saved = JSON.parse(await readFile(cacheFile, 'utf8'));
    if (saved.schema === SCHEMA) ({ hashes, copies } = saved);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  let dirty = false;
  const id = file => path.relative(rootDir, file).replaceAll('\\', '/');
  return {
    async sha256(file) {
      const state = fileState(await stat(file)), known = hashes[id(file)];
      if (known?.state === state) return known.sha256;
      const sha256 = await sha256File(file);
      hashes[id(file)] = { state, sha256 };
      dirty = true;
      return sha256;
    },
    async copy(source, target) {
      const [sourceState, targetState] = await Promise.all([stateOrNull(source), stateOrNull(target)]);
      const known = copies[id(target)];
      if (targetState && known?.source === sourceState && known.target === targetState) return;
      await uncachedBuildInputs.copy(source, target);
      copies[id(target)] = { source: sourceState, target: await stateOrNull(target) };
      dirty = true;
    },
    async save() {
      if (!dirty) return;
      await mkdir(path.dirname(cacheFile), { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ schema: SCHEMA, hashes, copies }));
      await rename(temporary, cacheFile);
      dirty = false;
    }
  };
}

/** Remove outputs a previous build owned but the current build no longer ships. */
export async function pruneDirectory(directory, keep) {
  const names = new Set(keep);
  let entries;
  try { entries = await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await Promise.all(entries.filter(name => !names.has(name))
    .map(name => rm(path.join(directory, name), { recursive: true, force: true })));
}
