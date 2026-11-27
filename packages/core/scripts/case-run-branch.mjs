#!/usr/bin/env node
/**
 * Branch runner (方案 B' v2) — executes a cases/<name>/branches.json plan.
 *
 *   pnpm case:run-branch <name> [--headed] [--keep-open] [--slow-mo 600] [--step-delay 1200]
 *
 * branches.json (v2):
 *   { schema:"promptwright.branches/2",
 *     nodes:[ { condition:{locator,timeoutMs}, then:{actions,nodes}, else:{actions,nodes} } ] }
 *
 * Nodes are evaluated in order: probe the condition on the live page, run the chosen
 * block (recursively), then continue with the next node, and finally run assertions.
 * Legacy v1 files ({condition, then:[], else:[]}) are still accepted.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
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
  console.log(
    `Usage: pnpm case:run-branch <name> [--headed] [--keep-open] [--slow-mo 600] [--step-delay 1200] [--timeout 20000]`
  );
  process.exit(caseName ? 0 : 2);
}

function resolvePlaywright() {
  const candidates = [
    path.join(REPO_ROOT, "packages", "desktop", "node_modules", "@playwright", "test", "index.mjs"),
    path.join(REPO_ROOT, "packages", "desktop", "node_modules", "@playwright", "test", "index.js"),
    path.join(REPO_ROOT, "node_modules", "@playwright", "test", "index.js"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

const pwPath = resolvePlaywright();
if (!pwPath) {
  console.error("✘ @playwright/test not found");
  process.exit(2);
}

const core = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "compiler", "index.js")).href
);
const pw = await import(pathToFileURL(pwPath).href);

let caseFile;
try {
  caseFile = core.readCase(REPO_ROOT, caseName);
} catch (err) {
  console.error(`✘ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const branchFile = path.join(core.caseDir(REPO_ROOT, caseName), "branches.json");
let plan = null;
if (existsSync(branchFile)) {
  const raw = JSON.parse(readFileSync(branchFile, "utf-8"));
  if (raw && Array.isArray(raw.nodes)) {
    plan = raw;
  } else if (raw && raw.condition) {
    // legacy v1 -> wrap into one node
    plan = {
      schema: "promptwright.branches/2",
      nodes: [
        {
          condition: raw.condition,
          then: { actions: raw.then ?? [], nodes: [] },
          else: { actions: raw.else ?? [], nodes: [] },
          source: "prompt",
        },
      ],
      note: "legacy v1 plan",
    };
  }
}

const timeout = args.timeout ? Number(args.timeout) : 20000;
const slowMo = args["slow-mo"] ? Number(args["slow-mo"]) : undefined;
const stepDelay = args["step-delay"] ? Number(args["step-delay"]) : undefined;
const headless = !args.headed;

/* ------------------------- no plan: plain run ------------------------- */
if (!plan) {
  console.log("ℹ 没有 branches.json，退化为普通运行。");
  const r = await core.runCase(caseFile, pw, {
    headless,
    channel: "chrome",
    slowMo,
    stepDelayMs: stepDelay,
    timeoutMs: timeout,
  });
  process.exit(r.passed ? 0 : 1);
}

console.log(`▶ case: ${caseFile.name}  (branch plan, ${plan.nodes.length} node(s))`);
if (plan.note) console.log(`  ${plan.note}`);

/* --------------------------- small executor --------------------------- */
let stepNo = 0;
let failed = false;
let skipped = 0;
const started = Date.now();

const browser = await pw.chromium.launch({ channel: "chrome", headless });
const page = await browser.newPage();
page.setDefaultTimeout(timeout);

const settle = async () => {
  try {
    await page.waitForLoadState("networkidle", { timeout: 5000 });
  } catch {}
};

const loc = (spec) => core.locatorForSpec(page, spec);
const label = (a) => {
  if (a.kind === "goto") return `goto ${a.url}`;
  const l = a.locator || {};
  return `${a.kind} ${l.by}:${l.name || l.text || l.selector || ""}`;
};

async function runAction(action) {
  stepNo++;
  const t0 = Date.now();
  const specs = [action.locator, ...(action.fallbacks || [])].filter(Boolean);
  const per = Math.max(1500, Math.floor(timeout / Math.max(1, specs.length)));
  page.setDefaultTimeout(per);
  try {
    let done = false;
    let lastErr = null;
    for (const spec of specs.length ? specs : [null]) {
      try {
        if (action.kind === "goto") {
          await page.goto(action.url, { waitUntil: "domcontentloaded" });
          await settle();
        } else if (spec) {
          const l = loc(spec);
          switch (action.kind) {
            case "click":
              await l.click();
              await settle();
              break;
            case "fill":
              await l.fill(action.value);
              break;
            case "press":
              await l.press(action.key);
              break;
            case "selectOption":
              await l.selectOption(action.value);
              break;
            case "check":
              await l.check();
              break;
            case "toggle": {
              const cls = (await l.getAttribute("class").catch(() => "")) || "";
              const before = /is-checked/.test(cls);
              await l.click();
              await page.waitForTimeout(400);
              const after = /is-checked/.test(
                (await l.getAttribute("class").catch(() => "")) || ""
              );
              if (before === after) throw new Error("toggle did not change state");
              break;
            }
            default:
              throw new Error(`unsupported action: ${action.kind}`);
          }
        }
        done = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!done) throw lastErr ?? new Error("action failed");

    console.log(`✔ ${String(stepNo).padStart(2)}. ${label(action)}  (${Date.now() - t0}ms)`);
    if (stepDelay) await page.waitForTimeout(stepDelay);
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
    if (action.optional) {
      skipped++;
      console.log(`✔ ${String(stepNo).padStart(2)}. ${label(action)}  [optional] [SKIPPED]  (${Date.now() - t0}ms)`);
      return;
    }
    failed = true;
    console.log(`✘ ${String(stepNo).padStart(2)}. ${label(action)}  (${Date.now() - t0}ms)`);
    console.log(`     ${detail}`);
    throw err;
  } finally {
    page.setDefaultTimeout(timeout);
  }
}

async function runBlock(block) {
  for (const action of block.actions ?? []) await runAction(action);
  for (const node of block.nodes ?? []) await runNode(node);
}

async function runNode(node) {
  const cond = node.condition;
  let visible = false;
  try {
    page.setDefaultTimeout(cond.timeoutMs ?? 3000);
    visible = (await loc(cond.locator).count()) > 0;
  } catch {
    visible = false;
  } finally {
    page.setDefaultTimeout(timeout);
  }
  console.log(
    `  ⇢ 判断 ${JSON.stringify(cond.locator)} → ${visible ? "存在，走 then" : "不存在，走 else"}`
  );
  await runBlock(visible ? node.then : node.else);
}

try {
  for (const action of caseFile.actions) await runAction(action);
  for (const node of plan.nodes) await runNode(node);

  for (const assertion of caseFile.assertions ?? []) {
    stepNo++;
    const t0 = Date.now();
    const l = loc(assertion.locator);
    try {
      switch (assertion.kind) {
        case "toBeVisible":
          await pw.expect(l).toBeVisible({ timeout: assertion.timeoutMs ?? timeout });
          break;
        case "toBeHidden":
          await pw.expect(l).toBeHidden({ timeout: assertion.timeoutMs ?? timeout });
          break;
        case "toHaveText":
          await pw.expect(l).toHaveText(assertion.expected, { timeout });
          break;
        case "toContainText":
          await pw.expect(l).toContainText(assertion.expected, { timeout });
          break;
        case "toHaveCount":
          await pw.expect(l).toHaveCount(assertion.expected, { timeout });
          break;
      }
      console.log(`✔ ${String(stepNo).padStart(2)}. assert: ${assertion.kind}  (${Date.now() - t0}ms)`);
    } catch (err) {
      failed = true;
      console.log(`✘ ${String(stepNo).padStart(2)}. assert: ${assertion.kind}  (${Date.now() - t0}ms)`);
      console.log(`     ${err instanceof Error ? err.message.split("\n")[0] : err}`);
      break;
    }
  }
} catch {
  /* already reported */
}

const elapsed = Date.now() - started;
console.log("");
if (failed) {
  console.log(`✘ FAILED  ${caseFile.name}  (${elapsed}ms)`);
  process.exitCode = 1;
} else {
  const sk = skipped ? `  [skipped ${skipped}]` : "";
  console.log(`✔ PASSED  ${caseFile.name}  (${elapsed}ms)${sk}`);
  process.exitCode = 0;
}

if (args["keep-open"]) {
  console.log("\n浏览器保持打开 —— 检查完按回车关闭（或 Ctrl+C 退出）…");
  if (process.stdin.isTTY) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question("");
    rl.close();
  } else {
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  }
}

await browser.close().catch(() => undefined);
