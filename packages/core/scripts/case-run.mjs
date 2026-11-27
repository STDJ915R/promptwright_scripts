#!/usr/bin/env node
/**
 * Run a compiled case with Playwright. No model is involved.
 *
 *   pnpm case:run clss-tb999
 *   pnpm case:run clss-tb999 --headed        # watch the browser
 *   pnpm case:run clss-tb999 --channel chrome
 *
 * Exit code 0 = all assertions passed, 1 = failed, 2 = setup problem.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL, fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const caseName = args.case || args._[0];
if (!caseName || args.help) {
  console.log(`Usage: pnpm case:run <name> [--headed] [--keep-open] [--skip-missing] [--slow-mo 600] [--step-delay 1200]
         [--channel chrome] [--timeout 20000]`);
  process.exit(caseName ? 0 : 2);
}

function resolvePlaywright() {
  const candidates = [
    path.join(REPO_ROOT, "packages", "desktop", "node_modules", "@playwright", "test", "index.mjs"),
    path.join(REPO_ROOT, "packages", "desktop", "node_modules", "@playwright", "test", "index.js"),
    path.join(REPO_ROOT, "node_modules", "@playwright", "test", "index.js"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

const pwPath = resolvePlaywright();
if (!pwPath) {
  console.error("✘ @playwright/test not found (looked in packages/desktop/node_modules)");
  process.exit(2);
}

const { readCase, runCase } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "compiler", "index.js")).href
);
const pw = await import(pathToFileURL(pwPath).href);

let caseFile;
try {
  caseFile = readCase(REPO_ROOT, caseName);
} catch (err) {
  console.error(`✘ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

console.log(`▶ case: ${caseFile.name}`);
if (caseFile.source.verdict) {
  console.log(`  录制时结论: ${caseFile.source.verdict}`);
}
console.log("");

const channel = args.channel === "none" ? undefined : args.channel || "chrome";
const keepOpen = Boolean(args["keep-open"] || args.keep);
const slowMo = args["slow-mo"] ? Number(args["slow-mo"]) : args.slowmo ? Number(args.slowmo) : undefined;
const stepDelayMs = args["step-delay"] ? Number(args["step-delay"]) : undefined;
const skipMissing = Boolean(args["skip-missing"]);
let browserHandle = null;

const result = await runCase(caseFile, pw, {
  headless: !args.headed,
  channel,
  keepOpen,
  skipMissing,
  slowMo,
  stepDelayMs,
  onBrowser: (b) => {
    browserHandle = b;
  },
  timeoutMs: args.timeout ? Number(args.timeout) : undefined,
  onStep: (s) => {
    const mark = s.ok ? "✔" : "✘";
    console.log(`${mark} ${String(s.index).padStart(2)}. ${s.label}  (${s.durationMs}ms)`);
    if (!s.ok && s.detail) {
      console.log("\n" + s.detail.split("\n").map((l) => "     " + l).join("\n") + "\n");
    }
  },
});

console.log("");
if (result.passed) {
  const sk = result.skipped ? `  [skipped ${result.skipped}]` : "";
  console.log(`✔ PASSED  ${caseFile.name}  (${result.durationMs}ms)${sk}`);
  if (result.skipped && caseFile.assertions.length === 0) {
    console.log(
      `\n⚠ 本用例跳过了 ${result.skipped} 步，且没有任何断言 —— 这个 PASSED 不代表功能正确。`
    );
  }
} else {
  console.log(`✘ FAILED  ${caseFile.name}  (${result.durationMs}ms)`);
  if (result.error) console.log(`  ${result.error}`);
}

if (keepOpen && browserHandle) {
  console.log("\n浏览器保持打开 —— 检查完按回车关闭（或 Ctrl+C 退出）…");
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question("");
    rl.close();
    await browserHandle.close().catch(() => undefined);
  } else {
    await new Promise((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
    await browserHandle.close().catch(() => undefined);
  }
}

process.exit(result.passed ? 0 : 1);
