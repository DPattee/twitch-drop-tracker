import esbuild from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync, watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const isWatch = process.argv.includes("--watch");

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

function copyStaticAssets() {
  copyFile("manifest.json", "manifest.json");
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
}

function createBuildOptions(bundle) {
  return {
    entryPoints: [path.join(rootDir, bundle.entryPoint)],
    outfile: path.join(rootDir, bundle.outfile),
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: bundle.format,
    sourcemap: isWatch,
    logLevel: "info"
  };
}

function watchStaticAssets() {
  const watchTargets = [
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
    const contexts = await Promise.all(
      bundles.map((bundle) => esbuild.context(createBuildOptions(bundle)))
    );
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    watchStaticAssets();
    console.log("[build] Watching TypeScript bundles and static assets…");
    return;
  }

  await Promise.all(bundles.map((bundle) => esbuild.build(createBuildOptions(bundle))));
  console.log("[build] Built extension to dist/");
}

main().catch((err) => {
  console.error("[build] Build failed:", err);
  process.exit(1);
});
