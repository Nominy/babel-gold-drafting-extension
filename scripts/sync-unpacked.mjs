#!/usr/bin/env node

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const target = join(root, 'babel-gold-drafting-extension');
const entries = ['manifest.json', 'options.html', 'offscreen.html', 'icons', 'dist', 'LICENSE', 'COPYING.LGPLv2.1'];
const sources = ['ffmpeg-audio-raw.ts', 'ffmpeg-audio-denoise.ts'];

function lstatOrNull(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The unpacked directory is wholly owned by this script: copy only new or changed files and
// delete whatever the build no longer produces. A node is a source path or a directory listing.
function mirror(node, destination) {
  const from = typeof node === 'string' ? statSync(node) : null;
  const directory = !from || from.isDirectory();
  let to = lstatOrNull(destination);
  if (to && (to.isSymbolicLink() || to.isDirectory() !== directory)) {
    rmSync(destination, { recursive: true, force: true });
    to = null;
  }
  if (directory) {
    if (!to) mkdirSync(destination);
    const children = from ? Object.fromEntries(readdirSync(node).map((name) => [name, join(node, name)])) : node;
    for (const name of readdirSync(destination)) {
      if (!Object.hasOwn(children, name)) rmSync(join(destination, name), { recursive: true, force: true });
    }
    for (const [name, child] of Object.entries(children)) mirror(child, join(destination, name));
    return;
  }
  // Copies carry the source mtime, so an unchanged size and mtime means an unchanged output.
  if (to && to.size === from.size && Math.abs(to.mtimeMs - from.mtimeMs) < 1) return;
  copyFileSync(node, destination);
  utimesSync(destination, from.atime, from.mtime);
}

for (const entry of [...entries, ...sources.map((name) => `src/core/${name}`)]) {
  if (!existsSync(join(root, entry))) throw new Error(`Required build input is missing: ${entry}`);
}
mirror({
  ...Object.fromEntries(entries.map((entry) => [entry, join(root, entry)])),
  source: Object.fromEntries(sources.map((name) => [name, join(root, 'src/core', name)]))
}, target);
console.log(`Load unpacked: ${target}`);
