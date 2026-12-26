export interface GitInfo {
  sha: string | null;
  commitCount: number | null;
  dirty: boolean;
}

export interface BuildVersionOptions {
  isRelease: boolean;
  commitCount: number | null;
}

export interface BuildVersionNameOptions {
  isRelease: boolean;
  sha: string | null;
  dirty: boolean;
  now?: Date;
}

export interface BuildManifestOptions {
  baseVersion: string;
  isRelease: boolean;
  sha: string | null;
  commitCount: number | null;
  dirty: boolean;
  now?: Date;
}

export function readGitInfo(cwd: string): GitInfo;
export function formatBuildTime(date?: Date): string;
export function buildVersion(baseVersion: string, options: BuildVersionOptions): string;
export function buildVersionName(baseVersion: string, options: BuildVersionNameOptions): string | undefined;
export function applyDevDisplayName(name: string): string;
export function buildManifest<T extends Record<string, unknown>>(
  sourceManifest: T,
  options: BuildManifestOptions
): Record<string, unknown>;
