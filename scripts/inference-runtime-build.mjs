import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createOrtJsepBuildOptions } from '@nominy/babel-ort-webgpu/build';
import { readOrtRuntimeSnapshot } from '@nominy/babel-ort-webgpu/identity';
import { readOrtLfm3RuntimeSnapshot } from '@nominy/babel-lfm3/identity';
import { ortLfm3BuildPlugin } from '@nominy/babel-lfm3/build';

// Compose independently owned 1.29 JSEP and 1.30 native-WebGPU inventories.
// The composition adapter itself is guarded too, so watch builds never claim stale build logic.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function readLfmRuntimeSnapshot() {
  const snapshot = await readOrtLfm3RuntimeSnapshot();
  const files = [...snapshot.files,
    ['babel/scripts/inference-runtime-build.mjs', digest(await readFile(fileURLToPath(import.meta.url)))]];
  const manifest = { versions: snapshot.versions, files };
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
    plugins: [...jsep.plugins, ortLfm3BuildPlugin(), { name: 'babel-inference-runtime-composition', setup(build) {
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
