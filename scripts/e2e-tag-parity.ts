// JSONL parity worker for babel_experiment/scripts/e2e_tag_ts_parity.py (full-corpus checks against Python).
// Usage: node --import tsx scripts/e2e-tag-parity.ts <e2e-tag.json> <resources.json> <morphology manifest.json>
// Requests (one JSON per stdin line):
//   {"op":"skaz","units":[...]}                                      -> {"rendered":[...]}
//   {"op":"decode","frames":T,"logProbs":b64 f32,"frameProbs":b64 f32[,"terminal":true]}
//                                                                    -> {"labels","ids","runs","units","probs","spans","text"}
//   terminal: decode the frames as a whole row (row-end accept set), as the extension's learned-row decode does.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createE2ETagConfig, decodeE2ETagProbabilities, type E2ETagSidecar } from '@nominy/babel-inference-core/e2e-tag';
import { e2eRenderSkazUnits } from '@nominy/babel-inference-core/e2e-text';
import { loadTypeScriptMorphology } from '@nominy/babel-inference-core/morphology-resources';
import type { E2ETextResources } from '@nominy/babel-inference-core/e2e-numerals';
import { parseE2ELanguageModel, type E2ELmSearchParams } from '@nominy/babel-inference-core/e2e-lm';

const [sidecarPath, resourcesPath, manifestPath, lmPath, searchJson] = process.argv.slice(2).map(path => path.replace(/\\/g, '/'));
if (!sidecarPath || !resourcesPath || !manifestPath) throw new Error('usage: e2e-tag-parity.ts <sidecar> <resources> <morphology manifest> [lm search-json]');
const lm = lmPath ? parseE2ELanguageModel(JSON.parse(readFileSync(lmPath, 'utf8'))) : undefined;
const config = createE2ETagConfig(JSON.parse(readFileSync(sidecarPath, 'utf8')) as E2ETagSidecar,
  lm ? { lm, params: JSON.parse(searchJson!) as E2ELmSearchParams } : undefined);
const morphology = await loadTypeScriptMorphology({ manifestPath, loadFile: async path => new Uint8Array(readFileSync(path)) });
const resources = { ...JSON.parse(readFileSync(resourcesPath, 'utf8')), morphology } as E2ETextResources;

function float32(base64: string): Float32Array {
  const bytes = Buffer.from(base64, 'base64');
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

process.stdout.write(JSON.stringify({ ready: true }) + '\n');
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const request = JSON.parse(line) as { op: 'skaz'; units: string[] } |
    { op: 'logp'; queries: Array<[string, string, string]> } |
    { op: 'decode'; frames: number; logProbs: string; frameProbs: string; terminal?: boolean };
  let response: unknown;
  try {
    if (request.op === 'skaz') response = { rendered: e2eRenderSkazUnits(request.units, resources) };
    else if (request.op === 'logp') {
      if (!lm) throw new Error('LM was not loaded');
      response = { values: request.queries.map(([u, v, w]) => lm.logp(lm.wordId(u), lm.wordId(v), lm.wordId(w))) };
    }
    else {
      const startedAt = performance.now();
      const result = decodeE2ETagProbabilities(float32(request.logProbs), float32(request.frameProbs), request.frames, config, resources,
        request.terminal === true);
      const finishedAt = performance.now();
      response = {
        labels: Array.from(result.labels), ids: result.tokens.map(token => token.id),
        runs: result.tokens.map(token => [token.startFrame, token.endFrame - 1]), units: result.units.map(unit => unit.text),
        probs: result.units.map(unit => unit.angleProbs), spans: result.spans, text: result.text, lmFallback: result.lmFallback,
        decodeMilliseconds: finishedAt - startedAt, nodeRssBytes: process.memoryUsage().rss,
      };
    }
  } catch (error) {
    response = { error: String((error as Error)?.stack ?? error) };
  }
  process.stdout.write(JSON.stringify(response) + '\n');
}
