import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOrtJsepBuildOptions } from '@nominy/babel-ort-webgpu/build';
import { readOrtRuntimeSnapshot } from '@nominy/babel-ort-webgpu/identity';

// Gold composes two independent runtimes: patched 1.29 JSEP and the prebuilt 1.30
// native-WebGPU LFM decoder. Only the latter's assets remain application-owned.
const lfmPackage = 'onnxruntime-web-lfm3';
const lfmVersion = '1.30.0';
const lfmRoot = path.resolve(path.dirname(fileURLToPath(import.meta.resolve(`${lfmPackage}/webgpu`))), '..');
export const ortLfm3RuntimeAssetNames = Object.freeze(['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']);
export function resolveOrtLfm3RuntimeAsset(name) {
  if (!ortLfm3RuntimeAssetNames.includes(name)) throw new Error(`Unknown LFM3 runtime asset: ${name}`);
  return path.join(lfmRoot, 'dist', name);
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function readLfmRuntimeSnapshot() {
  const metadataBytes = await readFile(path.join(lfmRoot, 'package.json'));
  const metadata = JSON.parse(metadataBytes);
  if (metadata.name !== 'onnxruntime-web' || metadata.version !== lfmVersion) {
    throw new Error(`Unexpected ${lfmPackage} resolution: ${metadata.name}@${metadata.version}`);
  }
  const files = [[`${lfmPackage}/package.json`, digest(metadataBytes)]];
  for (const name of ['ort.webgpu.min.mjs', ...ortLfm3RuntimeAssetNames]) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path.join(lfmRoot, 'dist', name))) hash.update(chunk);
    files.push([`${lfmPackage}/dist/${name}`, hash.digest('hex')]);
  }
  files.push(['babel/scripts/inference-runtime-build.mjs', digest(await readFile(fileURLToPath(import.meta.url)))]);
  const manifest = { versions: { [lfmPackage]: metadata.version }, files };
  return { ...manifest, sha256: digest(JSON.stringify(manifest)) };
}
function composeIdentity(jsep, lfm, baseline) {
  const files = [...jsep.files, ...lfm.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const manifest = { schema: 'babel-ort-runtime-build-v1', versions: { ...jsep.versions, ...lfm.versions },
    defines: jsep.defines, transforms: { baseline: Boolean(baseline) }, files };
  return Object.freeze({ ...manifest, sha256: digest(JSON.stringify(manifest)) });
}
export async function readInferenceRuntimeSnapshot({ baseline = false, profile = false } = {}) {
  const [jsep, lfm] = await Promise.all([readOrtRuntimeSnapshot({ baseline, profile }), readLfmRuntimeSnapshot()]);
  const identity = composeIdentity(jsep.identity, lfm, baseline);
  const instrumentation = Object.freeze({ profile: Boolean(profile),
    sha256: digest(JSON.stringify({ schema: 'babel-ort-instrumentation-v1', runtimeBuildSha256: identity.sha256, profile: Boolean(profile) })) });
  return { identity, instrumentation };
}
const [initialJsep, initialLfm] = await Promise.all([readOrtRuntimeSnapshot(), readLfmRuntimeSnapshot()]);
export const inferenceRuntimeBuildIdentity = composeIdentity(initialJsep.identity, initialLfm, false);
export function createInferenceRuntimeBuildOptions({ baseline = false, profile = false } = {}) {
  const jsep = createOrtJsepBuildOptions({ baseline, profile });
  const identity = composeIdentity(initialJsep.identity, initialLfm, baseline);
  let activeBuilds = 0, wave;
  return { ...jsep,
    // The package guards its exact 1.29 inventory at every build start. This
    // application plugin independently guards 1.30 and the composition adapter.
    plugins: [...jsep.plugins, { name: 'babel-inference-runtime-composition', setup(build) {
      build.onStart(async () => {
        if (activeBuilds++ === 0) wave = readLfmRuntimeSnapshot();
        if ((await wave).sha256 !== initialLfm.sha256) {
          throw new Error('LFM3 backend identity changed after build initialization. Restart the build/watch process before compiling this runtime.');
        }
      });
      build.onEnd(() => { activeBuilds--; });
    } }],
    define: { ...jsep.define, __BABEL_ORT_RUNTIME_BUILD_SHA256__: JSON.stringify(identity.sha256) }
  };
}
export const inferenceRuntimeBuildOptions = createInferenceRuntimeBuildOptions();
