/**
 * Branch plan (方案 B').
 *
 * The recorder only walks ONE path, so a linear `case.json` cannot express
 * "if step2 passed do A else do B". Instead we write a sibling `branches.json`
 * that holds ordered branch nodes:
 *
 *   { schema: "promptwright.branches/2",
 *     nodes: [ { condition, then: {actions, nodes}, else: {actions, nodes} } ] }
 *
 * Source of truth, in priority order:
 *   1. `DECISION|...` lines the agent emitted while running (best: the model states
 *      BOTH branches, so the untaken path is preserved).
 *   2. The prompt convention ("如果第N步是 TEST PASSED / FAILED").
 *
 * `case.json` keeps its normal shape; `run-branch.mjs` probes the condition and runs
 * the matching block.
 */

import type { CompiledAction, LocatorSpec } from "./types.js";
import {
  isDestructiveName,
  isRefName,
  parseDecisionNodes,
  pruneDanglingDismiss,
  type BranchBlock,
  type BranchNode,
} from "./decisions.js";

export type { BranchBlock, BranchNode } from "./decisions.js";

export interface BranchPlan {
  schema: "promptwright.branches/2";
  nodes: BranchNode[];
  note: string;
}

function quoted(text: string): string | null {
  const m = text.match(/["“]([^"”]{1,30})["”]/);
  return m ? m[1].trim() : null;
}

/**
 * The click target is the quoted name right before "按钮":
 *   `点击该行（状态列显示“已关闭”）的“查看”按钮` -> 查看
 * Falls back to the first quoted string.
 */
function quotedButtonName(text: string): string | null {
  const m = text.match(/["“]([^"”]{1,30})["”]\s*按钮?/);
  return m ? m[1].trim() : null;
}

/** Parse a prompt action line ("动作：…") into a CompiledAction. */
function parseActionLine(line: string): CompiledAction | null {
  const m = line.match(/动作\s*[：:]\s*(.*)$/);
  const body = (m ? m[1] : line).trim();
  if (!body) return null;

  const url = body.match(/https?:\/\/[^\s，。]+/);
  if (url && /(打开|访问|导航|goto)/.test(body)) {
    return { kind: "goto", url: url[0] };
  }

  const name = quotedButtonName(body) ?? quoted(body);
  if (!name) return null;
  if (!/(点击|单击|进入|选择|选中)/.test(body)) return null;
  // Never synthesise a ref click or a state-changing click in a branch block.
  if (isRefName(name) || isDestructiveName(name)) return null;

  const isPage = /(菜单|导航|进入)/.test(body);
  const stripped = name.replace(/\s+/g, "");
  const fallbacks: LocatorSpec[] = isPage
    ? [
        { by: "role", role: "link", name },
        { by: "text", text: name, exact: false },
      ]
    : [{ by: "text", text: name, exact: false }];
  if (stripped !== name) fallbacks.push({ by: "text", text: stripped, exact: false });
  return {
    kind: "click",
    locator: isPage
      ? { by: "role", role: "menuitem", name }
      : { by: "role", role: "button", name },
    fallbacks,
  };
}

/** Extract the locator used by step N's own "动作：" line. */
function stepLocator(steps: string[], n: number): LocatorSpec | null {
  const header = new RegExp(`【\\s*第\\s*${n}\\s*步`);
  let inStep = false;
  for (const raw of steps) {
    const line = raw.trim();
    if (header.test(line)) {
      inStep = true;
      continue;
    }
    if (!inStep) continue;
    if (/^【/.test(line) && !header.test(line)) break;
    if (/动作\s*[：:]/.test(line)) {
      const action = parseActionLine(line);
      if (action && "locator" in action) return action.locator;
      return null;
    }
  }
  return null;
}

/**
 * Fallback: derive branch nodes from the prompt's if/else convention.
 *
 * A prompt may contain SEVERAL independent branch steps, e.g.
 *
 *   【第4步 …】如果第3步是 TEST PASSED：…如果第3步是 TEST FAILED：…
 *   【第9步 …】如果第8步是 TEST PASSED：…如果第8步是 TEST FAILED：…
 *
 * Conditions are grouped by the step number they reference, and every group
 * becomes its own `if` node. (The earlier version merged all "如果第N步" pairs
 * into a single node, which silently dropped the second branch.)
 */
/**
 * Explicit condition for a branch step:
 *
 *   判断依据：页面上是否出现“查看”按钮
 *
 * Preferred over guessing from the previous step's 动作 line: the step before a
 * branch is often an input/query step, whose "action locator" is an input box and
 * makes a useless probe.
 */
function probeFromHint(steps: string[], headerIdx: number): LocatorSpec | null {
  for (let j = headerIdx; j < steps.length; j++) {
    const line = steps[j].trim();
    if (j > headerIdx && /^【/.test(line)) break;
    const m = line.match(/判断依据\s*[：:]\s*(.*)$/);
    if (!m) continue;
    const name = quoted(m[1]);
    if (!name) continue;
    const isMenu = /(菜单|导航)/.test(m[1]);
    return isMenu
      ? { by: "role", role: "menuitem", name }
      : { by: "role", role: "button", name };
  }
  return null;
}

/** Walk back from a line to its enclosing 【第N步 …】 header. */
function headerIndexOf(steps: string[], idx: number): number {
  for (let j = idx; j >= 0; j--) if (/^【/.test(steps[j].trim())) return j;
  return 0;
}

function parseFromPrompt(steps: string[]): BranchNode[] {
  const condRe = /如果\s*第\s*(\d+)\s*步是\s*TEST\s+(PASSED|FAILED)/i;
  const hits = steps
    .map((line, idx) => ({ line: line.trim(), idx, m: line.match(condRe) }))
    .filter((h) => h.m);
  if (hits.length < 2) return [];

  // Group consecutive PASSED/FAILED pairs by the step number they test.
  const groups: { stepNo: number; hits: typeof hits }[] = [];
  for (const h of hits) {
    const stepNo = Number(h.m![1]);
    const last = groups[groups.length - 1];
    if (last && last.stepNo === stepNo) last.hits.push(h);
    else groups.push({ stepNo, hits: [h] });
  }

  const nodes: BranchNode[] = [];

  for (const group of groups) {
    const headerIdx = headerIndexOf(steps, group.hits[0].idx);
    const probe = probeFromHint(steps, headerIdx) ?? stepLocator(steps, group.stepNo);
    if (!probe) continue;

    const then: CompiledAction[] = [];
    const els: CompiledAction[] = [];

    for (const h of group.hits) {
      const keyword = h.m![2].toUpperCase();
      // Scan the block right after this condition line; a new 【第N步】 header
      // or a 注意 line ends it, so later steps are never swallowed.
      for (let j = h.idx + 1; j < steps.length; j++) {
        const line = steps[j].trim();
        if (!line) continue;
        if (/^【/.test(line) || /^注意/.test(line)) break;
        if (condRe.test(line)) break; // next if/else pair of the same step
        const action = parseActionLine(line);
        if (!action) continue;
        (keyword === "PASSED" ? then : els).push(action);
      }
    }

    if (then.length === 0 && els.length === 0) continue;

    if (then.length > 0) {
      const name = (probe as any).name as string | undefined;
      const enters = then.some((a) => "locator" in a && (a as any).locator?.name === name);
      if (!enters && name && (probe as any).role === "menuitem") {
        then.unshift({
          kind: "click",
          locator: probe,
          fallbacks: [{ by: "text", text: name, exact: false }],
        });
      }
    }

    nodes.push({
      condition: { locator: probe, timeoutMs: 3000 },
      then: { actions: pruneDanglingDismiss(then), nodes: [] },
      else: { actions: pruneDanglingDismiss(els), nodes: [] },
      source: "prompt",
      // Where this branch sits in the prompt (used to interleave synthesised
      // navigation steps in the right order).
      stepNo: group.stepNo + 1,
    } as BranchNode);
  }

  return nodes;
}

/** All action targets inside a plan (used to trim the linear case actions). */
export function planTargets(plan: BranchPlan): Set<string> {
  const out = new Set<string>();
  const walkBlock = (b: BranchBlock) => {
    for (const a of b.actions) {
      const loc: any = (a as any).locator;
      if (loc?.name) out.add(String(loc.name));
      if (loc?.text) out.add(String(loc.text));
      if ((a as any).url) out.add(String((a as any).url));
    }
    for (const n of b.nodes) walkNode(n);
  };
  const walkNode = (n: BranchNode) => {
    const loc: any = n.condition.locator;
    if (loc?.name) out.add(String(loc.name));
    if (loc?.text) out.add(String(loc.text));
    walkBlock(n.then);
    walkBlock(n.else);
  };
  plan.nodes.forEach(walkNode);
  return out;
}

/**
 * Merge the two sources of truth.
 *
 * DECISION lines are richer (the model states the path it did NOT take), but the
 * agent often emits them for only one of several branch steps — or drops them as
 * soon as it stops early. Returning the DECISION nodes alone therefore silently
 * loses the branches the prompt still describes. Prompt-derived nodes fill the
 * gaps; duplicates (same condition element) are dropped.
 */
export function parseBranchPlan(steps: string[], agentText = ""): BranchPlan | null {
  const decisions = parseDecisionNodes(agentText);
  const derived = parseFromPrompt(steps ?? []);

  const keyOf = (n: BranchNode): string => {
    const loc: any = n.condition?.locator ?? {};
    return String(loc.name ?? loc.text ?? "")
      .replace(/\s+/g, "")
      .toLowerCase();
  };

  const merged: BranchNode[] = [...decisions];
  const seen = new Map<string, BranchNode>();
  for (const node of merged) {
    const k = keyOf(node);
    if (k) seen.set(k, node);
  }

  for (const node of derived) {
    const k = keyOf(node);
    const existing = k ? seen.get(k) : undefined;
    if (existing) {
      // A DECISION line may describe only one side (often `then=` empty when the
      // model said found=false) while the prompt spells out both blocks. Filling
      // the gaps keeps the branch complete — and keeps its recorded actions
      // anchored, so they don't linger in the linear stream as unconditional clicks.
      if (existing.then.actions.length === 0 && node.then.actions.length > 0) {
        existing.then = node.then;
      }
      if (existing.else.actions.length === 0 && node.else.actions.length > 0) {
        existing.else = node.else;
      }
      continue;
    }
    if (k) seen.set(k, node);
    merged.push(node);
  }

  if (merged.length === 0) return null;

  const parts: string[] = [];
  if (decisions.length) parts.push(`${decisions.length} from DECISION lines`);
  const filled = merged.length - decisions.length;
  if (filled > 0) parts.push(`${filled} derived from prompt`);

  return {
    schema: "promptwright.branches/2",
    nodes: merged,
    note: parts.join(" + "),
  };
}
