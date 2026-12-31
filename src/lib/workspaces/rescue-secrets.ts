/**
 * Credential detection for rescue pushes. Kept free of imports so redRun can
 * carry an identical copy (worker/src/lib/rescue-secrets.ts).
 *
 * Only text that the push would ADD is scanned: added diff lines, commit
 * messages and file names. Code that merely mentions a credential
 * (`token = getToken()`, `apiKey: process.env.API_KEY`) is not a credential.
 * Values must look like literals: references, calls, paths and placeholders
 * pass. This is a heuristic; a positive keeps the volume instead of pushing.
 */

/** Shapes specific enough to block a push on sight. */
const TOKEN_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/,
  /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/,
  /https:\/\/[a-z0-9-]+\.webhook\.office\.com\/[^\s"']{20,}/i,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\b(?:rpat|rfsh)_[A-Za-z0-9_-]{16,}/,
  /\brreg_[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  // A URL that carries a password: scheme://user:password@host
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@'"`]{1,256}:(?!\$\{|\{\{|<|(?:pass(?:word)?|passwd|pwd|secret|x+|\*+|changeme|redacted)@)[^\s@/'"`]{3,256}@[^\s/'"`]/i,
  // Base64 key material in kubeconfig and similar files
  /\bclient-key-data:\s*["']?[A-Za-z0-9+/=]{40,}/,
  // .netrc
  /^\s*(?:default|machine\s+\S+)\s+(?:login\s+\S+\s+)?password\s+(?!\$|\{\{|<)\S{4,}/,
];

const SENSITIVE_NAME = /(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?(?:key|secret)|signing[_-]?key|auth[_-]?(?:key|token)|credentials?|(?:^|[_.-])auth)$/i;
/** Names that hold metadata about a credential rather than the credential. */
const METADATA_NAME = /(?:name|id|type|field|url|uri|path|file|dir|header|length|len|count|expires?|expiry|ttl|ref|version|prefix|regex|pattern|label|hint|env|var)$/i;
const ASSIGNMENT = /(["'`]?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\1\s{0,4}(?::=|=>|[:=])\s{0,4}(["'`]?)([^\s"'`,;)}\]]{1,512})\3/g;
const BEARER = /\b(?:Bearer|token)\s+([A-Za-z0-9._~+/=-]{20,})/;
const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>|\[[^\]]*\]|\{[^}]*\}|your[_-]?.*|my[_-]?.*|change[_-]?me.*|example.*|sample.*|placeholder.*|dummy.*|fake.*|test.*|redacted.*|secret|password|token|none|null|nil|undefined|true|false)$/i;

function referenceLike(value: string): boolean {
  return /[()]/.test(value) || /^(?:\$|%|@|&|\{\{|process\.env|os\.environ|env\.|ENV\[|import\.meta)/.test(value) ||
    /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(value) ||
    /^(?:\.{0,2}\/|~\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(value);
}

function literalSecret(value: string, quoted: boolean, envLine: boolean): boolean {
  if (value.length < 8 || PLACEHOLDER.test(value) || referenceLike(value) || /REDACTED|EXAMPLE/i.test(value)) return false;
  const mixed = /\d/.test(value) && /[A-Za-z]/.test(value);
  // Long generated values without digits still mix cases and use no path separators.
  if (quoted || envLine) return mixed || (value.length >= 24 && /^[A-Za-z0-9+_=-]+$/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value));
  // An unquoted value in code is usually an identifier. Require the shape of a generated value.
  return mixed && value.length >= 12 && !/^[a-z]+(?:[A-Z][a-z]+)+\d?$/.test(value);
}

/** Whether one added line (or message line, or file name) carries a credential. */
export function lineHasSecret(text: string): boolean {
  if (!text) return false;
  // Every pattern is bounded; a minified or binary line is only scanned in part.
  const line = text.length > 64 * 1024 ? text.slice(0, 64 * 1024) : text;
  if (TOKEN_PATTERNS.some(p => p.test(line))) return true;
  const bearer = BEARER.exec(line);
  if (bearer && /\d/.test(bearer[1]) && /[A-Za-z]/.test(bearer[1]) && !PLACEHOLDER.test(bearer[1])) return true;
  const envName = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(line); m; m = ASSIGNMENT.exec(line)) {
    const name = m[2].split('.').pop() || m[2];
    if (!SENSITIVE_NAME.test(name) || METADATA_NAME.test(name)) continue;
    if (literalSecret(m[4], !!m[3], m[2] === envName)) return true;
  }
  return false;
}

/**
 * Scan `git log -p -U0` output: added lines, commit messages and file names.
 * Removed and context lines are already on the remote and are skipped.
 */
export function patchHasSecret(patch: string): boolean {
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('-') || raw.startsWith('@@') || raw.startsWith(' ') || raw.startsWith('index ')) continue;
    const line = raw.startsWith('+') && !raw.startsWith('+++ ') ? raw.slice(1) : raw;
    if (lineHasSecret(line)) return true;
  }
  return false;
}
