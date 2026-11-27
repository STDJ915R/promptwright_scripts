import { useCallback, useEffect, useRef, useState } from "react";
import { FlaskConical, Loader2, Play, RefreshCw, Save, X } from "lucide-react";

interface DraftState {
  caseFile: any;
  warnings: string[];
}

function locatorText(spec: any): string {
  if (!spec) return "?";
  if (spec.by === "role") return `role=${spec.role}${spec.name ? ` name="${spec.name}"` : ""}`;
  if (spec.by === "text") return `text=${spec.regex ? `/${spec.text}/` : `"${spec.text}"`}`;
  if (spec.by === "label") return `label="${spec.label}"`;
  if (spec.by === "placeholder") return `placeholder="${spec.placeholder}"`;
  return `css=${spec.selector}`;
}

function describeAction(a: any): string {
  if (a.kind === "goto") return `goto ${a.url}`;
  if (a.kind === "raw") return `⚠ raw: ${a.command}`;
  const val = a.value !== undefined ? ` = ${JSON.stringify(a.value)}` : "";
  return `${a.kind} ${locatorText(a.locator)}${val}`;
}

function describeAssertion(a: any): string {
  const loc = locatorText(a.locator);
  if (a.kind === "toHaveText") return `${loc} 文本 == ${JSON.stringify(a.expected)}`;
  if (a.kind === "toContainText") return `${loc} 包含 ${JSON.stringify(a.expected)}`;
  if (a.kind === "toHaveCount") return `${loc} 数量 == ${a.expected}`;
  return `${loc} 可见`;
}

export function CasesPanel() {
  const [cases, setCases] = useState<string[]>([]);
  const [caseName, setCaseName] = useState("");
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [selected, setSelected] = useState<any | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [logs, setLogs] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await window.jarvis.cases.list();
      setCases(list);
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    void load();
    const off = window.jarvis.cases.onRunOutput((chunk) => {
      setLogs((prev) => (prev + chunk).slice(-40000));
    });
    return off;
  }, [load]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  const [noAssertions, setNoAssertions] = useState(false);

  const compileLatest = async (useLlm: boolean) => {
    setCompiling(true);
    setMessage(null);
    try {
      const res = await window.jarvis.cases.compile({
        session: "latest",
        name: caseName.trim() || undefined,
        useLlm,
        noAssertions,
      });
      setDraft(res);
      setSelected(res.caseFile);
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCompiling(false);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    try {
      const { dir } = await window.jarvis.cases.save(draft.caseFile);
      setDraft(null);
      setMessage({ ok: true, text: `已保存到 ${dir}` });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const runCase = async (name: string) => {
    setRunning(name);
    setLogs("");
    setMessage(null);
    try {
      const { code } = await window.jarvis.cases.run(name);
      setMessage({
        ok: code === 0,
        text: code === 0 ? `✔ ${name} 通过` : `✘ ${name} 失败 (exit ${code})`,
      });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(null);
    }
  };

  const openCase = async (name: string) => {
    try {
      setSelected(await window.jarvis.cases.read(name));
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const detail = selected;

  return (
    <div className="h-full flex flex-col bg-bg overflow-hidden">
      {/* header */}
      <div className="px-5 py-3 border-b border-border flex items-center gap-2">
        <FlaskConical size={18} className="text-accent" />
        <h2 className="text-sm font-semibold text-text">Cases</h2>
        <span className="text-xs text-text-muted">（录制 → 编译 → 无 LLM 重放）</span>
        <input
          value={caseName}
          onChange={(e) => setCaseName(e.target.value)}
          placeholder="用例名（可空，默认自动生成）"
          className="ml-3 w-56 px-2 py-1 text-xs rounded-md bg-surface-2 border border-border text-text placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-accent"
        />
        <div className="ml-auto flex items-center gap-2">
          <button
            onClick={() => void compileLatest(true)}
            disabled={compiling}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-brand-gradient text-accent-fg hover:opacity-90 disabled:opacity-50"
          >
            {compiling ? <Loader2 size={14} className="animate-spin" /> : <FlaskConical size={14} />}
            编译最新会话
          </button>
          <label
            className="flex items-center gap-1.5 text-xs text-text-muted select-none cursor-pointer"
            title="不生成任何断言：PASS 只代表动作全部执行成功（纯自然语言提示词用法）"
          >
            <input
              type="checkbox"
              checked={noAssertions}
              onChange={(e) => setNoAssertions(e.target.checked)}
              className="accent-current"
            />
            不生成断言
          </label>
          <button
            onClick={() => void compileLatest(false)}
            disabled={compiling}
            title="只用规则，不调用模型"
            className="px-2 py-1.5 text-xs rounded-md border border-border text-text-muted hover:text-text hover:bg-surface-2 disabled:opacity-50"
          >
            仅规则
          </button>
          <button
            onClick={() => void load()}
            title="刷新"
            className="p-1.5 rounded-md text-text-muted hover:text-accent hover:bg-surface-2"
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>

      {draft && draft.caseFile?.assertions?.length === 0 && (
        <div className="mx-5 mt-3 px-3 py-2 rounded-md text-xs border bg-warning/10 border-warning/40 text-warning">
          断言数量为 0 —— 这条用例不会验证任何东西（仅提醒，仍可保存）。建议检查模型是否可用，或在提示词里写明确的可观测校验。
        </div>
      )}

      {message && (
        <div
          className={`mx-5 mt-3 px-3 py-2 rounded-md text-xs border ${
            message.ok
              ? "bg-success/10 border-success/30 text-success"
              : "bg-danger/10 border-danger/30 text-danger"
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="flex-1 min-h-0 flex">
        {/* left: list + detail */}
        <div className="w-1/2 min-w-[320px] border-r border-border flex flex-col min-h-0">
          <div className="px-5 py-2 text-xs font-semibold text-text-muted uppercase tracking-wide">
            已编译用例 ({cases.length})
          </div>
          <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-1">
            {cases.length === 0 && (
              <p className="px-2 py-6 text-sm text-text-muted">
                还没有用例。先跑一条自然语言测试，再点「编译最新会话」。
              </p>
            )}
            {cases.map((name) => (
              <div
                key={name}
                className={`flex items-center gap-2 px-2 py-2 rounded-md border ${
                  selected?.name === name
                    ? "border-accent/40 bg-accent/10"
                    : "border-transparent hover:bg-surface-2"
                }`}
              >
                <button
                  onClick={() => void openCase(name)}
                  className="flex-1 text-left text-sm text-text truncate"
                  title="查看"
                >
                  {name}
                </button>
                <button
                  onClick={() => void runCase(name)}
                  disabled={running !== null}
                  className="flex items-center gap-1 px-2 py-1 text-xs rounded border border-border hover:bg-surface-2 text-text-muted hover:text-accent disabled:opacity-50"
                >
                  {running === name ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Play size={12} />
                  )}
                  运行
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* right: detail / draft review */}
        <div className="flex-1 min-w-0 overflow-y-auto px-5 py-4">
          {!detail && <p className="text-sm text-text-muted">选一个用例查看详情，或编译最新会话。</p>}

          {detail && (
            <div className="space-y-4">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-text">{detail.name}</h3>
                  {draft && (
                    <span className="px-2 py-0.5 text-[10px] rounded bg-warning/15 text-warning border border-warning/30">
                      待确认
                    </span>
                  )}
                </div>
                <div className="mt-1 text-xs text-text-muted space-y-0.5">
                  <div>来源会话: {detail.source?.sessionId}</div>
                  {detail.source?.verdict && <div>录制结论: {detail.source.verdict}</div>}
                  {detail.compile?.via && <div>编译方式: {detail.compile.via}</div>}
                </div>
              </div>

              {draft && (
                <div className="flex items-center gap-2 p-3 rounded-md border border-warning/40 bg-warning/10">
                  <span className="text-xs text-text">确认无误后再保存（可点「运行」先验证）：</span>
                  <button
                    onClick={() => void saveDraft()}
                    className="ml-auto flex items-center gap-1 px-3 py-1.5 text-xs rounded-md bg-success/20 text-success border border-success/40 hover:bg-success/30"
                  >
                    <Save size={13} /> 保存
                  </button>
                  <button
                    onClick={() => setDraft(null)}
                    className="flex items-center gap-1 px-3 py-1.5 text-xs rounded-md border border-border text-text-muted hover:text-text hover:bg-surface-2"
                  >
                    <X size={13} /> 取消
                  </button>
                </div>
              )}

              {draft?.warnings?.length ? (
                <div className="text-xs text-warning">
                  {draft.warnings.map((w, i) => (
                    <div key={i}>⚠ {w}</div>
                  ))}
                </div>
              ) : null}

              <div>
                <h4 className="text-xs font-semibold text-text-muted uppercase mb-1">
                  动作 ({detail.actions?.length ?? 0})
                </h4>
                <ol className="text-xs font-mono text-text space-y-1">
                  {(detail.actions || []).map((a: any, i: number) => (
                    <li key={i} className="px-2 py-1 bg-surface-2 rounded">
                      {i + 1}. {describeAction(a)}
                    </li>
                  ))}
                </ol>
              </div>

              <div>
                <h4 className="text-xs font-semibold text-text-muted uppercase mb-1">
                  断言 ({detail.assertions?.length ?? 0})
                </h4>
                <ol className="text-xs font-mono text-text space-y-1">
                  {(detail.assertions || []).map((a: any, i: number) => (
                    <li key={i} className="px-2 py-1 bg-surface-2 rounded">
                      A{i + 1}. {describeAssertion(a)}
                    </li>
                  ))}
                </ol>
              </div>

              {detail.steps?.length ? (
                <div>
                  <h4 className="text-xs font-semibold text-text-muted uppercase mb-1">原始步骤</h4>
                  <ol className="text-xs text-text-muted space-y-0.5 list-decimal list-inside">
                    {detail.steps.map((s: string, i: number) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {/* run console */}
      {(logs || running) && (
        <div className="h-48 border-t border-border flex flex-col">
          <div className="px-5 py-1.5 text-[11px] text-text-muted flex items-center gap-2">
            {running ? <Loader2 size={12} className="animate-spin" /> : null}
            运行输出
          </div>
          <pre
            ref={logRef}
            className="flex-1 overflow-auto px-5 pb-3 text-[11px] font-mono text-text whitespace-pre-wrap"
          >
            {logs || "…"}
          </pre>
        </div>
      )}
    </div>
  );
}
