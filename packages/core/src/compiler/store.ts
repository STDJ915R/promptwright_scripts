/**
 * Case persistence: `cases/<name>/case.json` + a human-readable `README.md`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { foldNotes } from "./notes.js";

import path from "path";
import type { CaseFile } from "./types.js";

export function casesRoot(repoRoot: string): string {
  return path.join(repoRoot, "cases");
}

export function caseDir(repoRoot: string, name: string): string {
  return path.join(casesRoot(repoRoot), name);
}

function locatorText(spec: any): string {
  switch (spec.by) {
    case "role":
      return `role=${spec.role}${spec.name ? ` name="${spec.name}"` : ""}`;
    case "text":
      return `text=${spec.regex ? `/${spec.text}/` : `"${spec.text}"`}`;
    case "label":
      return `label="${spec.label}"`;
    case "placeholder":
      return `placeholder="${spec.placeholder}"`;
    case "css":
      return `css=${spec.selector}`;
    default:
      return JSON.stringify(spec);
  }
}

function renderReadme(c: CaseFile): string {
  const lines: string[] = [];
  lines.push(`# Case: ${c.name}`);
  lines.push("");
  lines.push(`- 来源会话：\`${c.source.sessionId}\``);
  if (c.source.model) lines.push(`- 录制时模型：\`${c.source.model}\``);
  if (c.source.verdict) lines.push(`- 录制时结论：**${c.source.verdict}**`);
  if (c.source.reason) lines.push(`- 原因：${c.source.reason}`);
  lines.push(`- 编译方式：${c.compile.via === "llm" ? "模型一次性编译" : "规则回退"}`);
  lines.push(`- 编译时间：${c.compile.at}`);
  lines.push("");
  lines.push("## 原始自然语言步骤");
  lines.push("");
  c.steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  lines.push("");
  lines.push("## 编译后的动作（无 LLM 重放）");
  lines.push("");
  c.actions.forEach((a, i) => {
    if (a.kind === "goto") lines.push(`${i + 1}. \`goto ${a.url}\``);
    else if (a.kind === "raw") lines.push(`${i + 1}. ⚠ 未解析：\`${a.command}\``);
    else if (a.kind === "if")
      lines.push(
        `${i + 1}. \`if ${locatorText(a.condition.locator)}\` → then(${a.then.length}) / else(${a.else.length})`
      );
    else if ("value" in a && a.value !== undefined)
      lines.push(`${i + 1}. \`${a.kind} ${locatorText(a.locator)} value="${a.value}"\``);
    else lines.push(`${i + 1}. \`${a.kind} ${locatorText(a.locator)}\``);
  });
  lines.push("");
  lines.push("## 断言");
  lines.push("");
  c.assertions.forEach((a, i) => {
    if (a.kind === "toHaveText")
      lines.push(`${i + 1}. \`${locatorText(a.locator)}\` 文本 == \`${a.expected}\``);
    else if (a.kind === "toContainText")
      lines.push(`${i + 1}. \`${locatorText(a.locator)}\` 包含 \`${a.expected}\``);
    else if (a.kind === "toHaveCount")
      lines.push(`${i + 1}. \`${locatorText(a.locator)}\` 数量 == ${a.expected}`);
    else lines.push(`${i + 1}. \`${locatorText(a.locator)}\` 可见`);
  });
  if (c.source.agentReport) {
    lines.push("");
    lines.push("## 录制时 agent 的报告");
    lines.push("");
    lines.push("```text");
    lines.push(c.source.agentReport.trim());
    lines.push("```");
  }
  if (c.compile.notes.length) {
    // Old cases still carry one note per skipped command; fold at render time
    // so the useful notes come first and the noise is a single counted line.
    const { key, noiseSummary } = foldNotes(c.compile.notes);
    lines.push("");
    lines.push("## 编译备注");
    lines.push("");
    key.forEach((n) => lines.push(`- ${n}`));
    if (noiseSummary) lines.push(`- <sub>${noiseSummary}</sub>`);
    if (!key.length && !noiseSummary) lines.push("- （无）");
  }
  lines.push("");
  lines.push("## 运行");
  lines.push("");
  lines.push("```bash");
  lines.push(`pnpm case:run ${c.name}`);
  lines.push("```");
  lines.push("");
  lines.push(`Windows 双击启动：\`${c.name}_start.cmd\`（带 --headed --slow-mo 600 --step-delay 1500 --keep-open）`);
  lines.push("");
  return lines.join("\n");
}

/**
 * Windows launcher written next to every saved case:
 *   <caseName>_start.cmd  ->  runs this case headed + slow + keep-open.
 * Uses CRLF (cmd.exe) and chcp 65001 so Chinese output renders correctly.
 */
export function renderStartCmd(repoRoot: string, name: string): string {
  // cmd.exe wants backslashes; repoRoot may arrive with forward slashes.
  const winRoot = repoRoot.replace(/\//g, "\\");
  return [
    "@echo off",
    "chcp 65001 >nul",
    `cd /d ${winRoot}`,
    `pnpm case:run ${name} --headed --slow-mo 600 --step-delay 1500 --keep-open`,
    "pause",
  ].join("\r\n") + "\r\n";
}

export function writeStartCmd(repoRoot: string, name: string): string {
  const dir = caseDir(repoRoot, name);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}_start.cmd`);
  const hasBranches = existsSync(path.join(dir, "branches.json"));
  writeFileSync(
    file,
    hasBranches
      ? renderBranchStartCmd(repoRoot, name)
      : renderStartCmd(repoRoot, name),
    "utf-8"
  );
  return file;
}

/** Launcher used when the case has a branches.json (方案 B'). */
export function renderBranchStartCmd(repoRoot: string, name: string): string {
  const winRoot = repoRoot.replace(/\//g, "\\");
  return [
    "@echo off",
    "chcp 65001 >nul",
    `cd /d ${winRoot}`,
    `pnpm case:run-branch ${name} --headed --slow-mo 600 --step-delay 1500 --keep-open`,
    "pause",
  ].join("\r\n") + "\r\n";
}

export function writeCase(repoRoot: string, caseFile: CaseFile): string {
  const dir = caseDir(repoRoot, caseFile.name);
  mkdirSync(dir, { recursive: true });

  // 方案 A: branches are inlined into case.json, so no sibling plan file is written.
  // Remove a stale plan from an earlier (B') compile so the launcher can't pick it.
  const branchFile = path.join(dir, "branches.json");
  if (existsSync(branchFile)) rmSync(branchFile, { force: true });
  writeFileSync(path.join(dir, "case.json"), JSON.stringify(caseFile, null, 2) + "\n", "utf-8");
  writeFileSync(path.join(dir, "README.md"), renderReadme(caseFile), "utf-8");
  // Launcher so the case can be re-run by double-clicking in Explorer.
  writeStartCmd(repoRoot, caseFile.name);
  return dir;
}

export function readCase(repoRoot: string, name: string): CaseFile {
  const file = path.join(caseDir(repoRoot, name), "case.json");
  if (!existsSync(file)) throw new Error(`case not found: ${name} (${file})`);
  return JSON.parse(readFileSync(file, "utf-8")) as CaseFile;
}

export function listCases(repoRoot: string): string[] {
  const root = casesRoot(repoRoot);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(path.join(root, e.name, "case.json")))
    .map((e) => e.name)
    .sort();
}
