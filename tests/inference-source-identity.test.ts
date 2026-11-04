import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInferenceSourceSnapshot } from '../scripts/inference-source-identity.mjs';

async function sourceFixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'babel-inference-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content: Record<string, string> = {
    'src/core/example.ts': 'export const value = 1;',
    'package.json': '{"name":"source-fixture"}', 'package-lock.json': '{}', 'esbuild.config.mjs': 'export {};',
    'tsconfig.json': '{}',
    'scripts/build-cache.mjs': 'export {};', 'scripts/inference-runtime-build.mjs': 'export {};',
    'scripts/e2e-tag-parity.ts': 'export {};',
    'scripts/build-inference-backend.mjs': 'export {};',
    'scripts/inference-source-identity.mjs': await readFile(new URL('../scripts/inference-source-identity.mjs', import.meta.url), 'utf8')
  };
  for (const name of ['babel-babel-runtime', 'babel-extension-frontend', 'babel-inference-core', 'babel-ort-webgpu', 'babel-lfm3', 'babel-zipenhancer', 'babel-inference-runtime']) {
    content[`node_modules/@nominy/${name}/package.json`] = JSON.stringify({ name: `@nominy/${name}` });
    content[`node_modules/@nominy/${name}/src/index.mjs`] = 'export const integration = 1;';
  }
  for (const [relative, value] of Object.entries(content)) {
    const filename = path.join(root, relative);
    await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, value);
  }
  return root;
}

test('source snapshot binds actual source and installed integration bytes, not generated release metadata', async t => {
  const root = await sourceFixture(t), progress: number[] = [];
  const first = await readInferenceSourceSnapshot({ rootDir: root, onProgress: (value: { completedFiles: number }) => progress.push(value.completedFiles) });
  const canonical = JSON.stringify({ files: first.files, schema: first.schema });
  assert.equal(first.sha256, createHash('sha256').update(canonical).digest('hex'));
  assert.equal(progress.at(-1), Object.keys(first.files).length);
  await writeFile(path.join(root, 'model-release.json'), '{"promotion":"metadata only"}');
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist/entry.js'), 'generated');
  await mkdir(path.join(root, 'node_modules/@nominy/babel-babel-runtime/node_modules/ignored'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/@nominy/babel-babel-runtime/node_modules/ignored/index.js'), 'not traversed');
  assert.equal((await readInferenceSourceSnapshot({ rootDir: root })).sha256, first.sha256);
  await writeFile(path.join(root, 'node_modules/@nominy/babel-babel-runtime/src/index.mjs'), 'export const integration = 2;');
  const changedIntegration = await readInferenceSourceSnapshot({ rootDir: root });
  assert.notEqual(changedIntegration.sha256, first.sha256);
  await writeFile(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"useDefineForClassFields":true}}');
  const changedBuild = await readInferenceSourceSnapshot({ rootDir: root });
  assert.notEqual(changedBuild.sha256, changedIntegration.sha256);
  // Inference packages (decoding, record assembly) are application source too.
  await writeFile(path.join(root, 'node_modules/@nominy/babel-inference-core/src/index.mjs'), 'export const integration = 3;');
  const changedCore = await readInferenceSourceSnapshot({ rootDir: root });
  assert.notEqual(changedCore.sha256, changedBuild.sha256);
  await writeFile(path.join(root, 'node_modules/@nominy/babel-inference-runtime/src/index.mjs'), 'export const integration = 4;');
  assert.notEqual((await readInferenceSourceSnapshot({ rootDir: root })).sha256, changedCore.sha256);
});

test('native Python bytecode caches do not change browser identity, but neighboring source still does', async t => {
  const root = await sourceFixture(t);
  const first = await readInferenceSourceSnapshot({ rootDir: root });
  const cache = path.join(root, 'node_modules/@nominy/babel-zipenhancer/tools/__pycache__');
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, 'exporter.cpython-312.pyc'), Uint8Array.of(1, 2, 3));
  assert.equal((await readInferenceSourceSnapshot({ rootDir: root })).sha256, first.sha256);
  await writeFile(path.join(cache, 'source.mjs'), 'export const changed = true;');
  assert.notEqual((await readInferenceSourceSnapshot({ rootDir: root })).sha256, first.sha256);
});

test('only explicitly named installed package roots may be workspace links; inner escapes fail closed', async t => {
  const root = await sourceFixture(t), external = await mkdtemp(path.join(tmpdir(), 'babel-source-package-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(path.join(external, 'package.json'), JSON.stringify({ name: '@nominy/babel-babel-runtime' }));
  await writeFile(path.join(external, 'index.mjs'), 'export const integration = 3;');
  const installed = path.join(root, 'node_modules/@nominy/babel-babel-runtime');
  await rm(installed, { recursive: true, force: true });
  await symlink(external, installed, process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok((await readInferenceSourceSnapshot({ rootDir: root })).files['node_modules/@nominy/babel-babel-runtime/index.mjs']);
  await symlink(external, path.join(root, 'src/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readInferenceSourceSnapshot({ rootDir: root }), /symlink/);
});

test('pinned shared checkout attributes produce identical actual source bytes across Git platform defaults', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'babel-source-checkout-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, 'source');
  await mkdir(source);
  const attributes = fileURLToPath(new URL('../.github/actions/checkout-private-dependencies/shared.gitattributes', import.meta.url)).replaceAll('\\', '/');
  const files: Record<string, string> = {
    'packages/babel-babel-runtime/package.json': '{"name":"@nominy/babel-babel-runtime"}\n',
    'packages/babel-babel-runtime/src/index.d.ts': 'export {};\n',
    'packages/babel-babel-runtime/src/index.mjs': 'export const runtime = 1;\n',
    'packages/babel-babel-runtime/src/review-grading.mjs': 'export const grade = 1;\n',
    'packages/babel-babel-runtime/src/other.mjs': 'export const other = 1;\n',
    'packages/babel-extension-frontend/package.json': '{"name":"@nominy/babel-extension-frontend"}\n',
    'packages/babel-extension-frontend/src/components.mjs': 'export const components = 1;\n',
    'packages/babel-extension-frontend/src/index.mjs': 'export const frontend = 1;\n',
    'packages/babel-extension-frontend/src/other.mjs': 'export const other = 1;\n'
  };
  for (const [relative, value] of Object.entries(files)) {
    const filename = path.join(source, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, value);
  }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(source, 'init', '-q');
  git(source, '-c', 'core.autocrlf=false', 'add', '.');
  git(source, '-c', 'user.name=Source Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const snapshots = [];
  for (const autocrlf of ['true', 'false']) {
    const checkout = path.join(workspace, autocrlf);
    git(workspace, 'clone', '-q', '--no-checkout', '-c', `core.attributesfile=${attributes}`,
      '-c', `core.autocrlf=${autocrlf}`, source, checkout);
    git(checkout, 'checkout', '-q', '--detach', 'HEAD');
    for (const [relative, value] of Object.entries(files)) {
      const expected = relative.endsWith('/other.mjs') ? value : value.replaceAll('\n', '\r\n');
      assert.equal(await readFile(path.join(checkout, relative), 'utf8'), expected, `${autocrlf}: ${relative}`);
    }
    const root = await sourceFixture(t);
    for (const name of ['babel-babel-runtime', 'babel-extension-frontend']) {
      const installed = path.join(root, 'node_modules/@nominy', name);
      await rm(installed, { recursive: true, force: true });
      await cp(path.join(checkout, 'packages', name), installed, { recursive: true });
    }
    snapshots.push(await readInferenceSourceSnapshot({ rootDir: root }));
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
});
