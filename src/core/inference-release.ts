import release from '../../model-release.json';
export const INFERENCE_RELEASE = Object.freeze(release);
// The deployed Advanced/coordinator protocol is independent of the offline Local asset release.
export const INFERENCE_HEADERS = Object.freeze({ 'X-Babel-Inference-Release': release.remoteReleaseId });
export function assertReleasedGraphs(files: readonly { path: string; sha256: string }[]): void {
  for (const [path, sha] of Object.entries(release.graphs)) {
    if (files.find(file => file.path === path)?.sha256 !== sha) {
      throw new Error('A model update is required. Download and test the matching local e2e-tag model in Gold Options.');
    }
  }
}

export function assertReleasedResources(files: readonly { path: string; sha256: string }[]): void {
  for (const [path, sha] of Object.entries(release.resources)) {
    if (files.find(file => file.path === path)?.sha256 !== sha) {
      throw new Error(`Local e2e-tag model resource ${path} does not match this extension release. Download the matching model in Gold Options.`);
    }
  }
}
