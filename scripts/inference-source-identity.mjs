import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const packages = ['@nominy/babel-babel-runtime', '@nominy/babel-extension-frontend', '@nominy/babel-inference-core',
  '@nominy/babel-ort-webgpu', '@nominy/babel-lfm3', '@nominy/babel-zipenhancer', '@nominy/babel-inference-runtime'];
const buildFiles = ['package.json', 'package-lock.json', 'tsconfig.json', 'esbuild.config.mjs', 'scripts/build-cache.mjs',
  'scripts/inference-runtime-build.mjs',
  'scripts/build-inference-backend.mjs', 'scripts/inference-source-identity.mjs', 'scripts/e2e-tag-parity.ts'];
const digest = value => createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const inside = (root, filename) => {
  const relative = path.relative(root, filename);
  return relative === '' || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
};

/** Actual application bytes, not generated release/receipt metadata or a dependency-version claim.
 * Only the named package roots (`packages`) may resolve outside W. No nested package walk or inner symlink is accepted.
 * Optional progress reports source bytes/files; callers own their psmux/logging lifecycle. */
export async function readInferenceSourceSnapshot({ rootDir = defaultRoot, onProgress } = {}) {
  const root = await realpath(rootDir), inventory = [];
  async function add(filename, key, boundary) {
    const info = await lstat(filename);
    if (info.isSymbolicLink() || !info.isFile() || !inside(boundary, await realpath(filename))) throw new Error(`Non-regular or escaping inference source: ${key}`);
    inventory.push({ filename, key, bytes: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino });
  }
  async function walk(directory, prefix, boundary, dependency = false) {
    if (!inside(boundary, await realpath(directory))) throw new Error(`Inference source directory escapes its declared root: ${prefix}`);
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (dependency && (entry.name === 'node_modules' || entry.name === '.git')) continue;
      const filename = path.join(directory, entry.name), key = `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`Inner symlink is not an inference source: ${key}`);
      if (entry.isDirectory()) await walk(filename, key, boundary, dependency);
      else if (entry.isFile()) {
        // Native exporter imports create bytecode caches; these are not browser source inputs.
        if (dependency && entry.name.endsWith('.pyc')) continue;
        await add(filename, key, boundary);
      }
      else throw new Error(`Non-regular inference source: ${key}`);
    }
  }
  const sourceRoot = path.join(root, 'src');
  if ((await lstat(sourceRoot)).isSymbolicLink()) throw new Error('src must be a regular project directory.');
  await walk(sourceRoot, 'src', root);
  for (const relative of buildFiles) await add(path.join(root, relative), relative, root);
  for (const name of packages) {
    // Only these explicitly named installation roots may be legitimate workspace links.
    const packageRoot = await realpath(path.join(root, 'node_modules', ...name.split('/')));
    const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    if (manifest.name !== name) throw new Error(`Installed application package identity mismatch: ${name}`);
    await walk(packageRoot, `node_modules/${name}`, packageRoot, true);
  }
  inventory.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const files = {}, totalBytes = inventory.reduce((sum, item) => sum + item.bytes, 0);
  let completedBytes = 0, completedFiles = 0;
  for (const item of inventory) {
    if (Object.hasOwn(files, item.key)) throw new Error(`Duplicate inference source key: ${item.key}`);
    const hasher = createHash('sha256');
    let fileBytes = 0;
    for await (const chunk of createReadStream(item.filename, { highWaterMark: 1024 * 1024 })) {
      hasher.update(chunk); fileBytes += chunk.byteLength; completedBytes += chunk.byteLength;
      onProgress?.({ path: item.key, fileBytes, fileTotalBytes: item.bytes, completedBytes, totalBytes, completedFiles, totalFiles: inventory.length });
    }
    const after = await stat(item.filename);
    if (fileBytes !== item.bytes || after.size !== item.bytes || after.mtimeMs !== item.mtimeMs || after.ctimeMs !== item.ctimeMs || after.ino !== item.ino) {
      throw new Error(`Inference source changed while hashing: ${item.key}`);
    }
    files[item.key] = hasher.digest('hex'); completedFiles++;
    onProgress?.({ path: item.key, fileBytes, fileTotalBytes: item.bytes, completedBytes, totalBytes, completedFiles, totalFiles: inventory.length });
  }
  const value = { schema: 'babel-e2e-inference-sources-v1', files };
  return { ...value, sha256: digest(canonical(value)) };
}

/** Esbuild injection is recomputed after prepare and on every watch rebuild; no stale define is reused. */
export function inferenceSourceIdentityPlugin(rootDir = defaultRoot) {
  const injectionPath = path.resolve(rootDir, 'scripts/inference-source-identity.mjs');
  let pending = null;
  return { name: 'babel-inference-source-identity', setup(build) {
    let snapshot;
    build.onStart(async () => {
      if (!pending) {
        let lastProgress = 0;
        pending = readInferenceSourceSnapshot({ rootDir, onProgress: progress => {
          if (Date.now() - lastProgress >= 1000 || progress.completedFiles === progress.totalFiles) {
            lastProgress = Date.now();
            console.log(`${new Date().toISOString()} inference-source-identity ${progress.completedFiles}/${progress.totalFiles} files ${progress.completedBytes}/${progress.totalBytes} bytes`);
          }
        } }).finally(() => { pending = null; });
      }
      snapshot = await pending;
    });
    build.onLoad({ filter: /inference-source-identity\.mjs$/ }, args => {
      if (path.resolve(args.path) !== injectionPath) return;
      if (!snapshot) throw new Error('Application source identity was not computed before compilation.');
      const watchFiles = Object.keys(snapshot.files).map(relative => path.join(rootDir, ...relative.split('/')));
      return { contents: `export const __BABEL_APPLICATION_SOURCE_SHA256__ = ${JSON.stringify(snapshot.sha256)};`, loader: 'js',
        watchFiles, watchDirs: [...new Set(watchFiles.map(filename => path.dirname(filename)))] };
    });
  } };
}
