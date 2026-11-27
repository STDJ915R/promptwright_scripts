/**
 * Deterministic case runner.
 *
 * Interprets a CaseFile with Playwright and **never calls a model**.
 * The Playwright module is injected so `@promptwright/core` does not have to
 * depend on `@playwright/test` at runtime.
 */

import type {
  CaseFile,
  CompiledAction,
  CompiledAssertion,
  LocatorSpec,
  RunResult,
  RunStepResult,
} from "./types.js";

export interface PlaywrightModule {
  chromium: any;
  expect: any;
}

export interface RunCaseOptions {
  headless?: boolean;
  /** Use the locally installed Chrome instead of Playwright's bundled build. */
  channel?: string;
  timeoutMs?: number;
  slowMo?: number;
  /** Extra pause after every action/assertion, in ms (for watching). */
  stepDelayMs?: number;
  /** Leave the browser open after the run (the caller is responsible for closing it). */
  keepOpen?: boolean;
  /** Skip actions whose target is missing instead of failing the whole case. */
  skipMissing?: boolean;
  /** Timeout (ms) used for `optional` actions before giving up. Defaults to `timeoutMs` (20s). */
  optionalTimeoutMs?: number;
  /** Handed the launched browser so a caller can keep it / close it later. */
  onBrowser?: (browser: any) => void;
  /** Called after each action/assertion so callers can stream progress. */
  onStep?: (result: RunStepResult) => void;
}

export function locatorForSpec(page: any, spec: LocatorSpec): any {
  const loc = locatorBase(page, spec);
  return spec.nth === undefined ? loc : loc.nth(spec.nth);
}

function locatorBase(page: any, spec: LocatorSpec): any {
  switch (spec.by) {
    case "role":
      return spec.name
        ? page.getByRole(spec.role, { name: spec.name })
        : page.getByRole(spec.role);
    case "text":
      if (spec.regex) return page.getByText(new RegExp(spec.text));
      return spec.exact
        ? page.getByText(spec.text, { exact: true })
        : page.getByText(spec.text);
    case "label":
      return page.getByLabel(spec.label);
    case "placeholder":
      return page.getByPlaceholder(spec.placeholder);
    case "css":
      return page.locator(spec.selector);
    default:
      throw new Error(`unsupported locator: ${JSON.stringify(spec)}`);
  }
}

function describe(spec: LocatorSpec): string {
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
  }
}

/**
 * Try the primary locator, then each fallback, returning the first that works.
 * Keeps a case resilient when the page exposes the same control differently
 * (button vs menu item vs plain text).
 */
async function withFallbacks<T>(
  page: any,
  action: CompiledAction,
  timeoutMs: number,
  fn: (loc: any) => Promise<T>
): Promise<T> {
  const specs: LocatorSpec[] = [
    (action as any).locator,
    ...(((action as any).fallbacks as LocatorSpec[] | undefined) ?? []),
  ].filter(Boolean) as LocatorSpec[];

  // Share the step's budget across candidates so N fallbacks don't multiply the wait.
  const perAttempt = Math.max(1500, Math.floor(timeoutMs / Math.max(1, specs.length)));

  let lastError: unknown;
  page.setDefaultTimeout(perAttempt);
  try {
    for (const spec of specs) {
      try {
        const resolved = locatorForSpec(page, spec);
        // Row buttons repeat once per table row (查看 / 编辑 / 删除 / 填报 …).
        // A locator matching several elements makes Playwright throw a strict-mode
        // violation, which used to abort the step ("卡住"). Actions act on the first
        // match; assertions keep the full locator so toHaveCount still works.
        let target = resolved;
        try {
          if ((await resolved.count()) > 1) target = resolved.first();
        } catch {
          // count() is best-effort; fall through with the original locator.
        }
        return await fn(target);
      } catch (err) {
        lastError = err;
      }
    }
  } finally {
    page.setDefaultTimeout(timeoutMs);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function describeAction(a: CompiledAction): string {
  switch (a.kind) {
    case "goto":
      return `goto ${a.url}`;
    case "toggle":
      return `toggle ${describe(a.locator)}`;
    case "if":
      return `if ${describe(a.condition.locator)}`;
    case "raw":
      return `raw: ${a.command}`;
    default:
      return `${a.kind} ${describe(a.locator)}`;
  }
}

function describeAssertion(a: CompiledAssertion): string {
  switch (a.kind) {
    case "toHaveText":
      return `toHaveText(${describe(a.locator)}) == "${a.expected}"`;
    case "toContainText":
      return `toContainText(${describe(a.locator)}) ~ "${a.expected}"`;
    case "toHaveCount":
      return `toHaveCount(${describe(a.locator)}) == ${a.expected}`;
    case "toBeVisible":
      return `toBeVisible(${describe(a.locator)})`;
    case "toBeHidden":
      return `toBeHidden(${describe(a.locator)})`;
  }
}

export async function runCase(
  caseFile: CaseFile,
  pw: PlaywrightModule,
  options: RunCaseOptions = {}
): Promise<RunResult> {
  const timeout = options.timeoutMs ?? 20000;
  const results: RunStepResult[] = [];
  const started = Date.now();

  const record = (r: RunStepResult) => {
    results.push(r);
    options.onStep?.(r);
  };

  let browser: any;
  let skipped = 0;
  try {
    const launch: Record<string, any> = { headless: options.headless !== false };
    if (options.channel) launch.channel = options.channel;
    if (options.slowMo) launch.slowMo = options.slowMo;

    try {
      browser = await pw.chromium.launch(launch);
    } catch (err) {
      if (!options.channel) throw err;
      // Channel unavailable (no system Chrome) — fall back to the bundled build.
      delete launch.channel;
      browser = await pw.chromium.launch(launch);
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    options.onBrowser?.(browser);

    /**
     * Let in-flight XHRs finish before the next step.
     *
     * Without this, pages that auto-load a list on mount can race the action:
     * a slow "load everything" response lands after the filtered one and
     * overwrites the table (observed on the clss-report app -> 19 rows instead of 0).
     */
    const settle = async (ms = 5000) => {
      try {
        await page.waitForLoadState("networkidle", { timeout: ms });
      } catch {
        /* polling pages never go idle — proceed anyway */
      }
    };

    let stepNo = 0;

    const executeActions = async (actions: CompiledAction[]): Promise<void> => {
      for (const action of actions) {
        const index = ++stepNo;
        const t0 = Date.now();
        const isOptional = action.optional === true;

        // --- conditional block (方案 A): probe, then run exactly one branch ---
        if (action.kind === "if") {
          let visible = false;
          const cond = action.condition;
          page.setDefaultTimeout(cond.timeoutMs ?? 3000);
          try {
            visible = (await locatorForSpec(page, cond.locator).count()) > 0;
          } catch {
            visible = false;
          } finally {
            page.setDefaultTimeout(timeout);
          }
          record({
            index,
            label: `if ${describe(cond.locator)} -> ${visible ? "then" : "else"}`,
            ok: true,
            durationMs: Date.now() - t0,
          });
          await executeActions(visible ? action.then : action.else);
          continue;
        }

        // Optional steps are "try it, skip if absent". Waiting the full step timeout
        // (20s) for something that isn't there makes a branchy case feel stuck, so
        // the default optional budget is capped at 5s.
        const budget = isOptional
          ? options.optionalTimeoutMs ?? Math.min(timeout, 2000)
          : timeout;
        if (isOptional) page.setDefaultTimeout(budget);
        try {
          switch (action.kind) {
            case "goto":
              await page.goto(action.url, { waitUntil: "domcontentloaded" });
              await settle();
              break;
            case "fill":
              await withFallbacks(page, action, budget, (loc) => loc.fill(action.value));
              break;
            case "click":
              await withFallbacks(page, action, budget, (loc) => loc.click());
              await settle();
              break;
            case "press":
              await withFallbacks(page, action, budget, (loc) => loc.press(action.key));
              break;
            case "selectOption":
              await withFallbacks(page, action, budget, (loc) => loc.selectOption(action.value));
              break;
            case "check":
              await withFallbacks(page, action, budget, (loc) => loc.check());
              break;
            case "toggle": {
              const loc = locatorForSpec(page, action.locator);
              const readState = async (): Promise<string> => {
                const aria = await loc.getAttribute("aria-checked").catch(() => null);
                if (aria !== null && aria !== undefined) return aria;
                const cls = (await loc.getAttribute("class").catch(() => "")) || "";
                if (/is-checked/.test(cls)) return "true";
                if (/el-switch/.test(cls)) return "false";
                return String(await loc.isChecked().catch(() => null));
              };
              const before = await readState();
              await loc.click();
              await page.waitForTimeout(400);
              const after = await readState();
              if (before === after) {
                throw new Error(`toggle did not change state (still "${after}")`);
              }
              break;
            }
            case "raw":
              throw new Error(`unparsed action cannot be replayed: ${action.command}`);
          }
          record({
            index,
            label: `action: ${describeAction(action)}`,
            ok: true,
            durationMs: Date.now() - t0,
          });
          if (options.stepDelayMs) await page.waitForTimeout(options.stepDelayMs);
        } catch (err) {
          const detail = err instanceof Error ? err.message.split("\n").slice(0, 4).join("\n") : String(err);
          if (isOptional || options.skipMissing) {
            skipped++;
            record({
              index,
              label: `action: ${describeAction(action)}${isOptional ? "  [optional]" : ""}  [SKIPPED]`,
              ok: true,
              detail,
              durationMs: Date.now() - t0,
            });
            continue;
          }
          record({
            index,
            label: `action: ${describeAction(action)}`,
            ok: false,
            detail,
            durationMs: Date.now() - t0,
          });
          throw new Error(`action failed at step ${index}`);
        } finally {
          if (isOptional) page.setDefaultTimeout(timeout);
        }
      }
    };

    try {
      await executeActions(caseFile.actions);
    } catch (err) {
      return {
        name: caseFile.name,
        passed: false,
        steps: results,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    for (let i = 0; i < caseFile.assertions.length; i++) {
      const assertion = caseFile.assertions[i];
      const t0 = Date.now();
      const loc = locatorForSpec(page, assertion.locator);
      try {
        switch (assertion.kind) {
          case "toBeVisible":
            await pw.expect(loc).toBeVisible({ timeout: assertion.timeoutMs ?? timeout });
            break;
          case "toBeHidden":
            await pw.expect(loc).toBeHidden({ timeout: assertion.timeoutMs ?? timeout });
            break;
          case "toHaveText":
            await pw.expect(loc).toHaveText(assertion.expected, {
              timeout,
              useInnerText: true,
            });
            break;
          case "toContainText":
            await pw.expect(loc).toContainText(assertion.expected, { timeout });
            break;
          case "toHaveCount":
            await pw.expect(loc).toHaveCount(assertion.expected, { timeout });
            break;
        }
        record({
          index: ++stepNo,
          label: `assert: ${describeAssertion(assertion)}`,
          ok: true,
          durationMs: Date.now() - t0,
        });
      } catch (err) {
        record({
          index: ++stepNo,
          label: `assert: ${describeAssertion(assertion)}`,
          ok: false,
          detail: err instanceof Error ? err.message.split("\n").slice(0, 6).join("\n") : String(err),
          durationMs: Date.now() - t0,
        });
        return {
          name: caseFile.name,
          passed: false,
          steps: results,
          durationMs: Date.now() - started,
          error: `assertion failed at #${i + 1}`,
        };
      }
    }

    return {
      name: caseFile.name,
      passed: true,
      steps: results,
      durationMs: Date.now() - started,
      skipped,
    };
  } finally {
    if (browser && !options.keepOpen) await browser.close().catch(() => undefined);
  }
}
