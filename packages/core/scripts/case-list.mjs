#!/usr/bin/env node
/** List compiled cases:  pnpm case:list */

import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

const { listCases, readCase } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "compiler", "index.js")).href
);

const names = listCases(REPO_ROOT);
if (names.length === 0) {
  console.log("(no cases yet — run: pnpm case:compile --session latest)");
  process.exit(0);
}

for (const name of names) {
  try {
    const c = readCase(REPO_ROOT, name);
    const verdict = c.source.verdict ? `  录制结论=${c.source.verdict}` : "";
    console.log(
      `${name.padEnd(28)} actions=${String(c.actions.length).padStart(2)}  assertions=${String(
        c.assertions.length
      ).padStart(2)}  via=${c.compile.via}${verdict}`
    );
  } catch (err) {
    console.log(`${name.padEnd(28)} (unreadable: ${err instanceof Error ? err.message : err})`);
  }
}
