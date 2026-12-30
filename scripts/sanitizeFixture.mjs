import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_VALUE_RE = /\b(?:oauth(?::|\s+)|bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SENSITIVE_KEY_RE =
  /^(?:auth[-_]?token|authorization|token|access[-_]?token|refresh[-_]?token|cookie|set[-_]?cookie|integrity|client[-_]?integrity|email|ip|ipAddress|session[-_]?id|device[-_]?id|client[-_]?secret|csrf[-_]?token)$/i;

/**
 * Recursively clones and redacts user-identifying and credential fields from a
 * captured Twitch GQL response payload while preserving campaign, drop, and
 * inventory structure for regression tests.
 * @param {unknown} payload
 * @returns {unknown}
 */
export function sanitizeGqlFixture(payload) {
  const activeStack = new WeakSet();

  function visit(node, parentKey) {
    if (typeof node === "string") {
      return node.replace(TOKEN_VALUE_RE, "[REDACTED_TOKEN]");
    }
    if (!node || typeof node !== "object") {
      return node;
    }
    if (activeStack.has(node)) {
      return "[CIRCULAR]";
    }

    activeStack.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => visit(item, parentKey));
      }

      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [key, value] of Object.entries(node)) {
        if (SENSITIVE_KEY_RE.test(key)) {
          out[key] = "[REDACTED]";
          continue;
        }

        if (parentKey === "currentUser" || parentKey === "user") {
          if (key === "id") {
            out[key] = "redacted-user-id";
            continue;
          }
          if (key === "login") {
            out[key] = "redacted_viewer";
            continue;
          }
          if (key === "displayName") {
            out[key] = "Redacted Viewer";
            continue;
          }
        }

        out[key] = visit(value, key);
      }
      return out;
    } finally {
      activeStack.delete(node);
    }
  }

  return visit(payload, "");
}

/**
 * Strips scripts, styles, comments, inline event handlers, and token-like
 * strings from captured `/drops/campaigns` HTML, keeping `<main>` content
 * intact when present.
 * @param {string} html
 * @returns {string}
 */
export function sanitizeDomFixture(html) {
  if (typeof html !== "string") {
    return "";
  }

  const mainMatch = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i);
  let cleaned = mainMatch ? mainMatch[0] : html;

  cleaned = cleaned
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:data-user-id|data-login|data-auth-token)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:javascript|vbscript)\s*:/gi, "about:blank#")
    .replace(TOKEN_VALUE_RE, "[REDACTED_TOKEN]");

  return cleaned.trim();
}

function printUsage(stream = process.stderr) {
  stream.write(
    "Usage: node scripts/sanitizeFixture.mjs --type <gql|dom> <input-file> [output-file]\n"
  );
}

function runCli() {
  const args = process.argv.slice(2);
  let type = "";
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printUsage(process.stdout);
      process.exit(0);
    } else if (arg === "--type" && i + 1 < args.length) {
      type = args[i + 1];
      i += 1;
    } else if (arg.startsWith("--type=")) {
      type = arg.slice("--type=".length);
    } else if (arg.startsWith("-")) {
      console.error(`[sanitize] Unknown option: ${arg}`);
      printUsage();
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 2 || (type !== "gql" && type !== "dom") || !positional[0]) {
    printUsage();
    process.exit(1);
  }

  const [inputPath, outputPath] = positional;
  const resolvedInput = path.resolve(inputPath);
  let raw;
  try {
    raw = readFileSync(resolvedInput, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[sanitize] Failed to read "${inputPath}": ${detail}`);
    process.exit(1);
  }

  let result;
  if (type === "gql") {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[sanitize] Invalid JSON in "${inputPath}": ${detail}`);
      process.exit(1);
    }
    result = `${JSON.stringify(sanitizeGqlFixture(parsed), null, 2)}\n`;
  } else {
    result = `${sanitizeDomFixture(raw)}\n`;
  }

  if (outputPath) {
    const resolvedOutput = path.resolve(outputPath);
    try {
      mkdirSync(path.dirname(resolvedOutput), { recursive: true });
      writeFileSync(resolvedOutput, result, "utf8");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[sanitize] Failed to write "${outputPath}": ${detail}`);
      process.exit(1);
    }
    console.log(`[sanitize] Wrote sanitized ${type} fixture to ${outputPath}`);
  } else {
    process.stdout.write(result);
  }
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1]) {
  let invokedFile = path.resolve(process.argv[1]);
  try {
    invokedFile = realpathSync(invokedFile);
  } catch {
    // keep resolved path if realpath fails
  }
  if (invokedFile === currentFile) {
    runCli();
  }
}
