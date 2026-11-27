/**
 * Compile-note folding.
 *
 * A recorded session contains a lot of commands that are NOT browser actions:
 * the agent prints its progress with `echo` / `powershell Write-Host`, probes
 * elements with `playwright-cli find`, and the harness sends `attach` on setup.
 * Each one used to become its own note, so a single case could end up with
 * dozens of near-identical lines and the interesting notes got buried.
 *
 * `foldNotes` keeps every meaningful note verbatim and collapses the
 * non-browser noise into one counted line, e.g.
 *
 *   skipped 52 non-browser commands (44 powershell, 7 echo, 1 find)
 *
 * Notes are never dropped silently: the counter line states how many were
 * collapsed and from which buckets.
 */

/** Notes that only say "this command was not a replayable browser action". */
const NOISE_PREFIXES = [
  "skipped command without replayable Playwright code:",
  "skipped non-browser tool:",
  "skipped (no result recorded):",
  "skipped attach (session setup)",
];

export interface FoldedNotes {
  /** Notes worth reading first — everything that is not pure noise. */
  key: string[];
  /** One-line summary of collapsed noise, or undefined when there was none. */
  noiseSummary?: string;
}

function isNoise(note: string): boolean {
  return NOISE_PREFIXES.some((p) => note.startsWith(p));
}

/** Bucket a noise note by what kind of command it was. */
function bucketOf(note: string): string {
  if (note.startsWith("skipped attach")) return "attach";
  const body = note.includes(": ") ? note.slice(note.indexOf(": ") + 2) : note;
  const head = body.trim().split(/\s+/)[0] ?? "";
  if (/^echo$/i.test(head)) return "echo";
  if (/^powershell(\.exe)?$/i.test(head)) return "powershell";
  if (/^cmd(\.exe)?$/i.test(head)) return "cmd";
  if (/^find$/i.test(head)) return "find";
  if (note.startsWith("skipped non-browser tool:")) return head || "tool";
  return "other";
}

export function foldNotes(notes: string[]): FoldedNotes {
  const key: string[] = [];
  const buckets = new Map<string, number>();
  let noise = 0;

  for (const note of notes) {
    if (isNoise(note)) {
      noise++;
      const b = bucketOf(note);
      buckets.set(b, (buckets.get(b) ?? 0) + 1);
      continue;
    }
    // De-duplicate exact repeats while preserving first-seen order.
    if (!key.includes(note)) key.push(note);
  }

  if (!noise) return { key };

  const parts = [...buckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${n} ${name}`)
    .join(", ");
  return {
    key,
    noiseSummary: `skipped ${noise} non-browser command${noise === 1 ? "" : "s"} (${parts})`,
  };
}

/** Flatten folded notes back into the single array stored in case.json. */
export function foldedNoteList(notes: string[]): string[] {
  const { key, noiseSummary } = foldNotes(notes);
  return noiseSummary ? [...key, noiseSummary] : key;
}
