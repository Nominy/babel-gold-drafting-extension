import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExtension, defineExtensionBuild } from '@nominy/babel-extension-build';
import { openBuildCache, pruneDirectory, uncachedBuildInputs } from './scripts/build-cache.mjs';
import { inferenceRuntimeBuildOptions } from './scripts/inference-runtime-build.mjs';
import { ortRuntimeAssetNames, resolveOrtRuntimeAsset } from '@nominy/babel-ort-webgpu/assets';
import { ortLfm3RuntimeAssets, ortLfm3RuntimeAssetNames } from '@nominy/babel-lfm3/assets';
import { prepareZipWebGpuArtifact, resolveZipWebGpuAsset, zipWebGpuAssets } from '@nominy/babel-zipenhancer/assets';
import { inferenceSourceIdentityPlugin } from './scripts/inference-source-identity.mjs';

const watch = process.argv.includes('--watch');
// Development builds (`--dev`, watch) emit source maps and reuse digests/copies of unchanged
// inputs. Release builds (the default: CI, packaging) verify every input and omit source maps.
const dev = watch || process.argv.includes('--dev');
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const requestedDevModelUrl = process.env.BABEL_DEV_LOCAL_MODEL_URL?.trim();
let devModelUrl = '';
if (requestedDevModelUrl) {
  const url = new URL(requestedDevModelUrl);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash ||
    url.pathname.replace(/\/+$/, '') !== '/local-model'
  ) {
    throw new Error('BABEL_DEV_LOCAL_MODEL_URL must be a loopback HTTP(S) /local-model URL');
  }
  devModelUrl = url.toString().replace(/\/+$/, '');
}
const ortRuntimeOutputDir = path.join(rootDir, 'dist/vendor/ort');
const zipModelOutputDir = path.join(rootDir, 'dist/models');
const offscreenPageSourcePath = path.join(rootDir, 'src/offscreen/offscreen.html');
const offscreenPageOutputPath = path.join(rootDir, 'offscreen.html');
// The LFM3 text decoder's ORT 1.30 native-WebGPU loader/WASM pair, kept apart from the 1.29 JSEP pair.
const ortLfm3RuntimeOutputDir = path.join(rootDir, 'dist/vendor/ort-lfm3');

async function prepareExtensionAssets() {
  const inputs = dev ? await openBuildCache(rootDir) : uncachedBuildInputs;
  await prepareZipWebGpuArtifact(inputs);
  await Promise.all([
    pruneDirectory(ortRuntimeOutputDir, ortRuntimeAssetNames),
    pruneDirectory(ortLfm3RuntimeOutputDir, ortLfm3RuntimeAssetNames),
    pruneDirectory(zipModelOutputDir, zipWebGpuAssets),
    ...['workers/zipenhancer-wasm.js', 'workers/zipenhancer-wasm.js.map']
      .map(name => rm(path.join(rootDir, 'dist', name), { force: true }))
  ]);
  await Promise.all([
    inputs.copy(offscreenPageSourcePath, offscreenPageOutputPath),
    ...zipWebGpuAssets.map((name) =>
      inputs.copy(resolveZipWebGpuAsset(name), path.join(zipModelOutputDir, name))
    ),
    ...ortRuntimeAssetNames.map((assetName) =>
      inputs.copy(resolveOrtRuntimeAsset(assetName), path.join(ortRuntimeOutputDir, assetName))
    ),
    ...ortLfm3RuntimeAssets.map(({ name, sourcePath }) =>
      inputs.copy(sourcePath, path.join(ortLfm3RuntimeOutputDir, name))
    )
  ]);
  await inputs.save();
}

const config = defineExtensionBuild({
  watch,
  prepare: prepareExtensionAssets,
  sharedOptions: {
    minify: false,
    sourcemap: dev,
    target: 'chrome114',
    conditions: ['onnxruntime-web-use-extern-wasm'],
    alias: inferenceRuntimeBuildOptions.alias,
    plugins: [...inferenceRuntimeBuildOptions.plugins, inferenceSourceIdentityPlugin(rootDir)],
    external: inferenceRuntimeBuildOptions.external,
    inject: [path.join(rootDir, 'scripts/inference-source-identity.mjs')],
    define: { ...inferenceRuntimeBuildOptions.define, __BABEL_DEV_LOCAL_MODEL_URL__: JSON.stringify(devModelUrl),
      __BABEL_PRIVATE_VALIDATION_BUILD__: JSON.stringify(dev) },
    format: 'iife',
    logLevel: 'info'
  },
  tasks: [
    {
      entryPoints: ['src/content/entry.ts'],
      outfile: 'dist/content/entry.js'
    },
    {
      entryPoints: ['src/content/audio-request-interceptor.ts'],
      outfile: 'dist/content/audio-request-interceptor.js'
    },
    {
      entryPoints: ['src/background/ai-broker.ts'],
      outfile: 'dist/background/ai-broker.js'
    },
    {
      entryPoints: ['src/options/options.ts'],
      outfile: 'dist/options/options.js'
    },
    {
      entryPoints: ['src/offscreen/local-model-host.ts'],
      outfile: 'dist/offscreen/local-model-host.js'
    },
    {
      entryPoints: ['src/workers/local-asr-frontend.ts'],
      outfile: 'dist/workers/local-asr-frontend.js'
    },
    {
      entryPoints: ['src/workers/audio-enhancement.ts'],
      outfile: 'dist/workers/audio-enhancement.js'
    }
  ],
  watchMessage: 'Watching gold drafting extension bundles...'
});

await buildExtension(config);
