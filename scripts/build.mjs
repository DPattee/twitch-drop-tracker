import esbuild from "esbuild";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, readGitInfo } from "./manifestVersion.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const isWatch = process.argv.includes("--watch");
const isRelease = process.argv.includes("--release");

/** @type {Array<{ entryPoint: string; outfile: string; format: "esm" | "iife" }>} */
const bundles = [
  {
    entryPoint: "src/background/background.ts",
    outfile: "background.js",
    format: "esm"
  },
  {
    entryPoint: "src/content/content.ts",
    outfile: "content.js",
    format: "iife"
  },
  {
    entryPoint: "src/popup/popup.ts",
    outfile: "popup/popup.js",
    format: "esm"
  },
  {
    entryPoint: "src/options/options.ts",
    outfile: "options/options.js",
    format: "esm"
  }
];

const staticFiles = [
  { src: "src/content/content.css", dest: "content.css" },
  { src: "src/popup/popup.html", dest: "popup/popup.html" },
  { src: "src/popup/popup.css", dest: "popup/popup.css" },
  { src: "src/options/options.html", dest: "options/options.html" },
  { src: "src/options/options.css", dest: "options/options.css" }
];

function copyFile(srcRel, targetDir, destRel) {
  const src = path.join(rootDir, srcRel);
  if (!existsSync(src)) {
    throw new Error(`Missing required source asset: ${srcRel}`);
  }
  const dest = path.join(targetDir, destRel);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest);
}

function readJsonFile(relPath) {
  const absPath = path.join(rootDir, relPath);
  try {
    return JSON.parse(readFileSync(absPath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${relPath}: ${detail}`);
  }
}

function writeManifest(targetDir = distDir) {
  const pkg = readJsonFile("package.json");
  const sourceManifest = readJsonFile("manifest.json");
  const gitInfo = isRelease
    ? { sha: null, commitCount: null, dirty: false }
    : readGitInfo(rootDir);

  const stamped = buildManifest(sourceManifest, {
    baseVersion: pkg.version,
    isRelease,
    sha: gitInfo.sha,
    commitCount: gitInfo.commitCount,
    dirty: gitInfo.dirty
  });

  const dest = path.join(targetDir, "manifest.json");
  const tmpDest = path.join(targetDir, `.manifest.json.tmp-${process.pid}`);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(tmpDest, `${JSON.stringify(stamped, null, 2)}\n`, "utf8");
  renameSync(tmpDest, dest);

  const label = stamped.version_name
    ? `${stamped.name} | v${stamped.version} | ${stamped.version_name}`
    : `${stamped.name} | v${stamped.version} (release)`;
  console.log(`[build] Manifest: ${label}`);
  return stamped;
}

function copyStaticAssets(targetDir = distDir) {
  const iconsSrc = path.join(rootDir, "icons");
  if (!existsSync(iconsSrc)) {
    throw new Error("Missing required icons/ directory.");
  }
  cpSync(iconsSrc, path.join(targetDir, "icons"), {
    recursive: true
  });

  for (const file of staticFiles) {
    copyFile(file.src, targetDir, file.dest);
  }

  writeManifest(targetDir);
}

function verifyBuildOutputs(targetDir) {
  const expectedFiles = [
    "manifest.json",
    ...bundles.map((b) => b.outfile),
    ...staticFiles.map((f) => f.dest)
  ];

  for (const relPath of expectedFiles) {
    const absPath = path.join(targetDir, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Build verification failed: missing output file ${relPath}`);
    }
    if (statSync(absPath).size === 0) {
      throw new Error(`Build verification failed: empty output file ${relPath}`);
    }
  }
}

/**
 * @param {() => void} onRebuild
 */
function createManifestStampPlugin(onRebuild) {
  return {
    name: "manifest-stamp-on-rebuild",
    setup(build) {
      let isFirstBuild = true;
      build.onEnd((result) => {
        if (result.errors.length > 0) {
          return;
        }
        if (isFirstBuild) {
          isFirstBuild = false;
          return;
        }
        onRebuild();
      });
    }
  };
}

function createBuildOptions(bundle, targetDir, plugins = []) {
  return {
    entryPoints: [path.join(rootDir, bundle.entryPoint)],
    outfile: path.join(targetDir, bundle.outfile),
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: bundle.format,
    sourcemap: isWatch && !isRelease,
    logLevel: "info",
    plugins
  };
}

function watchStaticAssets() {
  const dirTargets = [
    { relPath: "icons", ignoreTs: false },
    { relPath: "src/popup", ignoreTs: true },
    { relPath: "src/options", ignoreTs: true },
    { relPath: "src/content", ignoreTs: true }
  ];
  const rootMetaFiles = new Set(["package.json", "manifest.json"]);

  /** @type {import("node:fs").FSWatcher[]} */
  const watchers = [];
  let timer = null;
  const scheduleCopy = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      try {
        copyStaticAssets(distDir);
        console.log("[build] Static assets synced to dist/");
      } catch (err) {
        console.error("[build] Failed to copy static assets:", err);
      }
    }, 50);
  };

  try {
    const rootWatcher = watch(rootDir, { recursive: false }, (_eventType, filename) => {
      if (!filename || rootMetaFiles.has(String(filename))) {
        scheduleCopy();
      }
    });
    rootWatcher.on("error", (err) => {
      console.error("[build] Root watcher error:", err);
    });
    watchers.push(rootWatcher);
  } catch (err) {
    console.error("[build] Failed to watch root directory:", err);
  }

  for (const target of dirTargets) {
    const absPath = path.join(rootDir, target.relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    try {
      const watcher = watch(absPath, { recursive: false }, (_eventType, filename) => {
        if (target.ignoreTs && filename && /\.(?:ts|tsx|mts|cts)$/i.test(String(filename))) {
          return;
        }
        scheduleCopy();
      });
      watcher.on("error", (err) => {
        console.error(`[build] Watcher error on ${target.relPath}:`, err);
      });
      watchers.push(watcher);
    } catch (err) {
      console.error(`[build] Failed to watch ${target.relPath}:`, err);
    }
  }

  return () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // ignore close errors during shutdown
      }
    }
  };
}

async function main() {
  if (isWatch) {
    rmSync(distDir, { recursive: true, force: true });
    mkdirSync(distDir, { recursive: true });
    copyStaticAssets(distDir);

    let stampTimer = null;
    const scheduleManifestStamp = () => {
      if (stampTimer) {
        clearTimeout(stampTimer);
      }
      stampTimer = setTimeout(() => {
        try {
          writeManifest(distDir);
        } catch (err) {
          console.error("[build] Failed to stamp manifest:", err);
        }
      }, 50);
    };

    const contexts = await Promise.all(
      bundles.map((bundle) =>
        esbuild.context(
          createBuildOptions(bundle, distDir, [
            createManifestStampPlugin(scheduleManifestStamp)
          ])
        )
      )
    );
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    const stopAssetWatch = watchStaticAssets();

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      if (stampTimer) {
        clearTimeout(stampTimer);
        stampTimer = null;
      }
      stopAssetWatch();
      await Promise.allSettled(contexts.map((ctx) => ctx.dispose()));
      process.exit(0);
    };

    process.once("SIGINT", () => {
      void shutdown();
    });
    process.once("SIGTERM", () => {
      void shutdown();
    });

    console.log("[build] Watching TypeScript bundles and static assets…");
    return;
  }

  const stagingDir = path.join(rootDir, `.dist-staging-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(stagingDir, { recursive: true });
    copyStaticAssets(stagingDir);
    await Promise.all(bundles.map((bundle) => esbuild.build(createBuildOptions(bundle, stagingDir))));
    verifyBuildOutputs(stagingDir);
    rmSync(distDir, { recursive: true, force: true });
    renameSync(stagingDir, distDir);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  console.log(
    isRelease
      ? "[build] Built release extension to dist/"
      : "[build] Built dev extension to dist/"
  );
}

main().catch((err) => {
  console.error("[build] Build failed:", err);
  process.exit(1);
});
