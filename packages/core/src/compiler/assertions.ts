/**
 * Compile natural-language checks into concrete Playwright assertions.
 *
 * This is the ONLY part of the pipeline that may use a model, and it runs once at
 * compile time. Once `case.json` exists, replay is pure Playwright.
 *
 * If no provider is available (or the model answer is unusable) we fall back to a
 * small rule set that covers the common QA phrasings, and record that in
 * `compile.via === "rules"` so the caller knows to review the output.
 */

import type { CompiledAction, CompiledAssertion, LocatorSpec } from "./types.js";

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface CompileAssertionsInput {
  steps: string[];
  actions: CompiledAction[];
  snapshot?: string;
  provider?: ProviderConfig;
  timeoutMs?: number;
}

export interface CompileAssertionsResult {
  assertions: CompiledAssertion[];
  via: "llm" | "rules";
  notes: string[];
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

function isLocator(x: any): x is LocatorSpec {
  if (!x || typeof x !== "object") return false;
  switch (x.by) {
    case "role":
      return typeof x.role === "string";
    case "text":
      return typeof x.text === "string";
    case "label":
      return typeof x.label === "string";
    case "placeholder":
      return typeof x.placeholder === "string";
    case "css":
      return typeof x.selector === "string";
    default:
      return false;
  }
}

function sanitize(list: any): CompiledAssertion[] {
  if (!Array.isArray(list)) return [];
  const out: CompiledAssertion[] = [];
  for (const a of list) {
    if (!a || typeof a !== "object" || !isLocator(a.locator)) continue;
    switch (a.kind) {
      case "toBeVisible":
        out.push({ kind: "toBeVisible", locator: a.locator, timeoutMs: a.timeoutMs });
        break;
      case "toHaveText":
        if (typeof a.expected === "string" || typeof a.expected === "number") {
          out.push({
            kind: "toHaveText",
            locator: a.locator,
            expected: String(a.expected),
            exact: a.exact !== false,
          });
        }
        break;
      case "toContainText":
        if (a.expected != null) {
          out.push({ kind: "toContainText", locator: a.locator, expected: String(a.expected) });
        }
        break;
      case "toHaveCount":
        if (Number.isFinite(Number(a.expected))) {
          out.push({ kind: "toHaveCount", locator: a.locator, expected: Number(a.expected) });
        }
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * Post-process assertions so a strictly-replayed run can actually execute them.
 *
 * Two failure modes showed up in practice:
 *  1. Tautologies (locator text === expected) — they assert nothing.
 *  2. Bare text locators used as an assertion target — on list pages they match
 *     dozens of nodes and Playwright's strict mode throws before evaluating.
 */
export function hardenAssertions(list: CompiledAssertion[]): {
  list: CompiledAssertion[];
  notes: string[];
} {
  const out: CompiledAssertion[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();

  for (const a of list) {
    const loc: any = a.locator;
    const expected = "expected" in a ? String(a.expected) : "";

    // A bare tag selector can never be a valid assertion target.
    if (loc.by === "css" && /^[a-zA-Z][a-zA-Z0-9]*$/.test(String(loc.selector || "").trim())) {
      notes.push(`dropped assertion on over-broad selector: css=${loc.selector}`);
      continue;
    }

    if (loc.by === "text" && !loc.regex && expected && expected === loc.text) {
      notes.push(`dropped tautology: text("${loc.text}") == "${expected}"`);
      continue;
    }

    if (loc.by === "text" && !loc.regex && !loc.exact && (a.kind === "toContainText" || a.kind === "toHaveText")) {
      if (a.kind === "toContainText") {
        out.push({ kind: "toContainText", locator: { by: "css", selector: "body" }, expected: a.expected });
        notes.push(`rescoped bare text assertion to <body>: "${a.expected}"`);
        continue;
      }
      notes.push(`dropped unsafe toHaveText on bare text: "${expected}"`);
      continue;
    }

    const key = JSON.stringify(a);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }

  return { list: out, notes };
}

/* ------------------------------------------------------------------ */
/* LLM path                                                            */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You convert manual QA steps into deterministic Playwright assertions.

Return ONLY a JSON array (no prose, no markdown fences). Each item is one of:
  {"kind":"toBeVisible","locator":L}
  {"kind":"toHaveText","locator":L,"expected":"TOTAL TEXT","exact":true}
  {"kind":"toContainText","locator":L,"expected":"PARTIAL"}
  {"kind":"toHaveCount","locator":L,"expected":N}

L is one of:
  {"by":"role","role":"button","name":"查询"}
  {"by":"text","text":"Total \\\\d+","regex":true}
  {"by":"text","text":"No Data"}
  {"by":"label","label":"报表代码"}
  {"by":"placeholder","placeholder":"请输入报表代码"}
  {"by":"css","selector":".el-table__body tr"}

Rules:
- Only assert what the steps explicitly require. Do not invent extra checks.
- Prefer role/name and regex text; avoid brittle CSS when a role exists.
- Use the DOM snapshot to pick exact accessible names and to see real text
  (e.g. pagination often renders "Total 0").
- If a step says "N 条记录", assert the record count (table rows or "Total N").
- NEVER emit a tautology: the expected value must not equal the locator's own text
  (e.g. text "2026" with expected "2026" asserts nothing).
- Do NOT use a bare text locator as an assertion TARGET (it matches many nodes and
  Playwright strict mode fails). Use role/name, a regex text, or a container css
  (e.g. {"by":"css","selector":".el-table__body"}) instead.
- Do NOT snapshot absolute numbers from the final page as expectations (e.g. "19 rows")
  unless the step explicitly demands that exact number; prefer stable identity
  (a specific code/cell, a status text) or a relative expectation.
- If the steps are ambiguous or the snapshot does not support a check, return [] rather than guessing.`;

function buildUserPrompt(steps: string[], actions: CompiledAction[], snapshot: string): string {
  const actionLines = actions.map((a, i) => {
    if (a.kind === "goto") return `${i + 1}. goto ${a.url}`;
    if (a.kind === "raw") return `${i + 1}. (unparsed) ${a.command}`;
    if (a.kind === "if")
      return `${i + 1}. if ${JSON.stringify(a.condition.locator)} (then ${a.then.length} / else ${a.else.length})`;
    return `${i + 1}. ${a.kind} ${JSON.stringify(a.locator)}`;
  });
  const snap = snapshot.length > 6000 ? snapshot.slice(-6000) : snapshot;
  return [
    "## Steps (natural language)",
    steps.join("\n"),
    "",
    "## Actions already compiled (for context)",
    actionLines.join("\n"),
    "",
    "## Final DOM snapshot (accessibility tree, YAML)",
    "```yaml",
    snap,
    "```",
    "",
    "Return the assertions JSON array only.",
  ].join("\n");
}

async function callModel(
  provider: ProviderConfig,
  user: string,
  timeoutMs: number
): Promise<string> {
  const url = provider.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider.apiKey) {
    const token = provider.apiKey;
    headers.Authorization = ["Bearer", token].join(" ");
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      signal: ac.signal,
      body: JSON.stringify({
        model: provider.model,
        // NOTE: do not send `temperature`. Some providers reject it outright
        // (e.g. Moonshot kimi-k3: "invalid temperature: only 1 is allowed").
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text().catch(() => "")}`.slice(0, 300));
    const json: any = await res.json();
    return json?.choices?.[0]?.message?.content ?? "";
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonArray(text: string): any[] {
  if (!text) return [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* rules fallback                                                      */
/* ------------------------------------------------------------------ */

function heuristicAssertions(steps: string[]): { list: CompiledAssertion[]; notes: string[] } {
  const list: CompiledAssertion[] = [];
  const notes: string[] = [];
  const text = steps.join("\n");

  const count = text.match(/恰好有\s*(\d+)\s*条|应当有\s*(\d+)\s*条|should have\s+(\d+)\s+(?:record|row)/i);
  const n = count ? Number(count[1] ?? count[2] ?? count[3]) : null;
  if (n !== null) {
    list.push({
      kind: "toHaveText",
      locator: { by: "text", text: "Total \\d+", regex: true },
      expected: `Total ${n}`,
      exact: true,
    });
    notes.push(`rules: "N 条记录" -> Total ${n}`);
  }

  const code =
    text.match(/["“]?代码["”]?\s*为\s*["“]?([A-Za-z0-9._-]+)/i) ||
    text.match(/code\s+is\s*["“]?([A-Za-z0-9._-]+)/i);
  const codeVal = code ? code[1] : null;
  if (codeVal) {
    list.push({ kind: "toHaveCount", locator: { by: "role", role: "cell", name: codeVal }, expected: 1 });
    notes.push(`rules: "代码为 ${codeVal}" -> cell(${codeVal}) count = 1`);
  }

  if (/加载完成|loaded|load complete/i.test(text)) {
    list.push({
      kind: "toBeVisible",
      locator: { by: "text", text: "Total \\d+", regex: true },
      timeoutMs: 15000,
    });
    notes.push('rules: "加载完成" -> pagination "Total N" visible');
  }

  if (list.length === 0) {
    notes.push("rules: no assertion pattern matched — review case.json manually");
  }
  return { list, notes };
}

/* ------------------------------------------------------------------ */
/* entry                                                               */
/* ------------------------------------------------------------------ */

export async function compileAssertions(
  input: CompileAssertionsInput
): Promise<CompileAssertionsResult> {
  const notes: string[] = [];
  const snapshot = input.snapshot ?? "";

  if (input.provider) {
    try {
      const reply = await callModel(
        input.provider,
        buildUserPrompt(input.steps, input.actions, snapshot),
        input.timeoutMs ?? 600000
      );
      const hardened = hardenAssertions(sanitize(parseJsonArray(reply)));
      notes.push(...hardened.notes);
      if (hardened.list.length > 0) {
        return { assertions: hardened.list, via: "llm", notes };
      }
      notes.push("llm: returned no usable assertions, falling back to rules");
    } catch (err) {
      notes.push(`llm: failed (${err instanceof Error ? err.message : String(err)}), falling back to rules`);
    }
  } else {
    notes.push("llm: no provider configured, using rules");
  }

  const fb = heuristicAssertions(input.steps);
  const hardenedFb = hardenAssertions(fb.list);
  return {
    assertions: hardenedFb.list,
    via: "rules",
    notes: [...notes, ...fb.notes, ...hardenedFb.notes],
  };
}
