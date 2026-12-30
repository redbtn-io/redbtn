/**
 * What is recognised in the output of commands. Data only: with these lists
 * empty the tools do the same, they then cut by size alone.
 */

/** Lines of test runners, compilers and shells that say what went wrong. */
export const FAILURE_LINES: readonly RegExp[] = [
  /^\s*(?:FAIL|FAILED|FATAL|ERROR|PANIC)\b/,
  /^\s*(?:✗|✘|✕|×|●)\s+\S/,
  /^\s*(?:not ok\b|--- FAIL:|npm (?:ERR!|error)\b|E\s{2,}\S)/,
  /^\s*(?:Traceback \(most recent call last\)|panic:|thread '.*' panicked|Segmentation fault|Killed$)/,
  /^\s*(?:Uncaught |Unhandled |\[)?(?:[A-Z]\w*)?(?:Error|Exception)(?: \[\w+\])?\]?:/,
  /(?:^|[\s:)\]])(?:fatal |internal )?error(?:\s+[A-Z]+\d+|\[\w+\])?:/i,
  /^\s*\d+:\d+\s+error\s/,
  /^\S+\.go:\d+:\d+: /,
  /\b(?:command not found|No such file or directory|Permission denied|Cannot find module|Module not found|out of memory)\b/i,
  /\b(?:exited with (?:code|status)|exit (?:code|status)):? [1-9]\d*\b/i,
  /^(?:CONFLICT \(|Automatic merge failed)/,
];

/** Lines a terminal would have overwritten with the next one. */
export const PROGRESS_LINES: readonly RegExp[] = [
  /\[(?=[^\]]{0,200}[=#>█])[=#>\-.\s█▉▊▋▌▍▎▏▓▒░]{5,200}\].{0,200}\d(?:%|\s*[kKMG]?i?B\b)/,
  /\d%\s*(?:\[(?=[^\]]{0,200}[=#>█])[=#>\-.\s█▓▒░]{5,200}\]|\|(?=[^|]{0,200}[█▉▊▋▌▍▎▏▓▒░])[\s█▉▊▋▌▍▎▏▓▒░]{5,200}\|)/,
  /^\s*(?:remote: )?[A-Z][a-z]+(?: [a-z]+)*:\s+\d{1,3}% \(\d+\/\d+\)/,
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/,
];

/** Folders a listing or search leaves out unless the caller names them. */
export const SKIPPED_FOLDERS: readonly string[] = ['.git', 'node_modules', '.next', 'dist'];
export const skippedFolders = (target: string): string[] => SKIPPED_FOLDERS.filter((f) => !target.split('/').includes(f));
export const notSearched = (folders: string[], where: string): string => `Not looked at: ${folders.join(', ')}. Name one in ${where} to search it.`;

/** Looks at the first 1,000 characters, so that a file in one line costs nothing. */
export function matchesAny(patterns: readonly RegExp[], line: string): boolean {
  const start = line.slice(0, 1000);
  return patterns.some((p) => p.test(start));
}
