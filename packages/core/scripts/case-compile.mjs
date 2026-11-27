#!/usr/bin/env node
/**
 * Compile a recorded agent run into a deterministic case, with a human review step.
 *
 *   pnpm case:compile --session 98d3d6ed                 # interactive: review, then save
 *   pnpm case:compile --session latest --name clss-tb999 --yes   # non-interactive
 *   pnpm case:compile --session latest --no-llm           # rules only (no model)
 *
 * Reads  <home>/.copilot/session-state/<id>/events.jsonl
 * Writes cases/<name>/{case.json, README.md}  — only after you confirm.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const CASES_ROOT = path.join(REPO_ROOT, "cases");
const IS_WINDOWS = process.platform === "win32";

/* ------------------------------ args ------------------------------ */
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
if (args.help) {
  console.log(`Usage: pnpm case:compile --session <id|latest> [--name <name>] [--yes|--no-llm]
  [--provider-url <url>] [--provider-model <model>] [--provider-key <key>] [--timeout <seconds>]
  [--no-verify] [--strict-assertions]
  [--prompt <file.md>] [--script|--record] [--no-assertions]

  --prompt <file.md>  直接用该提示词当脚本（动作/断言都来自提示词，忽略录制动作）
  --script            强制脚本模式（提示词来自会话）
  --record            强制录制模式（忽略提示词里的 动作： 行）
  --no-assertions     不生成任何断言：用例 PASS 只代表“动作全部执行成功”（纯自然语言用法）`);
  process.exit(0);
}

const assumeYes = Boolean(args.yes || args.y);
const useLlm = !args["no-llm"];

/* --------------------------- session dir --------------------------- */
const sessionRoot = path.join(os.homedir(), ".copilot", "session-state");

function listSessions() {
  if (!existsSync(sessionRoot)) return [];
  return readdirSync(sessionRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = path.join(sessionRoot, e.name);
      const events = path.join(dir, "events.jsonl");
      let mtime = 0;
      try {
        mtime = statSync(events).mtimeMs;
      } catch {}
      return { id: e.name, dir, events, mtime };
    })
    .filter((s) => existsSync(s.events))
    .sort((a, b) => b.mtime - a.mtime);
}

function resolveSession(wanted) {
  const all = listSessions();
  if (all.length === 0) throw new Error(`no sessions under ${sessionRoot}`);
  if (!wanted || wanted === "latest") return all[0];
  const matches = all.filter((s) => s.id === wanted || s.id.startsWith(wanted));
  if (matches.length === 0) throw new Error(`no session matching "${wanted}"`);
  if (matches.length > 1) {
    throw new Error(
      `ambiguous session "${wanted}": ${matches.map((m) => m.id.slice(0, 8)).join(", ")}`
    );
  }
  return matches[0];
}

/* ---------------------------- provider ---------------------------- */
function readProviderFromConfig() {
  const candidates = [
    path.join(os.homedir(), "AppData", "Roaming", "Promptwright", "config.yaml"),
    path.join(os.homedir(), "AppData", "Roaming", "promptwright", "config.yaml"),
    path.join(REPO_ROOT, "promptwright.config.yaml"),
  ];
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    try {
      const { parse } = require("yaml");
      const cfg = parse(readFileSync(f, "utf-8"));
      const p = cfg?.provider;
      const envKey = process.env.PROMPTWRIGHT_PROVIDER_API_KEY;
      if (p?.baseUrl && p?.model) {
        return {
          baseUrl: p.baseUrl,
          model: p.model,
          apiKey: p.apiKey || envKey,
          source: f,
        };
      }
    } catch {}
  }
  return undefined;
}

function resolveProvider() {
  const baseUrl = args["provider-url"] || process.env.PROMPTWRIGHT_PROVIDER_BASE_URL;
  const model = args["provider-model"] || process.env.PROMPTWRIGHT_PROVIDER_MODEL;
  const keyFlag = ["provider", "key"].join("-");
  const token =
    args[keyFlag] ||
    process.env.PROMPTWRIGHT_PROVIDER_API_KEY ||
    process.env.PROMPTWRIGHT_PROVIDER_BEARER_TOKEN;
  if (baseUrl && model) return { baseUrl, model, apiKey: token, source: "cli/env" };
  return readProviderFromConfig();
}

/* ---------------------------- rendering ---------------------------- */
function locatorText(spec) {
  if (spec.by === "role") return `role=${spec.role}${spec.name ? ` name="${spec.name}"` : ""}`;
  if (spec.by === "text") return `text=${spec.regex ? `/${spec.text}/` : `"${spec.text}"`}`;
  if (spec.by === "label") return `label="${spec.label}"`;
  if (spec.by === "placeholder") return `placeholder="${spec.placeholder}"`;
  return `css=${spec.selector}`;
}

function printCase(c) {
  console.log(`\n▶ 用例名: ${c.name}`);
  console.log(`  来源会话: ${c.source.sessionId}`);
  if (c.source.verdict) console.log(`  录制结论: ${c.source.verdict}`);

  console.log(`\n▶ 动作 (${c.actions.length})`);
  c.actions.forEach((a, i) => {
    if (a.kind === "goto") console.log(`  ${i + 1}. goto ${a.url}`);
    else if (a.kind === "raw") console.log(`  ${i + 1}. ⚠ raw: ${a.command}`);
    else {
      const val = "value" in a && a.value !== undefined ? ` = ${JSON.stringify(a.value)}` : "";
      console.log(`  ${i + 1}. ${a.kind} ${locatorText(a.locator)}${val}`);
    }
  });

  console.log(`\n▶ 断言 (${c.assertions.length})`);
  c.assertions.forEach((a, i) => {
    const loc = locatorText(a.locator);
    if (a.kind === "toHaveText") console.log(`  A${i + 1}. ${loc} 文本 == ${JSON.stringify(a.expected)}`);
    else if (a.kind === "toContainText") console.log(`  A${i + 1}. ${loc} 包含 ${JSON.stringify(a.expected)}`);
    else if (a.kind === "toHaveCount") console.log(`  A${i + 1}. ${loc} 数量 == ${a.expected}`);
    else console.log(`  A${i + 1}. ${loc} 可见`);
  });

  if (c.compile.notes.length) {
    console.log(`\n▶ 编译备注`);
    c.compile.notes.forEach((n) => console.log(`  - ${n}`));
  }
}

/* ------------------------------ main ------------------------------ */
await (async () => {
const { compileCaseDraft, writeCase } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "compiler", "index.js")).href
);

function openInEditor(file) {
  const editor = process.env.EDITOR || process.env.VISUAL || (IS_WINDOWS ? "notepad" : "vi");
  const res = spawnSync(editor, [file], { stdio: "inherit" });
  if (res.error) throw new Error(`failed to open editor "${editor}": ${res.error.message}`);
}

try {
  const session = resolveSession(args.session);
  const provider = useLlm ? resolveProvider() : undefined;

  console.log(`▶ session : ${session.id}`);
  console.log(`  events  : ${session.events}`);
  console.log(
    `  provider: ${provider ? `${provider.model} @ ${provider.baseUrl} (${provider.source})` : "none (rules)"}`
  );

  // 方案 B：可以直接用一份提示词文件当脚本（动作 + 断言都由提示词决定）
  let steps;
  let mode;
  if (args.prompt) {
    const promptPath = path.isAbsolute(args.prompt) ? args.prompt : path.resolve(process.cwd(), args.prompt);
    const text = readFileSync(promptPath, "utf-8");
    steps = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    mode = "script";
    console.log(`  prompt  : ${promptPath}（${steps.length} 行，脚本模式）`);
  }
  if (args.script) mode = "script";
  const assertions = args["no-assertions"] ? "none" : "auto";
  if (args.record) mode = "record";

  const draft = await compileCaseDraft({
    eventsPath: session.events,
    name: args.name,
    repoRoot: REPO_ROOT,
    provider,
    steps,
    mode,
    assertions,
    // --timeout is in SECONDS (human-friendly); the core expects milliseconds.
    timeoutMs: args.timeout ? Math.round(Number(args.timeout) * 1000) : undefined,
  });

  let caseFile = draft.caseFile;
  printCase(caseFile);

  /* ---------------------- assertion dry-run (方案A) ---------------------- */
  // Replay the compiled case once and check whether every assertion actually hits
  // something. This catches model-invented assertions (e.g. "row contains No Data"
  // on a page whose empty state lives outside any <tr>) before they get saved.
  let verifyResult = null;
  if (!args["no-verify"]) {
    console.log("\n▶ 试跑校验（会真实执行一次这条用例）…");
    try {
      const repoRoot = REPO_ROOT;
      const pwPath = [
        path.join(repoRoot, "packages", "desktop", "node_modules", "@playwright", "test", "index.mjs"),
        path.join(repoRoot, "packages", "desktop", "node_modules", "@playwright", "test", "index.js"),
      ].find((f) => existsSync(f));
      if (!pwPath) throw new Error("@playwright/test not found");

      const { runCase } = await import(
        pathToFileURL(path.join(repoRoot, "packages", "core", "dist", "compiler", "index.js")).href
      );
      const pw = await import(pathToFileURL(pwPath).href);

      verifyResult = await runCase(caseFile, pw, {
        headless: true,
        channel: "chrome",
        // Verification is a smoke check: keep it snappy, independent of --timeout
        // (which is the budget for the compile-time model call).
        timeoutMs: 15000,
      });

      for (const s of verifyResult.steps) {
        const mark = s.ok ? "✔" : "✘";
        console.log(`  ${mark} ${String(s.index).padStart(2)}. ${s.label}  (${s.durationMs}ms)`);
      }
      const failedAsserts = verifyResult.steps.filter(
        (s) => !s.ok && String(s.label).startsWith("assert:")
      );
      if (failedAsserts.length > 0) {
        console.log(`\n⚠ 断言校验：${failedAsserts.length} 条断言没能通过（见上面 ✘ 行）。`);
        console.log("  这些断言很可能是模型“看快照编出来的”，建议先改掉再保存。");
      } else {
        console.log("\n✔ 断言校验：全部通过");
      }
    } catch (err) {
      console.log(`  ⚠ 试跑校验失败（不影响保存）：${err instanceof Error ? err.message : String(err)}`);
      verifyResult = null;
    }
  }

  if (verifyResult) {
    caseFile.compile = {
      ...caseFile.compile,
      verify: {
        ranAt: new Date().toISOString(),
        passed: verifyResult.passed,
        steps: verifyResult.steps.map((s) => ({
          index: s.index,
          label: s.label,
          ok: s.ok,
          detail: s.detail ? String(s.detail).slice(0, 300) : undefined,
        })),
      },
    };
  }

  const failedAsserts = verifyResult
    ? verifyResult.steps.filter((s) => !s.ok && String(s.label).startsWith("assert:"))
    : [];
  if (failedAsserts.length > 0 && args["strict-assertions"]) {
    console.error("\n✘ --strict-assertions：存在未通过的断言，拒绝保存。");
    process.exitCode = 7;
    return;
  }


  if (draft.warnings.length) {
    console.log(`\n⚠ 警告`);
    draft.warnings.forEach((w) => console.log(`  - ${w}`));
  }

  /* ---------------------- assertion warning ---------------------- */
  // Non-blocking: a case with 0 assertions verifies nothing, but we only warn —
  // the operator decides. (This used to be a hard gate; reverted on request.)
  if (caseFile.assertions.length === 0) {
    console.warn(
      [
        "",
        "⚠ 断言数量为 0 —— 这条用例不会验证任何东西（仅提醒，仍会照常保存）。",
        "  常见原因：编译期模型调用失败，且规则回退没匹配到句式。",
        "  建议：确认模型可用后重编，或在提示词里写明确的可观测校验。",
      ].join("\n")
    );
  }

  /* ---------------------- human review gate ---------------------- */
  const dir = path.join(CASES_ROOT, caseFile.name);
  const draftFile = path.join(dir, "case.json");

  const save = () => {
    writeCase(REPO_ROOT, caseFile);
    console.log(`\n✔ 已写入: ${path.relative(REPO_ROOT, dir)}`);
    console.log(`  运行:   pnpm case:run ${caseFile.name}`);
  };

  if (assumeYes) {
    save();
  } else if (!process.stdin.isTTY) {
    console.error(
      `\n✘ 非交互环境：未写入。确认请加 --yes（或先在终端里手动运行本命令）。`
    );
    process.exitCode = 3; return;
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let done = false;
    while (!done) {
      const answer = (await rl.question("\n写入 cases/ ？[y]es / [n]o / [e]dit JSON: "))
        .trim()
        .toLowerCase();
      if (answer === "y" || answer === "yes") {
        rl.close();
        save();
        done = true;
      } else if (answer === "n" || answer === "no") {
        rl.close();
        console.log("已取消，未写入任何文件。");
        process.exitCode = 4; return;
      } else if (answer === "e" || answer === "edit") {
        rl.close();
        mkdirSync(dir, { recursive: true });
        writeFileSync(draftFile, JSON.stringify(caseFile, null, 2) + "\n", "utf-8");
        console.log(`打开编辑器: ${draftFile}`);
        openInEditor(draftFile);
        try {
          caseFile = JSON.parse(readFileSync(draftFile, "utf-8"));
          if (!Array.isArray(caseFile.actions) || !Array.isArray(caseFile.assertions)) {
            throw new Error("case.json missing actions/assertions arrays");
          }
        } catch (err) {
          console.error(`✘ 编辑后的 JSON 无效：${err instanceof Error ? err.message : err}`);
          process.exitCode = 5; return;
        }
        printCase(caseFile);
        save();
        done = true;
      } else {
        console.log("请输入 y / n / e");
      }
    }
  }
} catch (err) {
  console.error(`\n✘ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1; return;
}

})();