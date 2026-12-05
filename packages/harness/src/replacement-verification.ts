import type { ReviewFinding } from "@razbor/contracts";

/** Count structural braces in a span already known to contain only plain code. */
function braceDelta(source: string) {
  let delta = 0;
  for (const mark of source.match(/[{}]/g) ?? [])
    delta += mark === "{" ? 1 : -1;
  return delta;
}

/** Detect a brace-count change in plain Rust, Go or JavaScript/TypeScript source; defer to the normal check if lexical context or the original file is ambiguous. */
function unbalancesBraces(
  path: string,
  lines: string[],
  start: number,
  end: number,
  code: string,
) {
  if (!/\.(?:rs|go|[cm]?[jt]s)$/.test(path) || lines.length > 8192)
    return false;
  const removed = lines.slice(start - 1, end);
  if (removed.some((row) => row.length > 4096)) return false;
  const original = removed.join("\n");
  if (
    /["'`/#\\]/.test(original + code) ||
    braceDelta(original) === braceDelta(code)
  )
    return false;

  const rust = path.endsWith(".rs"),
    js = /\.[cm]?[jt]s$/.test(path);
  let size = 0,
    depth = 0;
  for (const row of lines) {
    size += row.length + 1;
    if (
      size > 256 * 1024 ||
      row.length > 4096 ||
      /\/\*|\*\/|`|\b[bc]?r#*"|\\$|^(?:<<<<<<<|=======|>>>>>>>)/.test(row)
    )
      return false;
    // Reject multiline or opaque tokens anywhere so a changed row cannot be content inside them.
    let source = row.replace(/\/\/.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'/g, "");
    if (rust) source = source.replace(/'[A-Za-z_]\w*/g, "");
    if (/["'\\]/.test(source) || (js && source.includes("/"))) return false;
    for (const mark of source.match(/[{}]/g) ?? []) {
      depth += mark === "{" ? 1 : -1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/** Gather the proposed remedy and the pinned lines around the edit or diagnosed behavior. */
export function remedyCandidate(
  finding: ReviewFinding,
  index: number,
  lines: string[],
) {
  const change = finding.replacement;
  if (!change && !finding.suggestion.trim()) return;
  const first = change?.startLine ?? finding.lineStart;
  const last = change?.endLine ?? finding.lineEnd;
  if (
    last - first >= 40 ||
    (change &&
      (change.code.length > 4096 ||
        unbalancesBraces(
          finding.path,
          lines,
          change.startLine,
          change.endLine,
          change.code,
        )))
  )
    return;
  const startLine = Math.max(1, first - 8);
  const candidate = {
    index,
    path: finding.path,
    trigger: finding.failureScenario,
    diagnosis: finding.body,
    suggestion: finding.suggestion,
    change: change ?? null,
    source: Object.fromEntries(
      lines
        .slice(startLine - 1, last + 8)
        .map((text, i) => [startLine + i, text] as const),
    ),
  };
  if (Buffer.byteLength(JSON.stringify(candidate)) <= 6144) return candidate;
}

export type RemedyCandidate = NonNullable<ReturnType<typeof remedyCandidate>>;

/** Distinguish an explicit refusal from an absent or invalid verdict. A keep requires exact source evidence and a preserved success case. */
export function remedyVerdicts(
  candidates: RemedyCandidate[],
  response: string,
) {
  const verdicts = new Map<number, "keep" | "withhold">();
  let checks: unknown;
  try {
    checks = JSON.parse(response)?.checks;
  } catch {
    return verdicts;
  }
  if (!Array.isArray(checks) || checks.length > candidates.length)
    return verdicts;
  for (const candidate of candidates) {
    const matches = checks.filter((check) => check?.index === candidate.index);
    if (matches.length !== 1) continue;
    const [check] = matches;
    if (check.verdict === "withhold") {
      verdicts.set(candidate.index, "withhold");
      continue;
    }
    const line = Number.isSafeInteger(check.line)
      ? candidate.source[check.line]
      : undefined;
    if (
      check.verdict === "keep" &&
      typeof check.successCase === "string" &&
      check.successCase.trim().length >= 12 &&
      typeof check.reason === "string" &&
      check.reason.trim().length >= 12 &&
      typeof check.quote === "string" &&
      check.quote.trim().length >= 4 &&
      line?.includes(check.quote.trim())
    )
      verdicts.set(candidate.index, "keep");
  }
  return verdicts;
}

/** Publish the diagnosis and trigger without presenting an unverified remedy. */
export function withholdRemedy(finding: ReviewFinding) {
  finding.replacement = null;
  finding.suggestion = "";
}
