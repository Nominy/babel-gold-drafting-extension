import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import type { TranscriptRow } from './types';

export const PROOFREAD_PORT = 'gold-draft-proofread-v1';
export interface ProofreadInput {
  taskKey?: string;
  panel?: import('./proof-panel').PanelRow[];
  isolated?: boolean;
  qa?: boolean;
  draft: string;
  original: string;
  speakers: number;
  wav: string;
}

export function orderedRows(rows: L0DraftRow[]): L0DraftRow[] {
  return [...rows].sort((a,b) => a.startSeconds - b.startSeconds || a.lane.localeCompare(b.lane));
}

export function draftContext(rows: L0DraftRow[], original: TranscriptRow[],
  window?: {first:number; last:number; start:number; end:number}): Omit<ProofreadInput, 'wav'> {
  const offset = window?.start ?? 0;
  const lanes = new Map<string,string>();
  const speaker = (lane: string) => lane.trim().toLowerCase();
  const line = (s: string, a: number, b: number, t: string) =>
    [s, (a-offset).toFixed(1) + '–' + (b-offset).toFixed(1), t.replace(/[\r\n]+/g, ' ')].join(' | ');
  const draft = orderedRows(rows).flatMap((row, i) => {
    const key = speaker(row.lane);
    if (!lanes.has(key)) lanes.set(key, 'S' + (lanes.size + 1));
    if (window && (i < window.first || i >= window.last)) return [];
    return 'R' + (i + 1) + ' | ' + line(lanes.get(key)!, row.startSeconds, row.endSeconds, row.text);
  }).join('\n');
  const context = [...original].sort((a,b) => (a.startSeconds ?? 0) - (b.startSeconds ?? 0)).flatMap(row => {
    const label = lanes.get(speaker(row.speakerKey));
    if (!label || row.startSeconds === null || row.endSeconds === null) return [];
    if (!window) return [line(label, row.startSeconds, row.endSeconds, row.text)];
    const start = Math.max(window.start,row.startSeconds), end = Math.min(window.end,row.endSeconds);
    return start < end ? [line(label,start,end,row.text)] : [];
  });
  return {draft, original: context.join('\n'), speakers: lanes.size};
}

// Only unambiguous misspellings. Do not normalize colloquial pronunciation.
const spellings=new Map([
  ['врядли','вряд ли'],['врятли','вряд ли'],['какбудто','как будто'],['потому-что','потому что'],
  ['сдесь','здесь'],['извените','извините'],['извени','извини'],['вообщем-то','в общем-то'],
  ['граммотный','грамотный'],['черезчур','чересчур'],['придти','прийти'],['будующий','будущий'],
  ['учавствовать','участвовать'],['чуствовать','чувствовать'],['впечатлиние','впечатление']
]);

function correctSpelling(word:string){
  if(!/^[А-ЯЁа-яё][а-яё-]+$/u.test(word))return word;
  const lower=word.toLowerCase();
  const corrected=spellings.get(lower)??lower.replace(/^кринжев(?=ый$|ая$|ое$|ые$|ого$|ой$|ому$|ым$|ыми$|ых$|ую$|ом$|ее$|о$)/u,'кринжов');
  return word[0]===lower[0]?corrected:corrected[0].toUpperCase()+corrected.slice(1);
}

// Explicit English markup disambiguates a spoken word from a Russian loan.
// Leave uncertain pronunciation, names and unmarked single words alone.
const english=new Map([
  ['датс',"that's"],['зэтс',"that's"],['дэтс',"that's"],['вайльд','wild'],['вайлд','wild'],
  ['крейзи','crazy'],['крэйзи','crazy'],['плиз','please'],['хеллоу','hello'],['хэллоу','hello'],
  ['сэнк','thank'],['сэнкс','thanks'],['ю','you'],['гуд','good'],['морнинг','morning']
]);

function taggedEnglish(match:string,body:string){
  if(/[^\p{L}\s.,!?'"’«»-]/u.test(body))return match;
  const parts=body.match(/[\p{L}'’-]+/gu)??[];
  if(!parts.length||parts.some(w=>!/^[a-z'’-]+$/iu.test(w)&&!english.has(w.toLowerCase())))return match;
  if(parts.length===1&&parts[0].length<3)return match;
  const fixed=body.replace(/[\p{L}'’-]+/gu,word=>{
    const latin=english.get(word.toLowerCase());
    if(!latin)return word;
    return /^\p{Lu}/u.test(word)?latin[0].toUpperCase()+latin.slice(1):latin;
  });
  return '<иностранная-речь="EN"> '+fixed.trim()+' </иностранная-речь>';
}

export function localProofread(text: string): string {
  // Only repair a truncated closing bracket or immediately duplicated opener when
  // the resulting row balances. Never guess where a missing speech span ends.
  if (text.includes('<') && !balanced(text)) {
    const repaired = text.replace(/(<\/[\p{L}-]+)$/u, '$1>')
      .replace(/(<[\p{L}-]+(?:="[A-Z]{2}")?>)(?:\s*\1)+/gu, '$1');
    if (balanced(repaired)) text = repaired;
    // At a cut-off the final unfinished word fixes the end unambiguously.
    // Only close a single style tag that wraps that word alone.
    const tail=/<(искаженная-речь|смех-в-речи)>\s+\p{L}+--$/u.exec(text);
    if (tail) {
      const closed=text+' </'+tail[1]+'>';
      if (balanced(closed)) text=closed;
    }
  }
  if(text.includes('<иностранная-речь="EN">')&&balanced(text)){
    text=text.replace(/\{[^{}]*\}|\[[^\[\]]*\]|<иностранная-речь="EN">([^<>]+)<\/иностранная-речь>/gu,
      (match,body)=>body?taggedEnglish(match,body):match);
  }
  // Tokenize protected spans before correcting words. The quote pass is
  // separate so a word at the start of direct speech also gets spellchecked.
  text=text.replace(/\{[^{}]*\}|\[[^\[\]]*\]|<иностранная-речь(?:="[A-Z]{2}")?>[^<>]*<\/иностранная-речь>|<[^<>]*>|[\p{L}\p{N}-]+/gu,
    word=>correctSpelling(word));
  return text.replace(/\{[^{}]*\}|\[[^\[\]]*\]|<[^<>]*>|(:\s*(?:(?:<[^<>]+>|\[[^\[\]]+\]|[—–])\s*)*["«“„]\s*(?:(?:<[^<>]+>|\[[^\[\]]+\]|[—–])\s*)*)(\p{Ll})/gu,
    (match,prefix,letter)=>prefix?prefix+letter.toUpperCase():match);
}

const foreign = 'иностранная-речь';
const tags = /<[^<>]*>/gu;
const annotations = /\[[^\[\]]*\]|\{[^{}]*\}/gu;
const words = (s: string) => s.replace(tags,' ').replace(annotations,' ').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const protectedText = (s: string) => JSON.stringify(s.match(annotations) ?? []);
const otherTags = (s: string) => (s.match(tags) ?? []).filter(t => !/^<\/?иностранная-речь(?:=|>)/u.test(t));
export function balanced(text: string): boolean {
  const stack: string[] = [];
  if (/[<>{}\[\]]/u.test(text.replace(tags,'').replace(annotations,''))) return false;
  for (const token of text.match(tags) ?? []) {
    const match = /^<(\/?)([\p{L}-]+)(?:="([A-Z]{2})")?>$/u.exec(token);
    if (!match) return false;
    const [, close, name, lang] = match;
    if (close) {
      if (lang || stack.pop() !== name) return false;
    } else {
      if (stack.includes(name) || (name !== foreign && lang)) return false;
      stack.push(name);
    }
  }
  return stack.length === 0;
}

function safeEdit(before: string, after: string): boolean {
  if (!after.trim() || after.length > before.length * 3 + 120 || /[\u0000-\u001f\u007f]/u.test(after) ||
      !balanced(after) || protectedText(before) !== protectedText(after)) return false;
  // A malformed decoder tag can be repaired, but never invent a new non-language tag.
  const allowed = otherTags(before);
  const proposed = otherTags(after);
  if (balanced(before) && JSON.stringify(allowed) !== JSON.stringify(proposed)) return false;
  if (proposed.some(t => !allowed.includes(t) && !before.endsWith(t.slice(0,-1)))) return false;
  const a = words(before), b = words(after);
  if (!a.length || !b.length || Math.abs(a.length-b.length) > Math.max(3, a.length * 0.4)) return false;
  if (a.length > 6) {
    const bag = new Map<string,number>();
    for (const w of a) bag.set(w, (bag.get(w) ?? 0) + 1);
    let common = 0;
    for (const w of b) {
      const n = bag.get(w) ?? 0;
      if (n) { common++; bag.set(w,n-1); }
    }
    // Transliterated foreign speech can change almost every word of a short utterance.
    const switched = after.includes('<иностранная-речь="') && b.some(w => /[a-z]/i.test(w));
    if (common < a.length * (switched ? 0.25 : 0.4)) return false;
  }
  return true;
}

export function proofreadRows(rows: L0DraftRow[], patches: unknown = [], firstRow = 1) {
  if (!Array.isArray(patches)) throw new Error('Invalid proofreading response.');
  const order = orderedRows(rows);
  const byKey = new Map(order.map((r,i) => ['R'+(i+firstRow),r]));
  const edits = new Map<L0DraftRow,string>();
  const seen = new Set<string>();
  for (const patch of patches) {
    const r = byKey.get(patch?.row);
    if (!r) continue;
    if (seen.has(patch.row)) { edits.delete(r); continue; }
    seen.add(patch.row);
    if (typeof patch.text === 'string' && safeEdit(r.text, patch.text)) edits.set(r,patch.text);
  }
  let changed = 0;
  const result = rows.map(r => {
    const text = localProofread(edits.get(r) ?? r.text);
    if (text === r.text) return r;
    changed++;
    return {...r, text};
  });
  return {rows: result, changed, rejected: patches.length - edits.size};
}
