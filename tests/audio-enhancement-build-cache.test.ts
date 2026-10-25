import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openBuildCache, pruneDirectory, sha256File, uncachedBuildInputs } from '../scripts/build-cache.mjs';

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'babel-build-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('development digest records survive reopen and invalidate when an input changes', async t => {
  const root = await fixture(t), source = path.join(root, 'weights.bin');
  await writeFile(source, 'first verified input');
  const cold = await openBuildCache(root);
  const initial = await cold.sha256(source);
  assert.equal(initial, await sha256File(source));
  await cold.save();

  const warm = await openBuildCache(root);
  assert.equal(await warm.sha256(source), initial);
  await writeFile(source, 'a changed verified input with a different length');
  const changed = await warm.sha256(source);
  assert.notEqual(changed, initial);
  assert.equal(changed, await uncachedBuildInputs.sha256(source));
  await warm.save();
  assert.equal(await (await openBuildCache(root)).sha256(source), changed);
});

test('cached copies preserve unchanged outputs and repair changed, missing and stale-source outputs', async t => {
  const root = await fixture(t), source = path.join(root, 'source.bin'), target = path.join(root, 'dist/runtime.bin');
  await writeFile(source, 'first input');
  const cold = await openBuildCache(root);
  await cold.copy(source, target);
  await cold.save();
  const before = await stat(target);
  const warm = await openBuildCache(root);
  await warm.copy(source, target);
  const after = await stat(target);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ctimeMs, before.ctimeMs);
  assert.equal(await readFile(target, 'utf8'), 'first input');

  await writeFile(target, 'corrupted destination with a different length');
  await warm.copy(source, target);
  assert.equal(await readFile(target, 'utf8'), 'first input');
  await writeFile(source, 'changed source');
  await warm.copy(source, target);
  assert.equal(await readFile(target, 'utf8'), 'changed source');
  await rm(target);
  await warm.copy(source, target);
  assert.equal(await readFile(target, 'utf8'), 'changed source');
});

test('asset pruning removes obsolete owned files and directories but retains the selected runtime', async t => {
  const root = await fixture(t), output = path.join(root, 'dist/vendor/ort');
  await pruneDirectory(output, []);
  await mkdir(path.join(output, 'obsolete'), { recursive: true });
  await writeFile(path.join(output, 'obsolete/nested.wasm'), 'old');
  await writeFile(path.join(output, 'unused.wasm'), 'old');
  await writeFile(path.join(output, 'ort-wasm-simd-threaded.jsep.wasm'), 'keep');
  await pruneDirectory(output, ['ort-wasm-simd-threaded.jsep.wasm']);
  assert.deepEqual(await readdir(output), ['ort-wasm-simd-threaded.jsep.wasm']);
  assert.equal(await readFile(path.join(output, 'ort-wasm-simd-threaded.jsep.wasm'), 'utf8'), 'keep');
});
