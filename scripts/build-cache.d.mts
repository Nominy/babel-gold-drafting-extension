export interface BuildInputs {
  sha256(file: string): Promise<string>;
  copy(source: string, target: string): Promise<void>;
  save(): Promise<void>;
}

export function sha256File(file: string): Promise<string>;
export const uncachedBuildInputs: BuildInputs;
export function openBuildCache(rootDir: string): Promise<BuildInputs>;
export function pruneDirectory(directory: string, keep: readonly string[]): Promise<void>;
