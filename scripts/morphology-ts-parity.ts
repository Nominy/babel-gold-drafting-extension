import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { TypeScriptMorphology, type MorphologyTables } from '@nominy/babel-inference-core/morphology-analyzer';

const root = process.argv[2]!;
const tables = JSON.parse(readFileSync(resolve(root, 'tables.json'), 'utf8')) as MorphologyTables;
const names = ['words.dawg', 'p_t_given_w.intdawg', ...tables.paradigmPrefixes.map((_, i) => `prediction-suffixes-${i}.dawg`)];
const resources = new Map(names.map(name => {
  const bytes = readFileSync(resolve(root, name));
  // Node pooled Buffer offsets need not be aligned to uint32.
  return [name, new Uint8Array(bytes)] as const;
}));
const morphology = new TypeScriptMorphology(tables, resources);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line) as { words: string[] };
  const outputs = request.words.map(word => ({
    lookup: morphology.lookup(word),
    parses: morphology.analyze(Array.from(word, char => tables.casefold[char] ?? char).join('')).map(parse => ({ word: parse.word, tag: tables.tags[parse.tag]!.text, normal: parse.normal, score: parse.score })),
  }));
  process.stdout.write(JSON.stringify(outputs) + '\n');
}
