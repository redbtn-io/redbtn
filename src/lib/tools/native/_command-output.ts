/**
 * Shared command output cleaner and middle-shortener for `run_command`,
 * `ssh_tail`, and model-invoked `ssh_shell`.
 *
 * Strips ANSI colour/control sequences, carriage-return progress overwrites,
 * transient progress bars, and repeated lines. When output exceeds the budget,
 * shortens in the middle while keeping the beginning, end, and every line that
 * looks like an error, with a note stating how much is missing and where the
 * full output file lives in the workspace.
 *
 * @module lib/tools/native/_command-output
 */

import { randomBytes } from 'node:crypto';

// ── ANSI & control sequence stripping ────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESC_OTHER_RE = /\x1b[()#][0-9A-Za-z]|\x1b[@-Z\\-_]/g;
// Keep \t (0x09), \n (0x0a), \r (0x0d); strip other ASCII C0/DEL controls.
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsiAndControl(raw: string): { text: string; ansiStripped: boolean } {
  if (!raw) return { text: '', ansiStripped: false };
  // Quick scan: if no ESC, CRLF, or control chars exist, avoid regex allocations.
  let hasSpecial = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x1b || c === 0x7f || (c < 0x20 && c !== 0x0a && c !== 0x09)) {
      hasSpecial = true;
      break;
    }
  }
  if (!hasSpecial) return { text: raw, ansiStripped: false };

  const normalized = raw.replace(/\r\n/g, '\n');
  const stripped = normalized
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_OTHER_RE, '')
    .replace(CTRL_RE, '');

  return { text: stripped, ansiStripped: stripped !== normalized };
}

// ── Error-line detection ─────────────────────────────────────────────────────

const ZERO_ERROR_RE =
  /\b(?:0\s+(?:errors?|failed|failing|failures?)|(?:errors?|failed|failures?)\s*[:=]\s*0|no\s+errors?|without\s+errors?)\b/i;

const PASSING_TEST_RE = /^\s*(?:✓|✔|PASS\b|ok\s+\d+)/;

const ERROR_LINE_PATTERNS: RegExp[] = [
  /^\s*(?:ERROR|FATAL|PANIC|FAIL|FAILED|ERR!|npm ERR!|E:\s|stderr:|✕|✗|✘|×\s|●\s|not ok\b)/,
  /\b(?:error|fatal|panic|exception|traceback|unhandled\s*(?:rejection|exception)?|segfault|segmentation fault|assertion\s*failed)\b(?:\s*[:(\[]|\s+TS\d|\s+in\b)/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|AssertionError|RuntimeError|ValueError|KeyError|AttributeError|ImportError|ModuleNotFoundError|ZeroDivisionError|OSError|IOError|FileNotFoundError|PermissionError|TimeoutError|Error):/,
  /\bTS\d{4,5}:/,
  /\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|ENOMEM|ENOSPC|EISDIR|ENOTDIR|SIGKILL|SIGTERM|SIGSEGV|SIGABRT|OOMKilled)\b/,
  /\b(?:command not found|No such file or directory|Permission denied|Cannot find module|Cannot resolve|Module not found|Build failed|Compilation failed|exited with code [1-9]\d*|exit status [1-9]\d*|exit code [1-9]\d*|killed by signal)\b/i,
  /^\s*FAIL\s+\S/,
  /^\s*(?:Expected|Received|Actual)\s*:/,
  /^\s*File "[^"]+", line \d+/,
  /^\s*\S+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|rb|php):\d+(?::\d+)?\s*(?::|-)?\s*(?:error|fatal|fail)/i,
  /\bERR_[A-Z0-9_]+\b/,
  /\bfailed\b.*(?:\(\d+\)|with exit|to compile|to build|to connect|to parse|to load|to read|to write)/i,
];

const ERROR_CONTINUATION_RE = /^\s+(?:at\s+\S|\^+|~+|\|\s|\d+\s*\||Expected:|Received:|Actual:|>\s+\d+\s*\|)/;

/** True when a cleaned line looks like an error, failure, or diagnostic. */
export function isErrorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (ZERO_ERROR_RE.test(trimmed)) return false;
  if (PASSING_TEST_RE.test(trimmed) && !/\b(?:FAIL|Error:|AssertionError)\b/.test(trimmed)) {
    return false;
  }
  return ERROR_LINE_PATTERNS.some((re) => re.test(trimmed));
}

// ── Progress-bar detection ───────────────────────────────────────────────────

const BAR_GLYPHS_RE = /[█▓▒░⣿⣷⣯⣟⡿⢿⣻⣽]{3,}/;
const ASCII_BAR_RE = /\[[=#>\-.\s]{6,}\]\s*\d{1,3}%|\b\d{1,3}%\s*[\[(|][=#>\-█▓▒░\s]{4,}[\])|]/;
const TRANSFER_PROGRESS_RE =
  /^\s*(?:Receiving objects|Resolving deltas|Compressing objects|Counting objects|Writing objects|Unpacking objects|Downloading|Extracting|Pulling|Pushing|Uploading|Fetching|Waiting|Verifying|Building|Compiling|Installing|Progress|Transferring)\b.*(?:\b\d{1,3}%|\d+(?:\.\d+)?\s*(?:[kMGT]?i?B)\s*\/\s*\d+(?:\.\d+)?\s*(?:[kMGT]?i?B))/i;
const CURL_METER_RE =
  /^\s*\d{1,3}\s+\d+(?:\.\d+)?[kMGT]?\s+\d{1,3}\s+\d+(?:\.\d+)?[kMGT]?\s+\d{1,3}\s+\d+(?:\.\d+)?[kMGT]?\s+\S+\s+\S+\s+(?:\d+:\d+:\d+|--:--:--)/;
const SPINNER_LINE_RE =
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/;
const PURE_DOTS_RE = /^\s*[·.]{30,}\s*$/;
const DONE_PROGRESS_RE = /\b100%|\bdone\.?\s*$/i;

/** True when a line looks like a transient progress bar / spinner / meter. */
export function isProgressLine(line: string): boolean {
  if (!line || isErrorLine(line)) return false;
  return (
    BAR_GLYPHS_RE.test(line) ||
    ASCII_BAR_RE.test(line) ||
    TRANSFER_PROGRESS_RE.test(line) ||
    CURL_METER_RE.test(line) ||
    SPINNER_LINE_RE.test(line) ||
    PURE_DOTS_RE.test(line)
  );
}

// ── Cleaning pipeline ────────────────────────────────────────────────────────

export interface CleanedOutput {
  text: string;
  ansiStripped: boolean;
  crCollapsed: number;
  progressLinesDropped: number;
  repeatedLinesCollapsed: number;
}

/**
 * Strip ANSI escape sequences and resolve bare carriage-return overwrites
 * without dropping lines or middle-shortening. Used for writing readable full
 * output archive files in the workspace.
 */
export function stripForArchive(raw: string): string {
  const { text } = stripAnsiAndControl(raw);
  if (!text.includes('\r')) return text;
  const trailingNewline = text.endsWith('\n');
  const lines = (trailingNewline ? text.slice(0, -1) : text).split('\n');
  const resolved = lines.map((line) => {
    if (!line.includes('\r')) return line;
    const parts = line.split('\r');
    for (let i = parts.length - 1; i >= 0; i--) {
      const seg = parts[i].trimEnd();
      if (seg.length > 0) return seg;
    }
    return '';
  });
  return resolved.join('\n') + (trailingNewline ? '\n' : '');
}

/**
 * Clean terminal noise from command output:
 * 1. ANSI colour/control codes
 * 2. Carriage-return (`\r`) progress overwrites
 * 3. Transient progress-bar / spinner lines
 * 4. Consecutive repeated lines, repeating 2-line patterns, and excess blank lines
 *
 * Clean, non-repetitive output passes through byte-for-byte unchanged.
 */
export function cleanCommandOutput(raw: string): CleanedOutput {
  if (!raw) {
    return {
      text: '',
      ansiStripped: false,
      crCollapsed: 0,
      progressLinesDropped: 0,
      repeatedLinesCollapsed: 0,
    };
  }

  const { text: noAnsi, ansiStripped } = stripAnsiAndControl(raw);
  const trailingNewline = noAnsi.endsWith('\n');
  const body = trailingNewline ? noAnsi.slice(0, -1) : noAnsi;
  const rawLines = body.split('\n');

  let crCollapsed = 0;
  let progressLinesDropped = 0;
  let repeatedLinesCollapsed = 0;

  // Pass 1: resolve carriage-return overwrites within each line.
  const crResolved: string[] = [];
  for (const line of rawLines) {
    if (!line.includes('\r')) {
      crResolved.push(line);
      continue;
    }
    const parts = line.split('\r');
    crCollapsed += parts.length - 1;
    // Pick the final non-empty segment, unless the line ended with spaces
    // wiping a progress bar.
    const lastSeg = parts[parts.length - 1];
    let chosen = '';
    if (lastSeg.trim().length > 0) {
      chosen = lastSeg.trimEnd();
    } else {
      // Find last non-empty segment before trailing \r / clearing spaces.
      let prevNonEmpty = '';
      for (let i = parts.length - 2; i >= 0; i--) {
        if (parts[i].trim().length > 0) {
          prevNonEmpty = parts[i].trimEnd();
          break;
        }
      }
      // If the trailing segment was whitespace actively clearing a progress line, drop it.
      if (lastSeg.length > 0 && prevNonEmpty && isProgressLine(prevNonEmpty)) {
        progressLinesDropped++;
        continue;
      }
      chosen = prevNonEmpty;
    }
    if (chosen === '' && parts.some((p) => p.trim().length > 0)) {
      continue;
    }
    crResolved.push(chosen);
  }

  // Pass 2: strip transient progress-bar lines (keeping a final 100%/done line
  // from a transfer block, and collapsing long dot lines).
  const noProgress: string[] = [];
  let i = 0;
  while (i < crResolved.length) {
    const line = crResolved[i];
    if (PURE_DOTS_RE.test(line)) {
      const count = line.trim().length;
      noProgress.push(`[${count} progress dots]`);
      progressLinesDropped++;
      i++;
      continue;
    }
    if (!isProgressLine(line)) {
      noProgress.push(line);
      i++;
      continue;
    }
    // Consume consecutive transient progress lines; keep completed transfer
    // milestones (100% / done without bar glyphs) and don't swallow pure-dot lines.
    let j = i;
    while (j < crResolved.length && isProgressLine(crResolved[j]) && !PURE_DOTS_RE.test(crResolved[j])) {
      const cur = crResolved[j];
      if (DONE_PROGRESS_RE.test(cur) && !BAR_GLYPHS_RE.test(cur) && !ASCII_BAR_RE.test(cur)) {
        noProgress.push(cur);
        progressLinesDropped += j - i;
        j++;
        i = j;
        break;
      }
      j++;
    }
    if (i !== j) {
      progressLinesDropped += j - i;
      i = j;
    }
  }

  // Pass 3: collapse consecutive repeated lines, 2-line cycles, and excess blank lines.
  const deduped: string[] = [];
  i = 0;
  while (i < noProgress.length) {
    const line = noProgress[i];
    const key = line.trimEnd();

    // Collapse runs of >=2 blank lines to 1 blank line.
    if (key === '') {
      let j = i + 1;
      while (j < noProgress.length && noProgress[j].trimEnd() === '') j++;
      deduped.push('');
      if (j - i > 1) repeatedLinesCollapsed += j - i - 1;
      i = j;
      continue;
    }

    // Count exact consecutive repeats of this line.
    let j = i + 1;
    while (j < noProgress.length && noProgress[j].trimEnd() === key) j++;
    const repeatCount = j - i;
    if (repeatCount >= 3 || (repeatCount >= 2 && key.length >= 40)) {
      deduped.push(line);
      deduped.push(`... (repeated ${repeatCount - 1} more times)`);
      repeatedLinesCollapsed += repeatCount - 1;
      i = j;
      continue;
    }

    // Check repeating 2-line cycle: [A, B, A, B, A, B...] (>= 3 full cycles).
    if (i + 5 < noProgress.length) {
      const a = key;
      const b = noProgress[i + 1].trimEnd();
      if (a !== b) {
        let cycles = 1;
        while (
          i + (cycles + 1) * 2 <= noProgress.length &&
          noProgress[i + cycles * 2].trimEnd() === a &&
          noProgress[i + cycles * 2 + 1].trimEnd() === b
        ) {
          cycles++;
        }
        if (cycles >= 3) {
          deduped.push(noProgress[i]);
          deduped.push(noProgress[i + 1]);
          deduped.push(`... (2-line pattern repeated ${cycles - 1} more times)`);
          repeatedLinesCollapsed += (cycles - 1) * 2;
          i += cycles * 2;
          continue;
        }
      }
    }

    for (let k = i; k < j; k++) deduped.push(noProgress[k]);
    i = j;
  }

  // If nothing changed at all, preserve exact input.
  if (
    !ansiStripped &&
    crCollapsed === 0 &&
    progressLinesDropped === 0 &&
    repeatedLinesCollapsed === 0
  ) {
    return {
      text: raw,
      ansiStripped: false,
      crCollapsed: 0,
      progressLinesDropped: 0,
      repeatedLinesCollapsed: 0,
    };
  }

  const joined = deduped.join('\n');
  return {
    text: joined.length > 0 && trailingNewline ? `${joined}\n` : joined,
    ansiStripped,
    crCollapsed,
    progressLinesDropped,
    repeatedLinesCollapsed,
  };
}

// ── Middle-shortener ─────────────────────────────────────────────────────────

export interface ShortenCommandOutputOptions {
  /** Max total chars before shortening triggers. Default 4000 (~1000 tokens). */
  maxChars?: number;
  /** Max total lines before shortening triggers. Default 80. */
  maxLines?: number;
  /** Max lines kept from the beginning. Default 20. */
  headLines?: number;
  /** Max chars kept from the beginning. Default 1200. */
  headChars?: number;
  /** Max lines kept from the end. Default 30. */
  tailLines?: number;
  /** Max chars kept from the end. Default 1800. */
  tailChars?: number;
  /** Max error lines extracted from the omitted middle. Default 60. */
  maxErrorLines?: number;
  /** Max chars spent on middle error lines. Default 4000. */
  maxErrorChars?: number;
  /** Max chars for a single non-error line in head/tail. Default 500. */
  maxSingleLineChars?: number;
  /** Workspace file path where full output was saved (included in omission note). */
  outputFile?: string;
  /** Disable middle shortening (still cleans ANSI/progress/repeats unless raw). */
  full?: boolean;
}

export interface ShortenedCommandOutput {
  text: string;
  shortened: boolean;
  originalChars: number;
  originalLines: number;
  cleanedChars: number;
  omittedLines: number;
  omittedChars: number;
  errorLinesKept: number;
  errorLinesOmitted: number;
  ansiStripped: boolean;
  progressLinesDropped: number;
  repeatedLinesCollapsed: number;
}

function capLine(line: string, limit: number): string {
  if (line.length <= limit) return line;
  const omitted = line.length - limit;
  const half = Math.floor(limit / 2);
  return `${line.slice(0, half)} …[${omitted} chars omitted]… ${line.slice(line.length - (limit - half))}`;
}

export function shortenCommandOutput(
  raw: string,
  opts: ShortenCommandOutputOptions = {},
): ShortenedCommandOutput {
  const cleaned = cleanCommandOutput(raw);
  const rawLineCount = raw.length === 0 ? 0 : (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n').length;
  return shortenCleanedOutput(cleaned, raw.length, rawLineCount, opts);
}

/**
 * Determine whether cleaned output exceeds the default/given budget and will
 * be middle-shortened. Useful to decide whether to persist a workspace archive
 * file before formatting the final shortened text.
 */
export function needsShortening(
  cleanedText: string,
  opts: Pick<ShortenCommandOutputOptions, 'maxChars' | 'maxLines' | 'full'> = {},
): boolean {
  if (opts.full) return false;
  const maxChars = opts.maxChars ?? 4000;
  const maxLines = opts.maxLines ?? 80;
  if (cleanedText.length > maxChars) return true;
  const body = cleanedText.endsWith('\n') ? cleanedText.slice(0, -1) : cleanedText;
  if (body.length === 0) return false;
  let lines = 1;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 0x0a) {
      lines++;
      if (lines > maxLines) return true;
    }
  }
  return false;
}

export function shortenCleanedOutput(
  cleaned: CleanedOutput,
  originalChars: number,
  originalLines: number,
  opts: ShortenCommandOutputOptions = {},
): ShortenedCommandOutput {
  const text = cleaned.text;
  const maxChars = opts.maxChars ?? 4000;
  const maxLines = opts.maxLines ?? 80;
  const headLinesMax = opts.headLines ?? 20;
  const headCharsMax = opts.headChars ?? 1200;
  const tailLinesMax = opts.tailLines ?? 30;
  const tailCharsMax = opts.tailChars ?? 1800;
  const maxErrorLines = opts.maxErrorLines ?? 60;
  const maxErrorChars = opts.maxErrorChars ?? 4000;
  const maxSingleLineChars = opts.maxSingleLineChars ?? 500;
  const outputFile = opts.outputFile;

  const trailingNewline = text.endsWith('\n');
  const body = trailingNewline ? text.slice(0, -1) : text;
  const lines = body.length === 0 ? [] : body.split('\n');

  const rawLineCount = originalLines;

  const fileHint = outputFile
    ? ` Full output saved to ${outputFile} — use read_file(path, offset, limit) or grep_files to inspect without re-running.`
    : '';

  // Fits comfortably inside the budget -> return cleaned output directly.
  if (opts.full || (text.length <= maxChars && lines.length <= maxLines)) {
    return {
      text,
      shortened: false,
      originalChars,
      originalLines: rawLineCount,
      cleanedChars: text.length,
      omittedLines: 0,
      omittedChars: 0,
      errorLinesKept: 0,
      errorLinesOmitted: 0,
      ansiStripped: cleaned.ansiStripped,
      progressLinesDropped: cleaned.progressLinesDropped,
      repeatedLinesCollapsed: cleaned.repeatedLinesCollapsed,
    };
  }

  // Single-line (or tiny-line-count) huge blob: slice head chars + tail chars directly.
  if (lines.length <= 3) {
    const headPart = text.slice(0, headCharsMax);
    const tailPart = text.slice(Math.max(headCharsMax, text.length - tailCharsMax));
    const omittedChars = Math.max(0, text.length - headPart.length - tailPart.length);
    const marker = `\n... [${omittedChars} chars omitted from middle.${fileHint}] ...\n`;
    return {
      text: `${headPart}${marker}${tailPart}`,
      shortened: true,
      originalChars,
      originalLines: rawLineCount,
      cleanedChars: text.length,
      omittedLines: 0,
      omittedChars,
      errorLinesKept: 0,
      errorLinesOmitted: 0,
      ansiStripped: cleaned.ansiStripped,
      progressLinesDropped: cleaned.progressLinesDropped,
      repeatedLinesCollapsed: cleaned.repeatedLinesCollapsed,
    };
  }

  // Collect head lines within both line and char caps.
  const head: string[] = [];
  let headChars = 0;
  let headEnd = 0;
  for (let idx = 0; idx < lines.length && head.length < headLinesMax; idx++) {
    const lineLimit = isErrorLine(lines[idx]) ? Math.max(maxSingleLineChars, 1000) : maxSingleLineChars;
    const capped = capLine(lines[idx], lineLimit);
    if (head.length > 0 && headChars + capped.length + 1 > headCharsMax) break;
    head.push(capped);
    headChars += capped.length + 1;
    headEnd = idx + 1;
  }

  // Collect tail lines within both line and char caps, stopping before headEnd.
  const tailRev: string[] = [];
  let tailChars = 0;
  let tailStart = lines.length;
  for (let idx = lines.length - 1; idx >= headEnd && tailRev.length < tailLinesMax; idx--) {
    const lineLimit = isErrorLine(lines[idx]) ? Math.max(maxSingleLineChars, 1000) : maxSingleLineChars;
    const capped = capLine(lines[idx], lineLimit);
    if (tailRev.length > 0 && tailChars + capped.length + 1 > tailCharsMax) break;
    tailRev.push(capped);
    tailChars += capped.length + 1;
    tailStart = idx;
  }
  const tail = tailRev.reverse();

  // Middle slice [headEnd .. tailStart - 1]
  const middleCount = Math.max(0, tailStart - headEnd);
  let middleChars = 0;
  for (let idx = headEnd; idx < tailStart; idx++) {
    middleChars += lines[idx].length + 1;
  }

  // Scan the omitted middle for error lines (plus up to 1 indented continuation line).
  const extractedErrors: Array<{ lineNum: number; text: string; count: number }> = [];
  const seenErrorIdx = new Map<string, number>();
  let errorChars = 0;
  let errorLinesKept = 0;
  let errorLinesOmitted = 0;

  for (let idx = headEnd; idx < tailStart; idx++) {
    const line = lines[idx];
    if (!isErrorLine(line)) continue;

    const capped = capLine(line, Math.max(maxSingleLineChars, 1000));
    const dedupKey = capped.trim();
    const existingIdx = seenErrorIdx.get(dedupKey);
    if (existingIdx !== undefined) {
      extractedErrors[existingIdx].count++;
      continue;
    }

    if (errorLinesKept >= maxErrorLines || errorChars + capped.length + 12 > maxErrorChars) {
      errorLinesOmitted++;
      continue;
    }

    seenErrorIdx.set(dedupKey, extractedErrors.length);
    extractedErrors.push({ lineNum: idx + 1, text: capped, count: 1 });
    errorChars += capped.length + 12;
    errorLinesKept++;

    // Include up to 1 immediately-following indented stack/pointer line for context.
    const nextIdx = idx + 1;
    if (
      nextIdx < tailStart &&
      !isErrorLine(lines[nextIdx]) &&
      ERROR_CONTINUATION_RE.test(lines[nextIdx]) &&
      errorLinesKept < maxErrorLines
    ) {
      const nextCapped = capLine(lines[nextIdx], maxSingleLineChars);
      if (errorChars + nextCapped.length + 12 <= maxErrorChars) {
        extractedErrors.push({ lineNum: nextIdx + 1, text: nextCapped, count: 1 });
        errorChars += nextCapped.length + 12;
        errorLinesKept++;
      }
    }
  }

  const omittedLines = Math.max(0, middleCount - errorLinesKept);
  const parts: string[] = [...head];

  if (middleCount > 0) {
    const errSummary =
      extractedErrors.length > 0
        ? `; ${errorLinesKept} error line${errorLinesKept === 1 ? '' : 's'} kept below${errorLinesOmitted > 0 ? ` (+${errorLinesOmitted} more error lines in file)` : ''}`
        : '';
    parts.push(
      `... [${middleCount} lines / ${middleChars} chars omitted from middle${errSummary}.${fileHint}] ...`,
    );
    if (extractedErrors.length > 0) {
      for (const e of extractedErrors) {
        const suffix = e.count > 1 ? ` (×${e.count})` : '';
        parts.push(`[L${e.lineNum}] ${e.text}${suffix}`);
      }
      parts.push('... [end of middle error excerpt] ...');
    }
  } else {
    // Head + tail covered all lines, only individual lines were capped.
    parts.push(`... [long lines truncated.${fileHint}] ...`);
  }

  parts.push(...tail);
  const out = parts.join('\n') + (trailingNewline ? '\n' : '');

  return {
    text: out,
    shortened: true,
    originalChars,
    originalLines: rawLineCount,
    cleanedChars: text.length,
    omittedLines,
    omittedChars: Math.max(0, middleChars - errorChars),
    errorLinesKept,
    errorLinesOmitted,
    ansiStripped: cleaned.ansiStripped,
    progressLinesDropped: cleaned.progressLinesDropped,
    repeatedLinesCollapsed: cleaned.repeatedLinesCollapsed,
  };
}

// ── Workspace output file naming & bounded streaming capture ─────────────────

export function makeOutputFilePath(prefix = 'redbtn-cmd'): string {
  return `/tmp/${prefix}-${randomBytes(6).toString('hex')}.log`;
}

/**
 * Accumulate streamed chunks up to `maxBytes` (keeping head half + tail half
 * if exceeded) so `run_command` retains both the beginning and end of large
 * outputs even when `EnvironmentSession` caps its own buffer at 64 KB.
 */
export class BoundedOutputCapture {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head = '';
  private tail = '';
  private overflowed = false;
  private totalBytes = 0;

  constructor(maxBytes = 1_500_000) {
    this.headLimit = Math.floor(maxBytes / 2);
    this.tailLimit = maxBytes - this.headLimit;
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.totalBytes += chunk.length;
    if (!this.overflowed) {
      if (this.head.length + chunk.length <= this.headLimit) {
        this.head += chunk;
        return;
      }
      const remaining = this.headLimit - this.head.length;
      if (remaining > 0) {
        this.head += chunk.slice(0, remaining);
        this.tail = chunk.slice(remaining);
      } else {
        this.tail = chunk;
      }
      this.overflowed = true;
      if (this.tail.length > this.tailLimit) {
        this.tail = this.tail.slice(this.tail.length - this.tailLimit);
      }
      return;
    }
    this.tail += chunk;
    if (this.tail.length > this.tailLimit) {
      this.tail = this.tail.slice(this.tail.length - this.tailLimit);
    }
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get wasOverflowed(): boolean {
    return this.overflowed;
  }

  toString(): string {
    if (!this.overflowed) return this.head;
    const dropped = Math.max(0, this.totalBytes - this.head.length - this.tail.length);
    if (dropped === 0) return this.head + this.tail;
    return `${this.head}\n... [${dropped} bytes dropped before capture limit] ...\n${this.tail}`;
  }
}
