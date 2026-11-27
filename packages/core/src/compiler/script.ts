/**
 * Prompt-as-script compiler (方案 B).
 *
 * Instead of replaying whatever the model happened to click, the prompt itself
 * declares the actions:
 *
 *   动作：goto http://localhost:10020/clss-report
 *   动作：click role=menuitem[name="问卷填报"]
 *   动作：click css=.el-switch__core
 *   动作：fill css=.el-dialog:visible>>.el-table__body>>tr:nth-child(1)>>input.el-input__inner 1
 *   动作：click role=button[name="暂存"]
 *
 * Why: form inputs on this app carry no accessible name, so a recorded
 * `fill <ref>` compiles to Element Plus' auto-generated `#el-id-…` selector,
 * which is regenerated on every page load and therefore never matches again.
 * Declaring the selectors up front makes the case deterministic and reviewable.
 *
 * Selector tokens must contain **no spaces** (the CLI's argv is split on
 * whitespace). Use Playwright's `>>` chain for descendants:
 *   .el-dialog:visible>>.el-table__body>>tr:nth-child(1)>>input.el-input__inner
 */

import type { CompiledAction, CompiledAssertion, LocatorSpec } from "./types.js";

export interface ScriptParseResult {
  actions: CompiledAction[];
  assertions: CompiledAssertion[];
  notes: string[];
}

const VERB_RE = /^(goto|click|fill)\s+([\s\S]+)$/i;

function stripQuotes(value: string): string {
  return value.replace(/^["'“”‘’]/, "").replace(/["'“”‘’]$/, "").trim();
}

/** `role=button[name="查看"]` | `text=查看` | `css=.x>>y` | `.x>>y` */
export function parseSelectorToken(token: string): LocatorSpec | null {
  const t = stripQuotes(token.trim());
  if (!t) return null;

  const role = t.match(/^role=([a-zA-Z]+)(?:\[name=(.+)\])?$/);
  if (role) {
    const name = role[2] ? stripQuotes(role[2]) : "";
    return name
      ? { by: "role", role: role[1] as any, name }
      : ({ by: "role", role: role[1] } as LocatorSpec);
  }

  const text = t.match(/^text=(.+)$/);
  if (text) return { by: "text", text: stripQuotes(text[1]), exact: false };

  const ph = t.match(/^placeholder=(.+)$/);
  if (ph) return { by: "placeholder", placeholder: stripQuotes(ph[1]) };

  const label = t.match(/^label=(.+)$/);
  if (label) return { by: "label", label: stripQuotes(label[1]) };

  const css = t.replace(/^css=/, "");
  if (css.includes(">>") || /^[.#[:(]/.test(css)) return { by: "css", selector: css };
  return null;
}

function withFallbacks(spec: LocatorSpec): LocatorSpec[] | undefined {
  if (spec.by === "role" && spec.name) {
    return [{ by: "text", text: spec.name, exact: false }];
  }
  return undefined;
}

/**
 * Parse every `动作：…` line, in document order. Lines that don't start with a
 * known verb are ignored, so prose in the prompt is harmless.
 */
export function parseScript(steps: string[]): ScriptParseResult {
  const actions: CompiledAction[] = [];
  const assertions: CompiledAssertion[] = [];
  const notes: string[] = [];

  for (const raw of steps ?? []) {
    const line = raw.trim();

    // 断言：visible <selector>  |  断言：count <selector> = 3  |  断言：text <selector> = 值
    const a = line.match(/断言\s*[：:]\s*(visible|count|text)\s+([^\s]+)(?:\s*=\s*([\s\S]+))?$/i);
    if (a) {
      const spec = parseSelectorToken(a[2]);
      if (!spec) {
        notes.push(`script: 断言选择器无法识别：${a[2].slice(0, 50)}`);
        continue;
      }
      const kind = a[1].toLowerCase();
      if (kind === "visible") assertions.push({ kind: "toBeVisible", locator: spec } as any);
      else if (kind === "count")
        assertions.push({ kind: "toHaveCount", locator: spec, expected: Number(a[3] ?? 0) } as any);
      else assertions.push({ kind: "toContainText", locator: spec, expected: (a[3] ?? "").trim() } as any);
      continue;
    }

    const m = line.match(/动作\s*[：:]\s*([\s\S]+)$/);
    if (!m) continue;

    let body = m[1].trim();
    let optional = false;
    if (/^(try|可选)\s+/i.test(body)) {
      optional = true;
      body = body.replace(/^(try|可选)\s+/i, "");
    }

    const v = body.match(VERB_RE);
    if (!v) continue;
    const verb = v[1].toLowerCase();
    const rest = v[2].trim();

    if (verb === "goto") {
      const url = rest.match(/https?:\/\/\S+/);
      if (url) actions.push({ kind: "goto", url: url[0] });
      else notes.push(`script: goto 缺少 URL：${rest.slice(0, 40)}`);
      continue;
    }

    if (verb === "click") {
      const spec = parseSelectorToken(rest);
      if (!spec) {
        notes.push(`script: 无法识别的选择器（可能含空格）：${rest.slice(0, 60)}`);
        continue;
      }
      const action: CompiledAction = { kind: "click", locator: spec };
      const fb = withFallbacks(spec);
      if (fb) (action as any).fallbacks = fb;
      if (optional) (action as any).optional = true;
      actions.push(action);
      continue;
    }

    // fill <selector> <value…>  —— selector must be a single, space-free token
    const space = rest.search(/\s/);
    if (space < 0) {
      notes.push(`script: fill 缺少值：${rest.slice(0, 60)}`);
      continue;
    }
    const selectorToken = rest.slice(0, space);
    const value = rest.slice(space + 1).trim();
    const spec = parseSelectorToken(selectorToken);
    if (!spec) {
      notes.push(`script: fill 选择器无法识别（可能含空格）：${selectorToken.slice(0, 60)}`);
      continue;
    }
    const action: CompiledAction = { kind: "fill", locator: spec, value };
    const fb = withFallbacks(spec);
    if (fb) (action as any).fallbacks = fb;
    if (optional) (action as any).optional = true;
    actions.push(action);
  }

  if (actions.length > 0 || assertions.length > 0) {
    notes.unshift(`脚本模式：从提示词直接生成 ${actions.length} 个动作 + ${assertions.length} 条断言`);
  }
  return { actions, assertions, notes };
}
