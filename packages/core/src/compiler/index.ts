/**
 * Case compiler — turn one recorded agent run into a deterministic, LLM-free case.
 *
 * Pipeline:
 *   1. extract    events.jsonl  -> actions + snapshots + verdict   (no model)
 *   2. assertions natural language + snapshot -> expect() list      (model, once)
 *   3. store      cases/<name>/{case.json, README.md}
 *   4. run        Playwright interpreter                            (no model)
 */

import path from "path";
import { compileAssertions, type ProviderConfig } from "./assertions.js";
import { extractFromEvents, splitSteps } from "./extract.js";
import { writeCase } from "./store.js";
import { parseBranchPlan, planTargets } from "./branches.js";
import { parseScript } from "./script.js";
import type { CaseFile, CompiledAction } from "./types.js";
import { foldedNoteList } from "./notes.js";

export * from "./types.js";
export { extractFromEvents, splitSteps, codeToAction, extractPlaywrightCode, unquoteJsLiteral } from "./extract.js";
export { compileAssertions } from "./assertions.js";
export type { ProviderConfig, CompileAssertionsInput, CompileAssertionsResult } from "./assertions.js";
export { runCase, locatorForSpec } from "./runner.js";
export type { PlaywrightModule, RunCaseOptions } from "./runner.js";
export { writeCase, readCase, listCases, caseDir, casesRoot, renderStartCmd, renderBranchStartCmd, writeStartCmd } from "./store.js";
export { parseBranchPlan, planTargets } from "./branches.js";
export { parseDecisionNodes } from "./decisions.js";
export { parseScript, parseSelectorToken } from "./script.js";
export type { BranchPlan } from "./branches.js";

export interface CompileCaseOptions {
  /** Absolute path to `<session>/events.jsonl`. */
  eventsPath: string;
  /** Case name (folder under `cases/`). */
  name?: string;
  /** Repo root that receives the `cases/` folder. */
  repoRoot: string;
  /** Provider for the one-time assertion compile. Omit to use the rules fallback. */
  provider?: ProviderConfig;
  /** Timeout for the assertion-compile model call. */
  timeoutMs?: number;
  /** Override the natural-language steps (defaults to the recorded user messages). */
  steps?: string[];
  /**
   * Assertion source. `auto` (default): prompt-declared `断言：` lines when present,
   * otherwise model/rules. `none`: no assertions at all — the case then passes as
   * long as every action executes (natural-language-only authoring).
   */
  assertions?: "auto" | "none";
  /**
   * `auto` (default): use the prompt-as-script mode when the prompt declares at
   * least 3 `动作：` lines, otherwise replay the recorded actions.
   * `script`: always compile from the prompt. `record`: always use the recording.
   */
  mode?: "auto" | "script" | "record";
}

export interface CompileCaseResult {
  caseFile: CaseFile;
  dir: string;
  warnings: string[];
}

export interface CompileCaseDraftResult {
  caseFile: CaseFile;
  warnings: string[];
}

/**
 * Aggregate verdict: PASSED only when every mention passed; a single FAILED wins.
 * Works on one message or on several concatenated turns.
 */
function deriveVerdict(message: string): { verdict?: string; reason?: string } {
  if (!message) return {};

  const mentions = [...message.matchAll(/TEST\s+(PASSED|FAILED)/gi)];
  if (mentions.length === 0) return {};

  const failed = mentions.filter((m) => /FAILED/i.test(m[1]));
  if (failed.length > 0) {
    // Reason: the last line that carries a FAILED verdict plus trailing detail.
    const failedLines = message
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /TEST\s+FAILED/i.test(l) && !/^RESULT\s*[:：]/i.test(l));
    const lastFailed = failedLines[failedLines.length - 1] || "";
    const reason = lastFailed
      .replace(/^.*?TEST\s+FAILED\s*[:：-]?\s*/i, "")
      .trim();
    return {
      verdict: "TEST FAILED",
      reason: reason ? reason.slice(0, 300) : "at least one step reported TEST FAILED",
    };
  }

  return { verdict: "TEST PASSED" };
}

/**
 * Recover "trial and error" steps from the natural-language prompt.
 *
 * A weak local model often inspects the page, decides a control does not exist and
 * never issues a command — so nothing is recorded. To keep the case useful when the
 * environment later gains those controls, we synthesise SOFT steps marked
 * `optional`, each with a role-first locator plus a text fallback:
 *
 *   "点击"导出为 PDF"按钮"  -> click role=button[name=导出为 PDF]  (fallback: text)
 *   "进入"问卷管理"页面"     -> click role=menuitem[name=问卷管理] (fallback: link/text)
 *   "选择"T-Q-4"这一项"      -> click text=T-Q-4                 (fallback: role=option)
 *   "在"报表周期"里填入111"  -> fill  role=textbox[name=报表周期]   (fallback: placeholder)
 */
function synthesizeOptionalActions(
  steps: string[],
  actions: CompiledAction[]
): { added: CompiledAction[]; addedSteps: number[]; notes: string[] } {
  const added: CompiledAction[] = [];
  const addedSteps: number[] = [];
  let stepIdx = 0;
  const notes: string[] = [];
  const seen = new Set<string>();
  const normName = (v: unknown) => String(v ?? "").replace(/\s+/g, "").toLowerCase();
  const existingNames = new Set<string>();
  for (const a of actions) {
    const loc: any = (a as any).locator;
    const n = normName(loc?.name ?? loc?.text ?? (a as any).url);
    if (n) existingNames.add(n);
  }
  const already = (text: string) => existingNames.has(normName(text));

  // Prompt lines may spell out a CSS selector fill:
  //   - 第1行 … ← fill .el-dialog:visible>>.el-table__body>>tr:nth-child(1)>>input.el-input__inner 1
  // These are compiled verbatim so the case doesn't depend on the model remembering to
  // run them (and ref-based fills compile to dead #el-id selectors).
  const cssFill = /(?:^|[^\w-])fill\s+(\.?[^\s"“”]*>>[^\s"“”]*|\.el-[^\s"“”]+)\s+([^\s"“”]{1,40})\s*$/;

  const quotedClick = /(点击|单击|进入|打开)\s*[^"“”]{0,12}["“]([^"”]{1,30})["”]/;
  // 动词写在引号后面：「找到文字为“问卷填报”的菜单项并点击」
  const quotedClickAfter = /["“]([^"”]{1,30})["”][^。\n]{0,24}?(点击|单击)/;
  const quotedPick = /(选择|选中)\s*[^"“”]{0,12}["“]([^"”]{1,30})["”]/;
  const fillStep = /在\s*["“]([^"”]{1,20})["”]\s*[^，。（）]{0,10}?(?:填入|输入)\s*["“]?([^"”（），。\s]{1,20})["”]?/;

  const push = (a: CompiledAction, note: string) => {
    if (added.length >= 30) return;
    added.push(a);
    addedSteps.push(stepIdx);
    notes.push(note);
  };

  // Map every prompt line to the step heading it belongs to (【第N步 …】).
  const stepNumbers: number[] = [];
  let currentStep = 0;
  for (const line of steps) {
    const heading = line.match(/第\s*(\d+)\s*步/);
    if (heading) currentStep = Number(heading[1]);
    stepNumbers.push(currentStep);
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    stepIdx = stepNumbers[i] ?? stepIdx;
    if (added.length >= 30) break;

    const cf = step.match(cssFill);
    if (cf) {
      const selector = cf[1].trim();
      const value = cf[2].trim();
      const key = `cssfill:${selector}:${value}`.toLowerCase();
      if (selector && value && !seen.has(key) && !already(selector)) {
        seen.add(key);
        push(
          {
            kind: "fill",
            locator: { by: "css", selector },
            value,
            optional: true,
          },
          `fill compiled from prompt selector: ${selector} = ${value}`
        );
        continue;
      }
    }

    const f = step.match(fillStep);
    if (f) {
      const field = f[1].trim();
      const value = f[2].trim();
      const key = `fill:${field}:${value}`.toLowerCase();
      if (field.length >= 2 && value && !seen.has(key) && !already(field)) {
        seen.add(key);
        push(
          {
            kind: "fill",
            locator: { by: "role", role: "textbox", name: field },
            fallbacks: [{ by: "placeholder", placeholder: field }],
            value,
            optional: true,
          },
          `optional step synthesised from prompt: fill "${field}" = ${value}`
        );
        continue;
      }
    }

    const pick = step.match(quotedPick);
    if (pick) {
      const text = pick[1].trim();
      const key = `pick:${text}`.toLowerCase();
      if (text.length >= 2 && !seen.has(key) && !already(text)) {
        seen.add(key);
        push(
          {
            kind: "click",
            locator: { by: "text", text, exact: false },
            fallbacks: [{ by: "role", role: "option", name: text }],
            optional: true,
          },
          `optional step synthesised from prompt: select "${text}"`
        );
        continue;
      }
    }

    const c = step.match(quotedClick);
    const c2 = c ? null : step.match(quotedClickAfter);
    if (!c && !c2) continue;
    const text = (c ? c[2] : c2![1]).trim();
    if (!text || text.length < 2) continue;
    if (/^https?:/i.test(text)) continue;
    const key = `click:${text}`.toLowerCase();
    if (seen.has(key) || already(text)) continue;
    seen.add(key);

    const isPage = c ? c[1] === "进入" : /(菜单|导航|进入)/.test(step);
    push(
      {
        kind: "click",
        locator: isPage
          ? { by: "role", role: "menuitem", name: text }
          : { by: "role", role: "button", name: text },
        fallbacks: isPage
          ? [{ by: "role", role: "link", name: text }, { by: "text", text, exact: false }]
          : [{ by: "text", text, exact: false }],
        optional: true,
      },
      `optional step synthesised from prompt: click "${text}"${isPage ? " (menu)" : ""}`
    );
  }

  return { added, addedSteps, notes };
}

export async function compileCaseDraft(
  options: CompileCaseOptions
): Promise<CompileCaseDraftResult> {
  const { eventsPath } = options;
  const sessionId = path.basename(path.dirname(eventsPath));
  const extracted = extractFromEvents(eventsPath);
  const warnings: string[] = [];

  const promptText = options.steps?.join("\n") ?? extracted.prompts.join("\n\n");
  const steps = options.steps ?? (promptText ? splitSteps(promptText) : []);
  if (steps.length === 0) warnings.push("no natural-language steps found in the session");
  if (extracted.actions.length === 0) warnings.push("no replayable browser actions found");
  if (extracted.actions.some((a) => a.kind === "raw")) {
    warnings.push("some actions could not be parsed and will fail at runtime");
  }

  const scriptForAssertions = parseScript(steps);
  const compiled = options.assertions === "none"
    ? { assertions: [] as any[], via: "script" as const, notes: ["断言：已禁用（--no-assertions），PASS 仅表示动作全部执行成功"] }
    : scriptForAssertions.assertions.length > 0
    ? { assertions: scriptForAssertions.assertions, via: "script" as const, notes: scriptForAssertions.notes.filter(n => n.includes("断言")) }
    : await compileAssertions({
    steps,
    actions: extracted.actions,
    snapshot: extracted.snapshots[extracted.snapshots.length - 1],
    provider: options.provider,
    timeoutMs: options.timeoutMs,
  });
  warnings.push(...compiled.notes.filter((n) => n.startsWith("llm: failed")));
  if (compiled.via === "rules") warnings.push("assertions came from the rule fallback — review them");

  // 方案 B': if the prompt declares an if/else on step results, the branch plan owns
  // those actions; case.json keeps only the common prefix.
  // Prompt-as-script (方案 B): when the prompt spells out `动作：` lines, those are
  // the source of truth. Recordings on this app produce dead `#el-id-…` selectors
  // for unnamed form inputs, so replaying them silently fills nothing.
  const script = parseScript(steps);
  const useScript =
    options.mode === "script" || (options.mode !== "record" && script.actions.length >= 3);

  const branchPlan = useScript ? null : parseBranchPlan(steps, extracted.agentTexts.join("\n"));
  let branchNote: string | null = null;

  // Steps the model never turned into an action become soft (optional) clicks, so the
  // case keeps working if the environment later provides those elements.
  // Always synthesise: with a branch plan the prompt may still describe steps the
  // recording never performed (e.g. 进入“问卷填报”), and skipping them left the
  // replay stuck on the wrong page. They are inserted right before the branches.
  const synth = useScript
    ? { added: [] as CompiledAction[], addedSteps: [] as number[], notes: [] as string[] }
    : synthesizeOptionalActions(steps, extracted.actions);
  let actions = useScript ? script.actions.slice() : extracted.actions.slice();
  if (useScript) warnings.push(...script.notes);
  if (synth.added.length > 0 && !branchPlan) {
    const isCssFill = (a: CompiledAction) =>
      a.kind === "fill" && "locator" in a && (a as any).locator?.by === "css";
    const cssFills = synth.added.filter(isCssFill);
    const others = synth.added.filter((a) => !isCssFill(a));

    // Form fills belong right before the step that persists them (暂存/提交);
    // everything else is a missing mid-flow step and goes after the last goto.
    const saveIdx = actions.findIndex((a) => {
      const loc: any = (a as any).locator;
      const n = String(loc?.name ?? loc?.text ?? "");
      return n === "暂存" || n === "提交";
    });
    if (cssFills.length > 0) {
      if (saveIdx >= 0) actions.splice(saveIdx, 0, ...cssFills);
      else actions.push(...cssFills);
    }
    // Synth steps were never performed by the recording, so they normally go last.
    // The exception is the click that OPENS the dialog (填报 / 查看 / 创建报表):
    // every recorded dialog action must come after it, otherwise the fills run
    // against a closed dialog.
    const opensDialog = (a: CompiledAction) => {
      const loc: any = (a as any).locator;
      const n = String(loc?.name ?? loc?.text ?? "");
      return a.kind === "click" && /^(填报|查看|创建报表|创建问卷)$/.test(n);
    };
    const dialogIdx = actions.findIndex((a) => {
      const loc: any = (a as any).locator;
      const sel = String(loc?.selector ?? "");
      return sel.includes(".el-dialog");
    });
    const openers = others.filter(opensDialog);
    const rest = others.filter((a) => !opensDialog(a));
    if (openers.length > 0) {
      if (dialogIdx >= 0) actions.splice(dialogIdx, 0, ...openers);
      else actions.push(...openers);
    }
    if (rest.length > 0) actions.push(...rest);
    warnings.push(
      `${synth.added.length} 个步骤在录制中没有对应动作，已补成 optional（找不到会跳过）`
    );
  }

  if (branchPlan) {
    // Names differ between the prompt and DECISION/recording ("导出XML报表" vs
    // "导出 XML 报表"), so compare them whitespace-insensitively.
    const norm = (v: string | null): string | null =>
      v ? v.replace(/\s+/g, "").toLowerCase() : null;

    const allTargets = new Set<string>();
    for (const t of planTargets(branchPlan)) {
      const n = norm(t);
      if (n) allTargets.add(n);
    }

    const targetOf = (a: CompiledAction): string | null => {
      const loc: any = (a as any).locator;
      return norm(loc?.name ?? loc?.text ?? (a as any).url ?? null);
    };

    // Dismiss-only buttons appear in almost every branch, so they must not be
    // used to prove "the run reached this branch".
    const GENERIC_NAMES = new Set(["取消", "关闭", "确定关闭", "closethisdialog"]);

    const nodeTargets = (node: any): Set<string> => {
      const out = new Set<string>();
      const walk = (block: any) => {
        for (const a of block.actions ?? []) {
          const t = targetOf(a);
          if (t && !GENERIC_NAMES.has(t)) out.add(t);
        }
        for (const n of block.nodes ?? []) walk(n);
      };
      walk(node.then);
      walk(node.else);
      const cond: any = node.condition?.locator;
      const c = norm(cond?.name ?? cond?.text ?? null);
      if (c && !GENERIC_NAMES.has(c)) out.add(c);
      return out;
    };

    const ifOf = (node: any) => ({
      kind: "if" as const,
      condition: node.condition,
      then: node.then.actions as CompiledAction[],
      else: node.else.actions as CompiledAction[],
    });

    // A branch the recording never reached (the agent stopped early or switched
    // module) is still kept — the user asked for it in the prompt — but its
    // actions become optional so the replay skips them instead of waiting out a
    // full timeout on a button that is not on the page.
    const optionalize = (node: any) => {
      const mark = (a: CompiledAction): CompiledAction => ({ ...a, optional: true });
      const block = (b: any) => ({
        kind: "if" as const,
        condition: b.condition,
        then: b.then.actions.map(mark),
        else: b.else.actions.map(mark),
      });
      return block(node);
    };

    const out: CompiledAction[] = [];
    const unanchored: any[] = [];
    let cursor = 0;
    let placed = 0;

    for (const node of branchPlan.nodes) {
      const nt = nodeTargets(node);
      let anchor = -1;
      for (let i = cursor; i < actions.length; i++) {
        const t = targetOf(actions[i]);
        if (t && nt.has(t)) {
          anchor = i;
          break;
        }
      }
      if (anchor < 0) {
        unanchored.push(node);
        continue;
      }
      for (let i = cursor; i < anchor; i++) {
        const t = targetOf(actions[i]);
        out.push(t && allTargets.has(t) ? { ...actions[i], optional: true } : actions[i]);
      }
      out.push(ifOf(node));
      placed++;

      // The recorded run walked ONE of the two blocks. Those actions are now owned
      // by the `if`, so they must NOT also stay in the linear stream — otherwise a
      // replay clicks them unconditionally and never takes the other branch
      // (e.g. always "导出XML报表" even after every 重新打开 is gone).
      const taken = (block: CompiledAction[]): number => {
        let k = 0;
        for (let j = anchor; j < actions.length && k < block.length; j++) {
          const a = targetOf(actions[j]);
          const b = targetOf(block[k]);
          if (a && b && a === b) k++;
          else break;
        }
        return k;
      };
      const consumed = Math.max(taken(node.then.actions), taken(node.else.actions));
      cursor = anchor + Math.max(1, consumed);
    }

    for (let i = cursor; i < actions.length; i++) {
      const t = targetOf(actions[i]);
      out.push(t && allTargets.has(t) ? { ...actions[i], optional: true } : actions[i]);
    }
    // Missing intermediate steps from the prompt (menu navigation etc.) go before
    // the branches that need them.
    // Keep dismiss actions even when a branch also uses them: after "查看" opens a
    // dialog, the prompt's own “关闭→确定关闭” steps are what let the run continue.
    const DISMISS = new Set(["取消", "关闭", "确定关闭", "closethisdialog"]);
    const extras: { action: CompiledAction; step: number }[] = [];
    synth.added.forEach((a, i) => {
      const t = targetOf(a);
      if (t && allTargets.has(t) && !DISMISS.has(t)) return;
      extras.push({ action: a, step: synth.addedSteps[i] ?? Number.MAX_SAFE_INTEGER });
    });

    // One pending list so nodes and synthesised steps interleave purely by their
    // position in the prompt: Close(5) → 确定关闭(5) → 导出为PDF(7) → 问卷填报(8)
    // → IF 填报(9) → 报表审批(10).
    const pending: { step: number; action?: CompiledAction; node?: any }[] = [];
    for (const e of extras) pending.push({ step: e.step, action: e.action });
    for (const node of unanchored) {
      pending.push({ step: (node as any).stepNo ?? Number.MAX_SAFE_INTEGER, node });
    }
    pending.sort((x, y) => x.step - y.step);

    for (const item of pending) {
      let at = out.length;
      for (let i = 0; i < out.length; i++) {
        const n: any = out[i];
        if (n.kind === "if" && typeof n.stepNo === "number" && n.stepNo > item.step) {
          at = i;
          break;
        }
      }
      out.splice(at, 0, item.node ? optionalize(item.node) : item.action!);
    }
    if (extras.length > 0) {
      warnings.push(
        `${extras.length} 个步骤在录制中没有对应动作，已补成 optional（找不到会跳过）`
      );
    }

    for (const a of out) if (a.kind === "if") delete (a as any).stepNo;
    actions = out;
    branchNote =
      `检测到分支：已内联 ${placed + unanchored.length} 个 if 块进 case.json` +
      (unanchored.length > 0
        ? `（其中 ${unanchored.length} 个录制时没走到，动作已标记 optional，找不到会跳过）`
        : "");
    warnings.push(branchNote);
  }

  if (useScript) {
    // Script order is authoritative: no dead-id cleanup, no re-ordering.
    warnings.push("脚本模式：动作完全按提示词顺序生成，未使用录制动作");
  } else {
  // ---- final hygiene pass -------------------------------------------------
  // 1) Element Plus auto ids (#el-id-1234-567) are regenerated on every page load,
  //    so any action bound to one can never replay. Drop it instead of failing the run.
  const deadId = (a: CompiledAction): boolean => {
    if (!("locator" in a)) return false;
    const loc: any = (a as any).locator;
    if (loc?.by !== "css") return false;
    return /#el-id-\d+-\d+/.test(String(loc.selector ?? ""));
  };
  // Models sometimes "click" a whole row, a cell, or the dialog title. Those clicks
  // resolve (so the recording keeps them) but are not actionable on replay.
  const notActionable = (a: CompiledAction): boolean => {
    if (a.kind !== "click" || !("locator" in a)) return false;
    const role = String(((a as any).locator ?? {}).role ?? "");
    return ["row", "cell", "dialog", "table", "rowgroup"].includes(role);
  };
  const beforeDrop = actions.length;
  actions = actions.filter((a) => !notActionable(a));
  if (beforeDrop !== actions.length) {
    warnings.push(`${beforeDrop - actions.length} 个“整行/单元格/弹窗标题”的点击不可回放，已丢弃`);
  }

  // Element Plus auto ids can often be salvaged instead of dropped:
  //   fill  #el-id-6333-410                       -> .el-dialog:visible>>input.el-input__inner>>nth=<k>
  //   click #el-id-6333-422 label:has-text("是")  -> label:has-text("是")
  // The k-th text input inside the dialog is stable across page loads as long as the
  // form layout does not change, which beats "not filling at all".
  let nthFill = 0;
  let salvaged = 0;
  {
    const next: CompiledAction[] = [];
    for (const a of actions) {
      const loc: any = "locator" in a ? (a as any).locator : null;
      const sel = loc?.by === "css" ? String(loc.selector ?? "") : "";
      const hasDead = /#el-id-\d+-\d+/.test(sel);

      if (hasDead && a.kind === "fill") {
        next.push({
          ...(a as any),
          locator: { by: "css", selector: `.el-dialog:visible>>input.el-input__inner>>nth=${nthFill}` },
          optional: true,
        } as CompiledAction);
        nthFill += 1;
        salvaged += 1;
        continue;
      }
      if (hasDead && a.kind === "click") {
        const tail = sel.replace(/^#el-id-\d+-\d+\s*>?>?\s*/, "").trim();
        if (tail && tail !== sel) {
          next.push({ ...(a as any), locator: { by: "css", selector: tail }, optional: true } as CompiledAction);
          salvaged += 1;
          continue;
        }
      }
      next.push(a);
    }
    actions = next;
  }

  const totalBefore = actions.length;
  actions = actions.filter((a) => !deadId(a));
  if (salvaged > 0) {
    warnings.push(`${salvaged} 个 #el-id 动作已改写成稳定选择器（弹窗内第 k 个输入框 / 去掉 id 前缀）`);
  }
  if (totalBefore !== actions.length) {
    warnings.push(
      `${totalBefore - actions.length} 个动作绑定的是 Element Plus 自动 id 且无法改写，已丢弃`
    );
  }

  // 2) Normalise the tail of the list:
  //      … dialog opened … → form fills → 暂存/提交
  const isCssFill = (a: CompiledAction) =>
    a.kind === "fill" && "locator" in a && (a as any).locator?.by === "css";
  const nameOf = (a: CompiledAction): string => {
    const loc: any = (a as any).locator;
    return String(loc?.name ?? loc?.text ?? "");
  };

  const cssFills = actions.filter(isCssFill);
  const rest = actions.filter((a) => !isCssFill(a));
  const savePos = rest.findIndex((a) => a.kind === "click" && /^(暂存|提交)$/.test(nameOf(a)));

  if (cssFills.length > 0) {
    if (savePos >= 0) {
      const [saveAction] = rest.splice(savePos, 1);
      actions = [...rest, ...cssFills, saveAction];
    } else {
      actions = [...rest, ...cssFills];
    }
    warnings.push(`表单 fill ${cssFills.length} 个已排到「暂存/提交」之前`);
  } else if (savePos >= 0 && savePos !== rest.length - 1) {
    const [saveAction] = rest.splice(savePos, 1);
    actions = [...rest, saveAction];
    warnings.push("「暂存/提交」已调整到动作列表最后");
  } else {
    actions = rest;
  }
  }

  // 表格行/单元格断言只在弹窗打开时成立；用例末步若是「暂存/提交」，弹窗会关闭，
  // 这类断言必然超时。规则兜底生成的正是这种断言，直接丢掉并说明。
  let assertions = compiled.assertions as any[];
  const endsWithSave = actions.some((a) => {
    const loc: any = (a as any).locator;
    const n = String(loc?.name ?? loc?.text ?? "");
    return a.kind === "click" && (n === "暂存" || n === "提交");
  });
  if (endsWithSave) {
    const beforeA = assertions.length;
    assertions = assertions.filter((x: any) => {
      const role = String(x?.locator?.role ?? "");
      return !["cell", "row"].includes(role);
    });
    if (beforeA !== assertions.length) {
      warnings.push(`${beforeA - assertions.length} 条断言依赖表格行/单元格，暂存后必失效，已丢弃`);
    }
  }

  const combinedReport = extracted.agentTexts.filter((t) => /TEST\s+(PASSED|FAILED)/i.test(t));
  const reportText = (combinedReport.length ? combinedReport.join("\n\n") : extracted.finalMessage) || "";

  const { verdict, reason } = deriveVerdict(reportText);
  const name =
    options.name ??
    `case-${sessionId.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}`;

  const caseFile: CaseFile = {
    schema: "promptwright.case/1",
    name,
    createdAt: new Date().toISOString(),
    source: {
      sessionId,
      cwd: extracted.cwd,
      model: extracted.model,
      verdict,
      reason,
      agentReport: (() => {
        // Keep everything: per-step PASSED/FAILED lines AND DECISION| records.
        const joined = extracted.agentTexts.join("\n\n") || extracted.finalMessage || "";
        return joined ? joined.slice(0, 8000) : undefined;
      })(),
    },
    steps,
    actions,
    assertions,
    compile: {
      via: compiled.via,
      at: new Date().toISOString(),
      // Fold non-browser noise (echo/powershell/find/attach) into one counted
      // line so the notes stay readable; meaningful notes are kept verbatim.
      notes: foldedNoteList([
        ...extracted.notes,
        ...synth.notes,
        ...(branchNote ? [branchNote] : []),
        ...compiled.notes,
      ]),
    },
  };

  return { caseFile, warnings };
}

/** Compile and persist. */
export async function compileCase(options: CompileCaseOptions): Promise<CompileCaseResult> {
  const draft = await compileCaseDraft(options);
  const dir = writeCase(options.repoRoot, draft.caseFile);
  return { ...draft, dir };
}
