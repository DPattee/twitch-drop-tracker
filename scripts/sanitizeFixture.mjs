import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_VALUE_RE = /\b(?:oauth:|bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SENSITIVE_KEY_RE = /^(?:auth[-_]?token|authorization|token|access[-_]?token|refresh[-_]?token|cookie|integrity|client[-_]?integrity|email|ip|ipAddress)$/i;

/**
 * Recursively clones and redacts user-identifying and credential fields from a
 * captured Twitch GQL response payload while preserving campaign, drop, and
 * inventory structure for regression tests.
 * @param {unknown} payload
 * @returns {unknown}
 */
export function sanitizeGqlFixture(payload) {
  function visit(node, parentKey) {
    if (typeof node === "string") {
      return node.replace(TOKEN_VALUE_RE, "[REDACTED_TOKEN]");
    }
    if (Array.isArray(node)) {
      return node.map((item) => visit(item, parentKey));
    }
    if (!node || typeof node !== "object") {
      return node;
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
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:data-user-id|data-login|data-auth-token)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "about:blank#")
    .replace(TOKEN_VALUE_RE, "[REDACTED_TOKEN]");

  return cleaned.trim();
}

function runCli() {
  const args = process.argv.slice(2);
  let type = "";
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--type" && i + 1 < args.length) {
      type = args[i + 1];
      i += 1;
    } else {
      positional.push(args[i]);
    }
  }

  const [inputPath, outputPath] = positional;
  if ((type !== "gql" && type !== "dom") || !inputPath) {
    console.error(
      "Usage: node scripts/sanitizeFixture.mjs --type <gql|dom> <input-file> [output-file]"
    );
    process.exit(1);
  }

  const raw = readFileSync(path.resolve(inputPath), "utf8");
  const result =
    type === "gql"
      ? `${JSON.stringify(sanitizeGqlFixture(JSON.parse(raw)), null, 2)}\n`
      : `${sanitizeDomFixture(raw)}\n`;

  if (outputPath) {
    writeFileSync(path.resolve(outputPath), result, "utf8");
    console.log(`[sanitize] Wrote sanitized ${type} fixture to ${outputPath}`);
  } else {
    process.stdout.write(result);
  }
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
