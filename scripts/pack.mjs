#!/usr/bin/env node

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectFiles, packExtension } from '@nominy/babel-extension-build';
import { zipWebGpuAssets } from '@nominy/babel-zipenhancer/assets';

const ROOT = resolve(import.meta.dirname, '..');
if (process.env.BABEL_DEV_LOCAL_MODEL_URL?.trim()) {
  throw new Error('Store packages must use the production model release URL. Clear BABEL_DEV_LOCAL_MODEL_URL.');
}
const modelRelease = JSON.parse(readFileSync(join(ROOT, 'model-release.json'), 'utf8'));
const modelSupplier = new URL(modelRelease.modelBaseUrl);
if (modelSupplier.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(modelSupplier.hostname) ||
    modelSupplier.username || modelSupplier.password || modelSupplier.search || modelSupplier.hash) {
  throw new Error('Store packages require the production HTTPS model supplier, never the local test server.');
}
const tempManifestPath = join(ROOT, '.tmp.store.manifest.json');
const STORE_EXTERNALLY_CONNECTABLE_IDS = ['dldjgploldmldipplklepcpjdjhehald'];

try {
  await packExtension({
    rootDir: ROOT,
    skipBuild: process.argv.includes('--no-build'),
    buildCommand: {
      command: 'npm',
      args: ['run', 'build:core']
    },
    collectPackResult() {
      const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf-8').replace(/^\uFEFF/, ''));
      const storeManifest = {
        ...manifest,
        externally_connectable: {
          ids: STORE_EXTERNALLY_CONNECTABLE_IDS
        },
        host_permissions: ['https://dashboard.babel.audio/*', 'https://reviewgen.ovh/*', 'https://openrouter.ai/*']
      };
      writeFileSync(tempManifestPath, `${JSON.stringify(storeManifest, null, 2)}\n`);

      const files = [
        { full: tempManifestPath, rel: 'manifest.json' },
        { full: join(ROOT, 'options.html'), rel: 'options.html' },
        { full: join(ROOT, 'offscreen.html'), rel: 'offscreen.html' },
        { full: join(ROOT, 'LICENSE'), rel: 'LICENSE' },
        { full: join(ROOT, 'COPYING.LGPLv2.1'), rel: 'COPYING.LGPLv2.1' },
        { full: join(ROOT, 'src/core/ffmpeg-audio-raw.ts'), rel: 'source/ffmpeg-audio-raw.ts' },
        { full: join(ROOT, 'src/core/ffmpeg-audio-denoise.ts'), rel: 'source/ffmpeg-audio-denoise.ts' },
        ...zipWebGpuAssets.map((name) => ({
          full: join(ROOT, 'dist/models', name), rel: `dist/models/${name}`
        }))
      ];

      for (const entry of collectFiles(join(ROOT, 'icons'), 'icons')) {
        files.push(entry);
      }

      for (const entry of collectFiles(join(ROOT, 'dist'), 'dist')) {
        if (entry.full.endsWith('.js') || entry.full.endsWith('.mjs') || entry.full.endsWith('.wasm')) {
          files.push(entry);
        }
      }

      return {
        entries: files,
        zipName: `babel-gold-drafting-extension-${manifest.version}.zip`,
        zipOutputDir: process.env.BABEL_EXTENSION_ZIP_DIR ?? '.artifacts',
        zipPath: process.env.BABEL_EXTENSION_ZIP_PATH
      };
    }
  });
} finally {
  rmSync(tempManifestPath, { force: true });
}
