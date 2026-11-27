/**
 * Compiled case types.
 *
 * A "case" is the deterministic, LLM-free form of one agent run:
 *  - `actions`   — concrete Playwright steps extracted from the recorded run
 *  - `assertions`— checks compiled once from the natural-language steps
 *
 * Once written to disk, running a case needs no model at all.
 */

export type LocatorSpec = (
  | { by: "role"; role: string; name?: string }
  | { by: "text"; text: string; exact?: boolean; regex?: boolean }
  | { by: "label"; label: string }
  | { by: "placeholder"; placeholder: string }
  | { by: "css"; selector: string }
) & {
  /** Optional index for locators that legitimately match several nodes. */
  nth?: number;
};

export type CompiledAction = (
  | { kind: "goto"; url: string }
  | { kind: "fill"; locator: LocatorSpec; value: string }
  | { kind: "click"; locator: LocatorSpec }
  | { kind: "press"; locator: LocatorSpec; key: string }
  | { kind: "selectOption"; locator: LocatorSpec; value: string }
  | { kind: "check"; locator: LocatorSpec }
  /** Flip a switch/toggle and REQUIRE the state to change (works in both directions). */
  | { kind: "toggle"; locator: LocatorSpec }
  /**
   * Conditional block (方案 A): probe the condition on the live page, then run
   * exactly one of the two branches. Blocks nest, so if/else inside if works.
   */
  | {
      kind: "if";
      condition: { locator: LocatorSpec; timeoutMs?: number };
      then: CompiledAction[];
      else: CompiledAction[];
    }
  | { kind: "raw"; note: string; command: string }
) & {
  /**
   * Soft step: if the target is missing, give up quickly and continue instead of
   * failing the whole case. Used to replay steps that may not exist yet in the
   * environment (e.g. a menu added later).
   */
  optional?: boolean;
  /** Alternative locators tried in order when the primary one fails. */
  fallbacks?: LocatorSpec[];
};

export type CompiledAssertion =
  | { kind: "toBeVisible"; locator: LocatorSpec; timeoutMs?: number }
  | { kind: "toBeHidden"; locator: LocatorSpec; timeoutMs?: number }
  | { kind: "toHaveText"; locator: LocatorSpec; expected: string; exact?: boolean }
  | { kind: "toContainText"; locator: LocatorSpec; expected: string }
  | { kind: "toHaveCount"; locator: LocatorSpec; expected: number };

export interface CaseSource {
  sessionId: string;
  cwd?: string;
  model?: string;
  /** Verdict the agent produced during the recorded run, e.g. "TEST FAILED". */
  verdict?: string;
  /** One-line reason the agent gave. */
  reason?: string;
  /** Full final report the agent produced during the recorded run (per-step PASSED/FAILED etc). */
  agentReport?: string;
}

export interface CaseFile {
  schema: "promptwright.case/1";
  name: string;
  createdAt: string;
  source: CaseSource;
  /** Original natural-language steps, kept verbatim for reference. */
  steps: string[];
  actions: CompiledAction[];
  assertions: CompiledAssertion[];
  compile: {
    via: "llm" | "rules" | "script";
    at: string;
    notes: string[];
  };
}

export interface RunStepResult {
  index: number;
  label: string;
  ok: boolean;
  detail?: string;
  durationMs: number;
}

export interface RunResult {
  name: string;
  passed: boolean;
  steps: RunStepResult[];
  durationMs: number;
  skipped?: number;
  error?: string;
}
