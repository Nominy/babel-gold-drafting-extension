import { MaiError } from '../core/mai-protocol';

export interface MaiPcmAudio {
  bytes: Uint8Array<ArrayBuffer>;
  pcm: Uint8Array<ArrayBuffer>;
  sampleRate: number;
  channels: number;
  blockAlign: number;
  frameCount: number;
  durationSeconds: number;
  pcmSha256: string;
}
function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}
export async function parseMaiPcmWav(bytes: Uint8Array<ArrayBuffer>): Promise<MaiPcmAudio> {
  if (bytes.length < 44 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') {
    throw new MaiError('invalid-audio', 'MAI transcription requires a real PCM16 WAV file.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd !== bytes.length) throw new MaiError('invalid-audio', 'WAV RIFF length does not match its bytes.');
  let sampleRate = 0;
  let channels = 0;
  let blockAlign = 0;
  let dataOffset = -1;
  let dataLength = 0;
  let formatSeen = false;
  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) throw new MaiError('invalid-audio', 'WAV chunk header is truncated.');
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > riffEnd) throw new MaiError('invalid-audio', 'WAV chunk extends beyond the actual file.');
    const kind = tag(bytes, offset);
    if (kind === 'fmt ') {
      if (formatSeen || length < 16) throw new MaiError('invalid-audio', 'WAV format chunk is invalid.');
      formatSeen = true;
      const format = view.getUint16(start, true);
      channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      blockAlign = view.getUint16(start + 12, true);
      const bits = view.getUint16(start + 14, true);
      if (format !== 1 || bits !== 16 || channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 192000 ||
          blockAlign !== channels * 2 || view.getUint32(start + 8, true) !== sampleRate * blockAlign) {
        throw new MaiError('invalid-audio', 'WAV must contain supported PCM16 sample geometry.');
      }
    } else if (kind === 'data') {
      if (dataOffset !== -1) throw new MaiError('invalid-audio', 'Multiple WAV data chunks are not supported.');
      dataOffset = start;
      dataLength = length;
    }
    offset = start + length + (length & 1);
    if (offset > riffEnd) throw new MaiError('invalid-audio', 'WAV chunk padding is truncated.');
  }
  if (!formatSeen || dataOffset < 0 || dataLength === 0 || dataLength % blockAlign !== 0) {
    throw new MaiError('invalid-audio', 'WAV has no complete PCM frames.');
  }
  const pcm = bytes.subarray(dataOffset, dataOffset + dataLength);
  const digest = await crypto.subtle.digest('SHA-256', pcm);
  const pcmSha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const frameCount = dataLength / blockAlign;
  return { bytes, pcm, sampleRate, channels, blockAlign, frameCount, durationSeconds: frameCount / sampleRate, pcmSha256 };
}
