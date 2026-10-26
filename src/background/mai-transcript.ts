import { MaiError } from '../core/mai-protocol';

export interface MaiNativeWord { word: string; start: number; end: number }
export interface MaiNativeResponse {
  text: string;
  words?: MaiNativeWord[];
  segments?: Array<{ text: string; start: number; end: number }>;
}
export function parseMaiNativeResponse(value: unknown): MaiNativeResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('text' in value) || typeof value.text !== 'string') {
    throw new MaiError('invalid-provider-response', 'MAI returned no native transcript text.');
  }
  const candidate = value as MaiNativeResponse;
  if (candidate.text.length > 2_000_000 || (candidate.words !== undefined && (!Array.isArray(candidate.words) ||
      candidate.words.length > 200_000 || !candidate.words.every((word) => word && typeof word === 'object' &&
      typeof word.word === 'string' && word.word.length <= 4096 && typeof word.start === 'number' &&
      Number.isFinite(word.start) && typeof word.end === 'number' && Number.isFinite(word.end))))) {
    throw new MaiError('invalid-provider-response', 'MAI returned invalid word timestamp metadata.');
  }
  return { text: candidate.text, ...(candidate.words === undefined ? {} : { words: candidate.words.map(({ word, start, end }) => ({ word, start, end })) }) };
}

