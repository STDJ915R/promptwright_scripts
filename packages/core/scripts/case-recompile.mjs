#!/usr/bin/env node
/**
 * Recompile an existing recording without re-running the model.
 *
 *   pnpm case:recompile 8ada5405
 *   pnpm case:recompile latest --name case-8ada5405-2026-11-12
 *
 * Why: the compiler rules evolve much faster than recordings do. Re-compiling a
 * stored `events.jsonl` lets you try new heuristics (locators, ordering, batching)
 * against the same evidence, without asking the agent to walk the app again.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const SESSIONS = path.join(os.homedir(), ".copilot", "session-state");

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
if (args.help || args._.length === 0) {
  console.log(`Usage: pnpm case:recompile <sessionId|latest> [--name <caseName>] [--list]

  <sessionId>  会话 id 前缀（如 8ada5405）或 latest
  --name       覆盖用例名（默认沿用 case-<id8>-<date>）
  --list       只列出最近 10 个会话，不编译`);
  process.exit(args._.length === 0 ? 2 : 0);
}

if (!existsSync(SESSIONS)) {
  console.error(`✘ 找不到会话目录：${SESSIONS}`);
  process.exit(2);
}

const dirs = readdirSync(SESSIONS)
  .map((d) => path.join(SESSIONS, d))
  .filter((d) => statSync(d).isDirectory())
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

if (args.list) {
  dirs.slice(0, 10).forEach((d) => {
    const t = new Date(statSync(d).mtimeMs);
    console.log(`${path.basename(d)}  ${t.toISOString().slice(0, 16).replace("T", " ")}`);
  });
  process.exit(0);
}

const wanted = String(args._[0] ?? args.session ?? "latest");
const dir =
  wanted === "latest" ? dirs[0] : dirs.find((d) => path.basename(d).startsWith(wanted));

if (!dir) {
  console.error(`✘ 找不到会话：${wanted}`);
  process.exit(2);
}
const eventsPath = path.join(dir, "events.jsonl");
if (!existsSync(eventsPath)) {
  console.error(`✘ 该会话没有 events.jsonl：${eventsPath}`);
  process.exit(2);
}

const sessionId = path.basename(dir);
const { compileCase } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "compiler", "index.js")).href
);

console.log(`▶ recompile session: ${sessionId}`);
const result = await compileCase({
  eventsPath,
  name: args.name,
  repoRoot: REPO_ROOT,
});

console.log(`  用例: ${result.caseFile.name}`);
console.log(`  动作: ${result.caseFile.actions.length} | 断言: ${result.caseFile.assertions.length}`);
for (const w of result.warnings) console.log(`  - ${w}`);
console.log(`✔ 已写入: ${path.relative(REPO_ROOT, result.dir)}`);
console.log(`  运行:   pnpm case:run ${result.caseFile.name}`);
