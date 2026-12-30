import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const releaseDir = path.join(rootDir, "release");
const manifestPath = path.join(distDir, "manifest.json");

if (!existsSync(manifestPath)) {
  console.error("[package] dist/manifest.json not found. Run `npm run build:release` first.");
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (typeof manifest.name === "string" && manifest.name.endsWith(" (Dev)")) {
  console.error(
    `[package] Refusing to package a dev build ("${manifest.name}"). Run \`npm run build:release\` first.`
  );
  process.exit(1);
}

if (typeof manifest.version !== "string" || !/^\d+(?:\.\d+){0,3}$/.test(manifest.version)) {
  console.error(`[package] Invalid manifest version: ${String(manifest.version)}`);
  process.exit(1);
}

const zipFileName = `twitch-drop-tracker-v${manifest.version}.zip`;
const zipPath = path.join(releaseDir, zipFileName);

mkdirSync(releaseDir, { recursive: true });
rmSync(zipPath, { force: true });

try {
  execFileSync("zip", ["-r", "-q", zipPath, "."], {
    cwd: distDir,
    stdio: "inherit"
  });
} catch (err) {
  const code = err && typeof err === "object" && "code" in err ? err.code : null;
  if (code === "ENOENT") {
    console.error("[package] The `zip` CLI is required to package the release archive but was not found on PATH.");
  } else {
    console.error("[package] Failed to create release zip:", err);
  }
  process.exit(1);
}

console.log(`[package] Created release/${zipFileName}`);
