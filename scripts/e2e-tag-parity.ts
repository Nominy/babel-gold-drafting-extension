// JSONL parity worker for babel_experiment/scripts/e2e_tag_ts_parity.py (full-corpus checks against Python).
// Usage: node --import tsx scripts/e2e-tag-parity.ts <e2e-tag.json> <resources.json> <morphology manifest.json>
// Requests (one JSON per stdin line):
//   {"op":"skaz","units":[...]}                                      -> {"rendered":[...]}
//   {"op":"decode","frames":T,"logProbs":b64 f32,"frameProbs":b64 f32} -> {"labels","ids","runs","units","probs","spans","text"}
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createE2ETagConfig, decodeE2ETagProbabilities, type E2ETagSidecar } from '../src/core/local-e2e-tag';
import { e2eRenderSkazUnits } from '../src/core/local-e2e-text';
import { loadTypeScriptMorphology } from '../src/core/local-morphology-resources';
import type { EnsembleTextResources } from '../src/core/local-ensemble-text-primitives';

const [sidecarPath, resourcesPath, manifestPath] = process.argv.slice(2).map(path => path.replace(/\\/g, '/'));
if (!sidecarPath || !resourcesPath || !manifestPath) throw new Error('usage: e2e-tag-parity.ts <sidecar> <resources> <morphology manifest>');
const config = createE2ETagConfig(JSON.parse(readFileSync(sidecarPath, 'utf8')) as E2ETagSidecar);
const morphology = await loadTypeScriptMorphology({ manifestPath, loadFile: async path => new Uint8Array(readFileSync(path)) });
const resources = { ...JSON.parse(readFileSync(resourcesPath, 'utf8')), morphology } as EnsembleTextResources;

function float32(base64: string): Float32Array {
  const bytes = Buffer.from(base64, 'base64');
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

process.stdout.write(JSON.stringify({ ready: true }) + '\n');
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const request = JSON.parse(line) as { op: 'skaz'; units: string[] } | { op: 'decode'; frames: number; logProbs: string; frameProbs: string };
  let response: unknown;
  try {
    if (request.op === 'skaz') response = { rendered: e2eRenderSkazUnits(request.units, resources) };
    else {
      const result = decodeE2ETagProbabilities(float32(request.logProbs), float32(request.frameProbs), request.frames, config, resources);
      response = {
        labels: Array.from(result.labels), ids: result.tokens.map(token => token.id),
        runs: result.tokens.map(token => [token.startFrame, token.endFrame - 1]), units: result.units.map(unit => unit.text),
        probs: result.units.map(unit => unit.angleProbs), spans: result.spans, text: result.text,
      };
    }
  } catch (error) {
    response = { error: String((error as Error)?.stack ?? error) };
  }
  process.stdout.write(JSON.stringify(response) + '\n');
}
