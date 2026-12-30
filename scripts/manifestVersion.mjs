import { execFileSync } from "node:child_process";

const DEV_SUFFIX = " (Dev)";
const MAX_VERSION_SEGMENT = 65535;
const GIT_EXEC_TIMEOUT_MS = 5000;

/**
 * Reads short SHA, total commit count, and dirty status from git.
 * Falls back cleanly if git is unavailable or cwd is not a repository.
 * @param {string} cwd
 */
export function readGitInfo(cwd) {
  /** @type {string | null} */
  let sha = null;
  /** @type {number | null} */
  let commitCount = null;
  let dirty = false;

  try {
    const rawSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    sha = rawSha || null;
  } catch {
    sha = null;
  }

  try {
    const rawCount = execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const parsed = Number.parseInt(rawCount, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && String(parsed) === rawCount) {
      commitCount = parsed;
    }
  } catch {
    commitCount = null;
  }

  try {
    const rawStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    dirty = rawStatus.length > 0;
  } catch {
    dirty = false;
  }

  return { sha, commitCount, dirty };
}

/**
 * Formats a Date as local 24-hour HH:MM:SS.
 * @param {Date} [date]
 */
export function formatBuildTime(date = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error("Build time must be a valid Date.");
  }
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

/**
 * Validates a Chrome extension base version (1 to 4 dot-separated integers 0..65535).
 * @param {string} baseVersion
 */
function validateBaseVersion(baseVersion) {
  if (typeof baseVersion !== "string") {
    throw new Error("Base version must be a string.");
  }
  const trimmed = baseVersion.trim();
  if (!trimmed) {
    throw new Error("Base version must not be empty.");
  }
  const segments = trimmed.split(".");
  if (segments.length < 1 || segments.length > 4) {
    throw new Error(`Invalid Chrome version "${trimmed}": expected 1 to 4 dot-separated integers.`);
  }
  for (const segment of segments) {
    if (!/^\d+$/.test(segment)) {
      throw new Error(`Invalid Chrome version "${trimmed}": segments must be numeric integers.`);
    }
    const value = Number.parseInt(segment, 10);
    if (value < 0 || value > MAX_VERSION_SEGMENT) {
      throw new Error(`Invalid Chrome version "${trimmed}": segments must be between 0 and ${MAX_VERSION_SEGMENT}.`);
    }
  }
  return trimmed;
}

/**
 * Builds the Chrome MV3 `version` field (1 to 4 numeric segments).
 * @param {string} baseVersion
 * @param {{ isRelease: boolean; commitCount: number | null }} options
 */
export function buildVersion(baseVersion, { isRelease, commitCount }) {
  const normalized = validateBaseVersion(baseVersion);
  if (isRelease) {
    return normalized;
  }

  const segmentCount = normalized.split(".").length;
  if (
    segmentCount < 4 &&
    typeof commitCount === "number" &&
    Number.isInteger(commitCount) &&
    commitCount >= 0 &&
    commitCount <= MAX_VERSION_SEGMENT
  ) {
    return `${normalized}.${commitCount}`;
  }

  return normalized;
}

/**
 * Builds the human-readable Chrome MV3 `version_name` field for dev builds.
 * Returns `undefined` for release builds so Chrome displays clean `version`.
 * @param {string} baseVersion
 * @param {{ isRelease: boolean; sha: string | null; dirty: boolean; now?: Date }} options
 */
export function buildVersionName(baseVersion, { isRelease, sha, dirty, now = new Date() }) {
  if (isRelease) {
    return undefined;
  }

  const normalized = validateBaseVersion(baseVersion);
  const cleanSha = typeof sha === "string" ? sha.trim() : "";
  const refLabel = cleanSha ? `${cleanSha}${dirty ? "*" : ""}` : "local";
  return `${normalized} (${refLabel} • ${formatBuildTime(now)})`;
}

/**
 * Appends ` (Dev)` to an extension display name if not already present.
 * @param {string} name
 */
export function applyDevDisplayName(name) {
  if (typeof name !== "string" || name.trim().length === 0 || name.endsWith(DEV_SUFFIX)) {
    return name;
  }
  return `${name}${DEV_SUFFIX}`;
}

/**
 * Produces a stamped copy of `sourceManifest` without mutating the input.
 * @param {Record<string, any>} sourceManifest
 * @param {{
 *   baseVersion: string;
 *   isRelease: boolean;
 *   sha: string | null;
 *   commitCount: number | null;
 *   dirty: boolean;
 *   now?: Date;
 * }} options
 */
export function buildManifest(sourceManifest, { baseVersion, isRelease, sha, commitCount, dirty, now = new Date() }) {
  if (!sourceManifest || typeof sourceManifest !== "object" || Array.isArray(sourceManifest)) {
    throw new Error("Source manifest must be a JSON object.");
  }

  const clonedSource = structuredClone(sourceManifest);
  const version = buildVersion(baseVersion, { isRelease, commitCount });
  const versionName = buildVersionName(baseVersion, { isRelease, sha, dirty, now });

  /** @type {Record<string, any>} */
  const result = {};

  for (const [key, value] of Object.entries(clonedSource)) {
    if (key === "version_name") {
      continue;
    }

    if (key === "version") {
      result.version = version;
      if (versionName !== undefined) {
        result.version_name = versionName;
      }
      continue;
    }

    if (key === "name" && !isRelease) {
      result.name = applyDevDisplayName(value);
      continue;
    }

    if (key === "action" && value && typeof value === "object" && !Array.isArray(value)) {
      const actionClone = { ...value };
      if (!isRelease && typeof actionClone.default_title === "string") {
        actionClone.default_title = applyDevDisplayName(actionClone.default_title);
      }
      result.action = actionClone;
      continue;
    }

    result[key] = value;
  }

  if (!("version" in result)) {
    result.version = version;
    if (versionName !== undefined) {
      result.version_name = versionName;
    }
  }

  return result;
}
