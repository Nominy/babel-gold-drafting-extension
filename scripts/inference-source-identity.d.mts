import type { Plugin } from 'esbuild';

export interface InferenceSourceProgress {
  path: string;
  fileBytes: number;
  fileTotalBytes: number;
  completedBytes: number;
  totalBytes: number;
  completedFiles: number;
  totalFiles: number;
}

export interface InferenceSourceSnapshot {
  schema: 'babel-e2e-inference-sources-v1';
  files: Record<string, string>;
  sha256: string;
}

export function readInferenceSourceSnapshot(options?: {
  rootDir?: string;
  onProgress?: (progress: InferenceSourceProgress) => void;
}): Promise<InferenceSourceSnapshot>;

export function inferenceSourceIdentityPlugin(rootDir?: string): Plugin;
