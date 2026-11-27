/**
 * Extract deterministic actions from a recorded Copilot session.
 *
 * Input: `.copilot/session-state/<sessionId>/events.jsonl`
 * The agent drives the browser through `playwright-cli` via `run_command`, and the
 * CLI echoes back the exact Playwright code it executed ("### Ran Playwright code").
 * That echo is what makes LLM-free replay possible: it is already locator-based
 * (getByRole/getByText), not snapshot-ref based (e2/e15), so it stays stable.
 */

import { readFileSync } from "fs";
import type { CompiledAction, LocatorSpec } from "./types.js";

interface RawEvent {
  type?: string;
  data?: Record<string, any>;
}

export interface ExtractedRun {
  actions: CompiledAction[];
  /** Page snapshots in order (raw YAML text), used to compile assertions. */
  snapshots: string[];
  /** Natural-language prompts the user sent in this session. */
  prompts: string[];
  /** Final assistant message (contains TEST PASSED / TEST FAILED). */
  finalMessage: string;
  /** Every non-empty assistant utterance, in order (per-step reports may span turns). */
  agentTexts: string[];
  model?: string;
  cwd?: string;
  notes: string[];
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function unwrapCommandResult(result: any): { stdout: string; ok: boolean } {
  if (result && typeof result === "object" && "content" in result) {
    const raw = (result as any).content;
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return { stdout: String(parsed.stdout ?? ""), ok: parsed.ok !== false };
        }
      } catch {
        return { stdout: raw, ok: true };
      }
      return { stdout: raw, ok: true };
    }
  }
  if (typeof result === "string") return { stdout: result, ok: true };
  return { stdout: "", ok: true };
}

/** `'x'` / `"x"` -> `x`, honouring basic escapes. */
export function unquoteJsLiteral(lit: string): string {
  const t = lit.trim();
  if (t.length >= 2) {
    const q = t[0];
    if ((q === "'" || q === '"') && t[t.length - 1] === q) {
      const body = t.slice(1, -1);
      return body.replace(/\\(['"\\])/g, "$1").replace(/\\n/g, "\n");
    }
  }
  return t;
}

function parseLocator(expr: string): LocatorSpec | null {
  // page.getByRole('textbox', { name: '报表代码' })
  let m = expr.match(/getByRole\(\s*['"]([^'"]+)['"]\s*(?:,\s*\{([^}]*)\})?\s*\)/);
  if (m) {
    const role = m[1];
    const attrs = m[2] || "";
    const name = attrs.match(/name:\s*(['"])(.*?)\1/);
    const nth = expr.match(/\.nth\((\d+)\)/);
    const base = name ? { by: "role" as const, role, name: name[2] } : { by: "role" as const, role };
    return nth ? { ...base, nth: Number(nth[1]) } : base;
  }
  m = expr.match(/getByText\(\s*(['"])(.*?)\1\s*(?:,\s*\{([^}]*)\})?\s*\)/);
  if (m) {
    const exact = /\bexact:\s*true\b/.test(m[3] || "");
    return { by: "text", text: m[2], exact };
  }
  m = expr.match(/getByLabel\(\s*(['"])(.*?)\1\s*\)/);
  if (m) return { by: "label", label: m[2] };
  m = expr.match(/getByPlaceholder\(\s*(['"])(.*?)\1\s*\)/);
  if (m) return { by: "placeholder", placeholder: m[2] };
  const cssM = expr.match(/locator\(\s*(['"])(.*?)\1\s*\)([\s\S]*)/);
  if (cssM) {
    let selector = cssM[2];
    const rest = cssM[3] || "";
    // playwright-cli often emits locator('div').filter({ hasText: /^请选择报表$/ }).nth(4)
    const hasText = rest.match(/filter\(\s*\{\s*hasText:\s*(?:\/\^?(.*?)\$?\/|(['"])(.*?)\2)/);
    if (hasText) {
      const t = (hasText[1] ?? hasText[3] ?? "").trim();
      if (t) selector += `:has-text("${t.replace(/"/g, '\\"')}")`;
    }
    const nth = rest.match(/\.nth\((\d+)\)/);
    return nth
      ? { by: "css", selector, nth: Number(nth[1]) }
      : { by: "css", selector };
  }
  return null;
}

/**
 * Selectors that are guaranteed to match many nodes (a bare tag with no class,
 * id, attribute or descendant). Playwright strict mode will throw on these.
 */
function isTooBroadSelector(selector: string): boolean {
  const s = selector.trim();
  if (!s) return true;
  // exactly one bare element name, e.g. "div" / "span" / "body"
  return /^[a-zA-Z][a-zA-Z0-9]*$/.test(s) && !/^(svg|iframe)$/i.test(s);
}

function describeLocatorForNotes(spec: LocatorSpec): string {
  if (spec.by === "css") return `css=${spec.selector}`;
  if (spec.by === "role") return `role=${spec.role}${spec.name ? ` name="${spec.name}"` : ""}`;
  if (spec.by === "text") return `text=${spec.text}`;
  if (spec.by === "label") return `label=${spec.label}`;
  return `placeholder=${spec.placeholder}`;
}

/** Turn one echoed `page.xxx(...)` statement into a CompiledAction. */
export function codeToAction(code: string): CompiledAction | null {
  const goto = code.match(/page\.goto\(\s*(['"])(.*?)\1/);
  if (goto) return { kind: "goto", url: goto[2] };

  // Find the TERMINAL action call. Everything before it is the locator chain
  // (which may include .filter({hasText}) and .nth(n) — do not truncate it).
  const terminalRe = /\.(fill|click|dblclick|press|selectOption|check|uncheck)\(/g;
  let match: RegExpExecArray | null;
  let last: { index: number; method: string } | null = null;
  while ((match = terminalRe.exec(code))) {
    last = { index: match.index, method: match[1] };
  }
  if (!last) return null;

  const locatorExpr = code.slice(0, last.index);
  const argsStart = last.index + last.method.length + 2; // ".method(" -> char after "("
  const args = code.slice(argsStart, code.lastIndexOf(")"));

  const locator = parseLocator(locatorExpr);
  if (!locator) return null;

  const method = last.method;
  if (method === "click" || method === "dblclick") return { kind: "click", locator };
  if (method === "check" || method === "uncheck") return { kind: "check", locator };
  if (method === "fill" || method === "selectOption") {
    return { kind: method, locator, value: unquoteJsLiteral(args) };
  }
  if (method === "press") return { kind: "press", locator, key: unquoteJsLiteral(args) };
  return null;
}

/** Pull the `### Ran Playwright code` block, if the CLI echoed one. */
export function extractPlaywrightCode(stdout: string): string | null {
  const m = stdout.match(/###\s*Ran Playwright code\s*```(?:js|ts|javascript)?\s*\n([\s\S]*?)```/);
  return m ? m[1].trim() : null;
}

/* ------------------------------------------------------------------ */
/* main extractor                                                      */
/* ------------------------------------------------------------------ */

const SKIP_TOOLS = new Set(["echo", "powershell", "bash"]);

/**
 * Models often wrap the CLI call in a shell:
 *   powershell -Command "playwright-cli -s=x fill \".el-dialog input\" 1"
 *   cmd /c "playwright-cli -s=x click e12"
 * The wrapper's stdout still carries the "### Ran Playwright code" block, but the
 * command string itself doesn't start with `playwright-cli`, so the compiler used to
 * skip it — which is how an entire 14-field form got dropped from case.json.
 * Unwrap the inner command so the action still compiles.
 */
function unwrapShell(command: string): string {
  const ps = command.match(/^(?:powershell(?:\.exe)?|pwsh)(?:\s+-\w+)*\s+-Command\s+([\s\S]+)$/i);
  if (ps) {
    let inner = ps[1].trim();
    if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
      inner = inner.slice(1, -1);
    }
    if (/playwright-cli/i.test(inner)) return inner.trim();
  }
  const cmd = command.match(/^cmd(?:\.exe)?\s+\/c\s+([\s\S]+)$/i);
  if (cmd) {
    let inner = cmd[1].trim().replace(/^"|"$/g, "");
    if (/playwright-cli/i.test(inner)) return inner.trim();
  }
  return command;
}


/**
 * Rebuild the intended action straight from the command string.
 *
 * A failed command prints no "### Ran Playwright code" block, so the old compiler
 * dropped it — which meant a step for a not-yet-implemented button disappeared from
 * the case entirely. Keeping it as `optional` preserves the step: it is skipped today
 * and starts working on its own once the feature exists.
 */
function actionFromCommand(command: string): CompiledAction | null {
  const m = command.match(/playwright-cli(?:\s+-s=\S+)?\s+(click|fill)\s+([\s\S]+)$/);
  if (!m) return null;
  const verb = m[1].toLowerCase();
  const rest = m[2].trim();
  if (!rest) return null;

  if (verb === "click") {
    const target = rest.replace(/^["'“”]/, "").replace(/["'“”]$/, "").trim();
    if (!target || /^e\d+$/i.test(target)) return null;
    const role = target.match(/^role=([a-zA-Z]+)(?:\[name=["']?(.+?)["']?\])?$/);
    if (role) {
      return {
        kind: "click",
        locator: role[2]
          ? { by: "role", role: role[1] as any, name: role[2] }
          : ({ by: "role", role: role[1] } as LocatorSpec),
        optional: true,
      } as CompiledAction;
    }
    if (target.includes(">>") || /^[.#[:]/.test(target)) {
      return { kind: "click", locator: { by: "css", selector: target }, optional: true } as CompiledAction;
    }
    return { kind: "click", locator: { by: "text", text: target, exact: false }, optional: true } as CompiledAction;
  }

  const space = rest.search(/\s/);
  if (space < 0) return null;
  const sel = rest.slice(0, space);
  const value = rest.slice(space + 1).trim();
  if (!sel || !value) return null;
  if (sel.includes(">>") || /^[.#[:]/.test(sel)) {
    return { kind: "fill", locator: { by: "css", selector: sel }, value, optional: true } as CompiledAction;
  }
  return null;
}

export function extractFromEvents(eventsPath: string): ExtractedRun {
  const lines = readFileSync(eventsPath, "utf-8").split(/\r?\n/);
  const starts = new Map<string, RawEvent["data"]>();
  const results = new Map<string, { stdout: string; ok: boolean }>();
  const ordered: string[] = [];
  const snapshots: string[] = [];
  const prompts: string[] = [];
  const notes: string[] = [];
  let finalMessage = "";
  const agentTexts: string[] = [];
  let model: string | undefined;
  let cwd: string | undefined;

  for (const line of lines) {
    if (!line.trim()) continue;
    let e: RawEvent;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const d = e.data || {};

    if (e.type === "session.start") {
      model = d.selectedModel;
      cwd = d.context?.cwd;
    } else if (e.type === "user.message") {
      if (typeof d.content === "string" && d.content.trim()) prompts.push(d.content.trim());
    } else if (e.type === "assistant.message") {
      if (typeof d.content === "string" && d.content.trim()) {
        finalMessage = d.content.trim();
        agentTexts.push(finalMessage);
      }
    } else if (e.type === "tool.execution_start") {
      const id = String(d.toolCallId || "");
      if (id) {
        starts.set(id, d);
        ordered.push(id);
      }
    } else if (e.type === "tool.execution_complete") {
      const id = String(d.toolCallId || "");
      results.set(id, unwrapCommandResult(d.result));
    }
  }

  const actions: CompiledAction[] = [];
  for (const id of ordered) {
    const start = starts.get(id);
    if (!start) continue;
    const tool = String(start.toolName || "");
    const args = start.arguments || {};
    const rawCommand = typeof args.command === "string" ? args.command : "";
    const command = unwrapShell(rawCommand);

    // `powershell` / `bash` are shell tools, but models frequently use them to run
    // the CLI: powershell -Command "playwright-cli ... fill ...". Those still produce
    // replayable browser code, so they must not be skipped wholesale.
    const wrappedBrowser = command !== rawCommand && /playwright-cli/i.test(command);
    if (SKIP_TOOLS.has(tool) && !wrappedBrowser) {
      notes.push(`skipped non-browser tool: ${tool}`);
      continue;
    }
    if (!SKIP_TOOLS.has(tool) && tool !== "run_command") continue;

    const res = results.get(id);
    if (!res) {
      notes.push(`skipped (no result recorded): ${command.slice(0, 80)}`);
      continue;
    }
    if (res.ok === false) {
      const rescue = actionFromCommand(command);
      if (rescue) {
        actions.push(rescue);
        notes.push(`FAILED step kept as optional: ${command.slice(0, 80)}`);
      } else {
        notes.push(`skipped FAILED command (inner ok=false): ${command.slice(0, 80)}`);
      }
      continue;
    }
    const stdout = res.stdout;

    // Snapshot command: not an action, but the DOM evidence for assertions.
    if (/\bsnapshot\b/.test(command)) {
      const m = stdout.match(/###\s*Snapshot\s*```yaml\s*\n([\s\S]*?)```/);
      if (m) snapshots.push(m[1].trim());
      continue;
    }
    if (/\battach\b/.test(command)) {
      notes.push("skipped attach (session setup)");
      continue;
    }

    const code = extractPlaywrightCode(stdout);
    if (code) {
      const action = codeToAction(code);
      if (action) {
        // playwright-cli echoes the literal the model passed. Models sometimes
        // wrap the value in quotes, which changes what the page receives
        // (e.g. fill('"T-B-999"')). Strip the stray wrapper and say so.
        if ((action.kind === "fill" || action.kind === "selectOption") && /^".*"$/.test(action.value)) {
          notes.push(`cleaned stray quotes from ${action.kind} value: ${action.value}`);
          action.value = action.value.slice(1, -1);
        }
        if ("locator" in action && action.locator.by === "css" && isTooBroadSelector(action.locator.selector)) {
          notes.push(
            `skipped OVER-BROAD locator (${describeLocatorForNotes(action.locator)}) from: ${code.slice(0, 70)}`
          );
          continue;
        }
        if ("locator" in action && action.locator.by === "role" && !action.locator.name) {
          notes.push(`warning: role without accessible name (may be ambiguous): ${action.locator.role}`);
        }
        actions.push(action);
        continue;
      }
    }

    // No echoed code => the command never actually performed a Playwright action
    // (bad ref, invalid flag, help output). Recording it would guarantee a failed
    // replay, so drop it instead of storing a fatal `raw` step.
    notes.push(`skipped command without replayable Playwright code: ${command.slice(0, 80)}`);
  }

  return { actions, snapshots, prompts, finalMessage, agentTexts, model, cwd, notes };
}

/** Split a multi-line natural-language prompt into individual steps. */
export function splitSteps(prompt: string): string[] {
  return prompt
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}
