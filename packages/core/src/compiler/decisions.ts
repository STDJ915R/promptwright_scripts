/**
 * Decision records (`DECISION|...`) emitted by the agent while it runs.
 *
 * The agent is told to announce every if/else decision it takes:
 *
 *   DECISION|check=问卷管理|found=false|then=click 问卷管理; goto https://cn.bing.com/|else=click 问卷审批
 *
 * Because the model states BOTH branches (not only the one it took), the compiled
 * plan can replay either path depending on what the page looks like at run time.
 */

import type { CompiledAction, LocatorSpec } from "./types.js";

export interface BranchBlock {
  actions: CompiledAction[];
  nodes: BranchNode[];
  assertions?: unknown[];
}

export interface BranchNode {
  condition: { locator: LocatorSpec; timeoutMs?: number };
  then: BranchBlock;
  else: BranchBlock;
  /** What the model actually observed, for reference. */
  observed?: boolean;
  source: "decision" | "prompt";
}

/**
 * Playwright snapshot refs (`e111`) are meaningless outside the recording session:
 * replaying them clicks whatever happens to sit at that slot. Drop them.
 */
const REF_NAME_RE = /^e\d+$/i;

/**
 * Actions that mutate data. A branch block is generated from the model's own
 * description of BOTH paths, so it must never invent a state-changing click the
 * user never asked for (e.g. "重新打开" appearing as the first action of `then`).
 */
const DESTRUCTIVE_NAMES = new Set([
  "重新打开",
  "关闭",
  "删除",
  "审批通过",
  "审批拒绝",
  "提交",
  "暂存",
  "保存",
  "应用",
  "生成并下载",
  "退出",
]);

/** Buttons that only dismiss a dialog — meaningless on their own. */
const DISMISS_NAMES = new Set(["取消", "关闭", "确定关闭", "Close this dialog"]);

/**
 * If a block contains nothing but dismiss clicks, the dialog it was meant to
 * close was never opened (the model hallucinated the branch). Drop them: a stray
 * "取消" click would otherwise fail on a page with no dialog.
 */
export function pruneDanglingDismiss(actions: CompiledAction[]): CompiledAction[] {
  const nameOf = (a: any) => String(a?.locator?.name ?? a?.locator?.text ?? "");
  const hasReal = actions.some((a) => !DISMISS_NAMES.has(nameOf(a)));
  return hasReal ? actions : [];
}

export function isRefName(name: string): boolean {
  return REF_NAME_RE.test(name.trim());
}

export function isDestructiveName(name: string): boolean {
  return DESTRUCTIVE_NAMES.has(name.trim());
}

function locatorForCheck(check: string): LocatorSpec {
  return { by: "text", text: check, exact: false };
}

/** Parse one branch action phrase, e.g. `click 问卷管理`, `goto https://x`. */
export function parseActionPhrase(phrase: string): CompiledAction | null {
  const p = phrase.trim().replace(/^[-•\s]+/, "");
  if (!p) return null;

  const url = p.match(/https?:\/\/[^\s;]+/);
  if (url && /(goto|open|navigate|打开|访问|导航)/i.test(p)) {
    return { kind: "goto", url: url[0] };
  }

  const fill = p.match(/fill\s+([^\s=]+)\s*=\s*(.+)$/i);
  if (fill) {
    return {
      kind: "fill",
      locator: { by: "role", role: "textbox", name: fill[1].trim() },
      fallbacks: [{ by: "placeholder", placeholder: fill[1].trim() }],
      value: fill[2].trim(),
    };
  }

  const click = p.match(/(?:click|press|点击|单击|进入|选择|选中)\s*(.+)$/i);
  if (!click) return null;

  const raw = click[1].trim().replace(/^["“]([^"”]+)["”]$/, "$1");
  if (!raw) return null;
  // Refs and state-changing buttons are never valid branch actions.
  if (isRefName(raw) || isDestructiveName(raw)) return null;

  const isMenu = /(菜单|导航|menu)/i.test(p);
  const stripped = raw.replace(/\s+/g, "");
  // The page's own labels carry no spaces ("导出XML报表"), so when the model writes
  // "导出 XML 报表" the space-free form must be tried FIRST — otherwise every such
  // click burns its full timeout before the fallback saves it.
  const primary = stripped !== raw ? stripped : raw;
  const fallbacks: LocatorSpec[] = isMenu
    ? [{ by: "text", text: raw, exact: false }]
    : [
        { by: "role", role: "button", name: primary },
        { by: "text", text: raw, exact: false },
        { by: "role", role: "button", name: raw },
      ];

  return {
    kind: "click",
    locator: isMenu
      ? { by: "role", role: "menuitem", name: raw }
      : { by: "text", text: primary, exact: false },
    fallbacks,
  };
}

function parseActionList(text: string): CompiledAction[] {
  return text
    .split(/[;；]/)
    .map(parseActionPhrase)
    .filter((a): a is CompiledAction => a !== null);
}

/** Extract `DECISION|` lines from any agent text. */
export function parseDecisionNodes(...texts: string[]): BranchNode[] {
  const nodes: BranchNode[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!/^DECISION\s*\|/i.test(trimmed)) continue;

      const fields: Record<string, string> = {};
      for (const part of trimmed.split("|").slice(1)) {
        const eq = part.indexOf("=");
        if (eq < 0) continue;
        fields[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
      }

      const check = fields["check"];
      if (!check) continue;

      const thenActions = pruneDanglingDismiss(parseActionList(fields["then"] ?? ""));
      const elseActions = pruneDanglingDismiss(parseActionList(fields["else"] ?? ""));

      nodes.push({
        condition: { locator: locatorForCheck(check), timeoutMs: 3000 },
        then: { actions: thenActions, nodes: [] },
        else: { actions: elseActions, nodes: [] },
        observed: /^(true|yes|1|是)$/i.test(fields["found"] ?? ""),
        source: "decision",
      });
    }
  }
  return nodes;
}
