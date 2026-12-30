import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const releaseDir = path.join(rootDir, "release");
const manifestPath = path.join(distDir, "manifest.json");
const MAX_VERSION_SEGMENT = 65535;

function fail(message) {
  console.error(`[package] ${message}`);
  process.exit(1);
}

function isValidVersion(version) {
  if (typeof version !== "string" || !/^\d+(?:\.\d+){0,3}$/.test(version)) {
    return false;
  }
  return version.split(".").every((seg) => {
    const n = Number.parseInt(seg, 10);
    return Number.isInteger(n) && n >= 0 && n <= MAX_VERSION_SEGMENT;
  });
}

function collectDistFiles(dir, relBase = "") {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  /** @type {string[]} */
  const files = [];

  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "Thumbs.db" || entry.name.startsWith("._")) {
      continue;
    }
    const absPath = path.join(dir, entry.name);
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      files.push(...collectDistFiles(absPath, relPath));
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".map")) {
        fail(`Refusing to package sourcemap "${relPath}". Run \`npm run build:release\` first.`);
      }
      files.push(relPath);
    }
  }

  return files;
}

if (!existsSync(manifestPath)) {
  fail("dist/manifest.json not found. Run `npm run build:release` first.");
}

/** @type {Record<string, any>} */
let manifest;
try {
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("dist/manifest.json must be a JSON object.");
  }
  manifest = parsed;
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  fail(`Failed to parse dist/manifest.json: ${detail}`);
}

if (typeof manifest.name === "string" && manifest.name.endsWith(" (Dev)")) {
  fail(
    `Refusing to package a dev build ("${manifest.name}"). Run \`npm run build:release\` first.`
  );
}

if (
  manifest.action &&
  typeof manifest.action === "object" &&
  typeof manifest.action.default_title === "string" &&
  manifest.action.default_title.endsWith(" (Dev)")
) {
  fail(
    `Refusing to package a dev build (action.default_title "${manifest.action.default_title}"). Run \`npm run build:release\` first.`
  );
}

if ("version_name" in manifest) {
  fail(
    `Refusing to package a dev build with version_name ("${String(manifest.version_name)}"). Run \`npm run build:release\` first.`
  );
}

if (!isValidVersion(manifest.version)) {
  fail(`Invalid manifest version: ${String(manifest.version)}`);
}

const requiredFiles = [
  "manifest.json",
  "background.js",
  "content.js",
  "content.css",
  "popup/popup.html",
  "popup/popup.css",
  "popup/popup.js",
  "options/options.html",
  "options/options.css",
  "options/options.js"
];

if (manifest.icons && typeof manifest.icons === "object" && !Array.isArray(manifest.icons)) {
  for (const iconRel of Object.values(manifest.icons)) {
    if (typeof iconRel === "string" && iconRel.trim().length > 0) {
      requiredFiles.push(iconRel);
    }
  }
}

for (const relPath of requiredFiles) {
  const absPath = path.resolve(distDir, relPath);
  if (!absPath.startsWith(`${distDir}${path.sep}`)) {
    fail(`Invalid dist asset path: ${relPath}`);
  }
  if (!existsSync(absPath) || statSync(absPath).size === 0) {
    fail(`Missing or empty release artifact: dist/${relPath}. Run \`npm run build:release\` first.`);
  }
}

const filesToPackage = collectDistFiles(distDir);
if (filesToPackage.length === 0) {
  fail("No files found in dist/ to package.");
}

const zipFileName = `twitch-drop-tracker-v${manifest.version}.zip`;
const zipPath = path.resolve(releaseDir, zipFileName);
if (path.dirname(zipPath) !== releaseDir) {
  fail(`Unsafe output zip path: ${zipPath}`);
}
const zipTmpPath = path.join(releaseDir, `.${zipFileName}.tmp-${process.pid}`);

mkdirSync(releaseDir, { recursive: true });
rmSync(zipTmpPath, { force: true });

try {
  execFileSync("zip", ["-X", "-q", "-@", zipTmpPath], {
    cwd: distDir,
    input: `${filesToPackage.join("\n")}\n`,
    stdio: ["pipe", "inherit", "inherit"]
  });

  execFileSync("zip", ["-T", "-q", zipTmpPath], {
    cwd: releaseDir,
    stdio: "inherit"
  });

  if (!existsSync(zipTmpPath) || statSync(zipTmpPath).size === 0) {
    fail("Generated release zip is missing or empty.");
  }

  rmSync(zipPath, { force: true });
  renameSync(zipTmpPath, zipPath);
} catch (err) {
  const code = err && typeof err === "object" && "code" in err ? err.code : null;
  if (code === "ENOENT") {
    fail("The `zip` CLI is required to package the release archive but was not found on PATH.");
  }
  const detail = err instanceof Error ? err.message : String(err);
  fail(`Failed to create release zip: ${detail}`);
} finally {
  rmSync(zipTmpPath, { force: true });
}

console.log(`[package] Created release/${zipFileName} (${filesToPackage.length} files)`);
