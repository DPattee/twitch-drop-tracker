import esbuild from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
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
    outfile: "dist/background.js",
    format: "esm"
  },
  {
    entryPoint: "src/content/content.ts",
    outfile: "dist/content.js",
    format: "iife"
  },
  {
    entryPoint: "src/popup/popup.ts",
    outfile: "dist/popup/popup.js",
    format: "esm"
  },
  {
    entryPoint: "src/options/options.ts",
    outfile: "dist/options/options.js",
    format: "esm"
  }
];

function copyFile(srcRel, destRel) {
  const src = path.join(rootDir, srcRel);
  const dest = path.join(distDir, destRel);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest);
}

function writeManifest() {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const sourceManifest = JSON.parse(readFileSync(path.join(rootDir, "manifest.json"), "utf8"));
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

  const dest = path.join(distDir, "manifest.json");
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, `${JSON.stringify(stamped, null, 2)}\n`, "utf8");

  const label = stamped.version_name
    ? `${stamped.name} | v${stamped.version} | ${stamped.version_name}`
    : `${stamped.name} | v${stamped.version} (release)`;
  console.log(`[build] Manifest: ${label}`);
  return stamped;
}

function copyStaticAssets() {
  cpSync(path.join(rootDir, "icons"), path.join(distDir, "icons"), {
    recursive: true
  });

  const phase3ContentCss = path.join(rootDir, "src/content/content.css");
  const legacyContentCss = path.join(rootDir, "src/content.css");
  if (existsSync(phase3ContentCss)) {
    copyFile("src/content/content.css", "content.css");
  } else if (existsSync(legacyContentCss)) {
    copyFile("src/content.css", "content.css");
  }

  copyFile("src/popup/popup.html", "popup/popup.html");
  copyFile("src/popup/popup.css", "popup/popup.css");
  copyFile("src/options/options.html", "options/options.html");
  copyFile("src/options/options.css", "options/options.css");

  writeManifest();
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

function createBuildOptions(bundle, plugins = []) {
  return {
    entryPoints: [path.join(rootDir, bundle.entryPoint)],
    outfile: path.join(rootDir, bundle.outfile),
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
  const watchTargets = [
    "package.json",
    "manifest.json",
    "icons",
    "src/popup",
    "src/options",
    "src/content",
    "src/content.css"
  ];

  let timer = null;
  const scheduleCopy = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      try {
        copyStaticAssets();
        console.log("[build] Static assets synced to dist/");
      } catch (err) {
        console.error("[build] Failed to copy static assets:", err);
      }
    }, 50);
  };

  for (const relPath of watchTargets) {
    const absPath = path.join(rootDir, relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    watch(absPath, { recursive: false }, () => {
      scheduleCopy();
    });
  }
}

async function main() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  copyStaticAssets();

  if (isWatch) {
    let stampTimer = null;
    const scheduleManifestStamp = () => {
      if (stampTimer) {
        clearTimeout(stampTimer);
      }
      stampTimer = setTimeout(() => {
        try {
          writeManifest();
        } catch (err) {
          console.error("[build] Failed to stamp manifest:", err);
        }
      }, 50);
    };

    const contexts = await Promise.all(
      bundles.map((bundle) =>
        esbuild.context(
          createBuildOptions(bundle, [createManifestStampPlugin(scheduleManifestStamp)])
        )
      )
    );
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    watchStaticAssets();
    console.log("[build] Watching TypeScript bundles and static assets…");
    return;
  }

  await Promise.all(bundles.map((bundle) => esbuild.build(createBuildOptions(bundle))));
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
