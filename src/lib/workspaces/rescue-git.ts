import { createHash } from 'node:crypto';
import type { ExecOptions, ExecResult, SftpReadOptions } from '../environments/types';
import { patchHasSecret } from './rescue-secrets';

/** Never throws: a run id that is not branch-safe gets a stable hashed name. */
export function rescueBranch(runId: string): string {
  if (/^[a-zA-Z0-9_-]{1,110}$/.test(runId)) return 'red/rescue-' + runId;
  return 'red/rescue-h' + createHash('sha256').update(String(runId)).digest('hex').slice(0, 32);
}

export type RescueStatus = 'saved' | 'clean' | 'secret' | 'exists' | 'too-large' | 'missing' | 'failed'
  | 'waiting' | 'denied' | 'reused' | 'expired';

/** Waiting, and not for a later time. */
export const rescueDue = (report: { status: RescueStatus; nextTryAt?: Date }, now: number) =>
  report.status === 'waiting' && !(report.nextTryAt && new Date(report.nextTryAt).getTime() > now);

export function rescueLimits(env: NodeJS.ProcessEnv = process.env) {
  const read = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  };
  return {
    maxFiles: read('WORKSPACE_RESCUE_MAX_FILES', 20_000),
    maxBytes: read('WORKSPACE_RESCUE_MAX_BYTES', 200 * 1024 * 1024),
    maxFileBytes: read('WORKSPACE_RESCUE_MAX_FILE_BYTES', 50 * 1024 * 1024),
    /** The patch the engine reads back for the credential check. */
    maxPatchBytes: read('WORKSPACE_RESCUE_MAX_PATCH_BYTES', 64 * 1024 * 1024),
  };
}

/** The workspace runner, reached like any other command of the lane. */
export interface Runner {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  sftpRead(path: string, options?: SftpReadOptions): Promise<Buffer>;
}

const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const SHA = /^[a-f0-9]{40}$/;
const STEP_MS = 5 * 60_000;
const CHUNK = 4 * 1024 * 1024;
const DIR = '.git/redbtn-rescue';

/**
 * Runs in the lane's own folder. Only HEAD and the remote-tracking refs are
 * read with the folder's Git settings; everything else uses a private Git
 * directory over the folder's objects, so no hook, filter or program the
 * folder names ever runs. A private index keeps staged and working versions;
 * the folder's index, branches and files are never changed. Fixed commit
 * dates make a repeat produce the same commits.
 */
const PREPARE = String.raw`
G() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
say() { printf '%s\n' "$*"; exit 0; }
[ -d .git ] && [ ! -L .git ] || say missing
R="$PWD/${DIR}"
# An attempt that stopped half way left HEAD on its commit.
if [ -f "$R/HEAD" ]; then cp "$R/HEAD" .git/HEAD || say failed; fi
rm -rf "$R" && mkdir "$R" || say failed
head=$(G rev-parse --verify -q 'HEAD^{commit}') || say unusable
# Without the rescue's own branch: a push whose answer was lost is made again and reported.
refs=$(G for-each-ref --format="%(if:notequals=origin/$BRANCH)%(refname:lstrip=2)%(then)%(objectname)%(end)" refs/remotes) || say failed
G init -q --template= "$R/t" >/dev/null || say failed
export GIT_DIR="$R/t/.git" GIT_WORK_TREE="$PWD" GIT_OBJECT_DIRECTORY="$PWD/.git/objects" GIT_INDEX_FILE="$R/index" \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_LITERAL_PATHSPECS=1 GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 \
  GIT_AUTHOR_NAME='Workspace rescue' GIT_AUTHOR_EMAIL=rescue@redbtn.io \
  GIT_COMMITTER_NAME='Workspace rescue' GIT_COMMITTER_EMAIL=rescue@redbtn.io
when=$(G log -1 --format=%ct "$head") || say failed
export GIT_AUTHOR_DATE="@$when +0000" GIT_COMMITTER_DATE="@$when +0000"
mkdir -p "$GIT_DIR/info"
if [ -f .git/info/exclude ] && [ ! -L .git/info/exclude ]; then cp .git/info/exclude "$GIT_DIR/info/" || say failed; fi
if [ -f .git/shallow ] && [ ! -L .git/shallow ]; then grep -E '^[0-9a-f]{40}$' .git/shallow > "$GIT_DIR/shallow"; fi
known=
for sha in $refs $BASE; do
  if G cat-file -e "$sha^{commit}" 2>/dev/null; then known="$known $sha"; fi
done
[ -n "$known" ] || say unusable
if [ -n "$BASE" ] && G cat-file -e "$BASE^{commit}" 2>/dev/null; then echo "$BASE" >> "$GIT_DIR/shallow"; fi
tip=$head
commit() {
  tree=$(G write-tree 2>/dev/null) || return 1
  [ "$tree" = "$(G rev-parse "$tip^{tree}")" ] && return 0
  tip=$(printf '%s for %s\n' "$1" "$RUN" | G commit-tree "$tree" -p "$tip") || say failed
}
unignore() { G ls-files -z -ci --exclude-standard | xargs -0r git -c core.hooksPath=/dev/null reset -q "$head" -- >/dev/null; }
G read-tree "$head" || say failed
if [ -f .git/index ] && [ ! -L .git/index ]; then cp -p .git/index "$GIT_INDEX_FILE" || say failed; fi
unignore || say failed
# An index with unresolved conflicts has no staged version; the working one follows.
commit 'Staged work'
# Count what add -A would write before writing any object.
G ls-files -z -o -m --exclude-standard | xargs -0r stat -c %s -- 2>/dev/null |
  awk -v n="$MAXF" -v b="$MAXB" -v f="$MAXFILE" '{ c++; t += $1; if ($1 > f) x = 1 } END { exit !(x || c > n || t > b) }' && say too-large
G add -A || say failed
unignore || say failed
note=; if [ -f .git/MERGE_HEAD ]; then note=' (a merge was in progress)'; fi
commit "Workspace work$note" || say failed
outgoing=$(G rev-list "$tip" --not $known) || say failed
[ "$tip" = "$head" ] && [ -z "$outgoing" ] && say clean
# Local commits must not carry files the folder ignores.
for oid in $outgoing; do
  G read-tree "$oid" || say failed
  G ls-files -z -ci --exclude-standard | tr '\0' '\n' > "$R/ignored"
  G diff-tree -m --root --no-commit-id -r --name-only -z "$oid" | tr '\0' '\n' | grep -Fxq -f "$R/ignored" && say ignored
done
# Only what the push adds: added lines, messages and file names, binary content as text.
G log -p -a -U0 --no-ext-diff --no-textconv --no-color --diff-merges=first-parent --format=%B "$tip" --not $known |
  head -c $((MAXPATCH + 1)) > "$R/patch" || say failed
size=$(wc -c < "$R/patch")
[ "$size" -gt "$MAXPATCH" ] && say too-large
say ready "$tip" "$size"
`;

/** HEAD points at the rescue commit only while the push reads it. */
const POINT = `cp .git/HEAD ${DIR}/HEAD && printf '%s\\n' "$TIP" > ${DIR}/next && mv ${DIR}/next .git/HEAD`;
const RESTORE = `if [ -f ${DIR}/HEAD ]; then cp ${DIR}/HEAD .git/HEAD; fi; rm -rf ${DIR}`;

async function hasSecret(runner: Runner, path: string, size: number): Promise<boolean> {
  let rest = Buffer.alloc(0);
  for (let offset = 0; offset < size;) {
    const read = await runner.sftpRead(path, { offset, length: Math.min(CHUNK, size - offset) });
    if (!read.length) throw new Error('Short read');
    offset += read.length;
    const data = Buffer.concat([rest, read]);
    // Scan whole lines; a line split by a read continues in the next one.
    const end = offset >= size ? data.length : data.lastIndexOf(10) + 1;
    if (patchHasSecret(data.subarray(0, end).toString('utf8'))) return true;
    rest = data.subarray(end);
  }
  return false;
}

/**
 * Save the staged, working and unpushed work of the repository in `folder`
 * (under /workspace, empty for the root) to `rescueBranch(runId)`. `push`
 * hands the folder's HEAD to the same push the lane itself uses. `waiting`:
 * it failed for a reason that can pass. Every other status is final.
 */
export async function rescueInRunner(
  runner: Runner, folder: string, runId: string, base: string | undefined, push: () => Promise<unknown>,
): Promise<{ status: RescueStatus; reason?: string }> {
  const limits = rescueLimits();
  const vars = `RUN=${quote(runId)} BRANCH=${rescueBranch(runId)} BASE=${base && SHA.test(base) ? base : ''} MAXF=${limits.maxFiles} ` +
    `MAXB=${limits.maxBytes} MAXFILE=${limits.maxFileBytes} MAXPATCH=${limits.maxPatchBytes}`;
  const run = (script: string) => runner.exec(`cd -- ${quote(folder || '.')} 2>/dev/null || { echo missing; exit 0; }\n` + script,
    { cwd: '/workspace', timeout: STEP_MS });
  try {
    const reply = await run(vars + '\n' + PREPARE);
    const [word, tip, size] = reply.stdout.trim().split('\n').pop()!.split(' ');
    if (word === 'clean' || word === 'missing' || word === 'too-large') return { status: word };
    if (word === 'ignored') return { status: 'failed', reason: 'a local commit contains ignored files' };
    if (word === 'unusable') return { status: 'failed', reason: 'the folder has no commit to save from' };
    if (word !== 'ready' || !SHA.test(tip)) return { status: 'waiting', reason: 'Git did not finish in the folder' };
    if (await hasSecret(runner, ['/workspace', folder, DIR, 'patch'].filter(Boolean).join('/'), Number(size))) return { status: 'secret' };
    if ((await run(`TIP=${tip}\n` + POINT)).exitCode !== 0) return { status: 'waiting', reason: 'Git did not finish in the folder' };
    try {
      await push();
      return { status: 'saved' };
    } catch (error) {
      const message = String((error as Error)?.message);
      if (/remote rejected/i.test(message)) {
        // Its rules are final; its own trouble (an internal error, a locked ref) passes.
        if (/declined|refusing|violation/i.test(message)) return { status: 'failed', reason: 'GitHub does not accept this branch' };
      } else if (/rejected|non-fast-forward|fetch first/i.test(message)) {
        // The push only creates or repeats the branch; other work there is never replaced.
        return { status: 'exists' };
      }
      return { status: 'waiting', reason: 'the push did not complete' };
    }
  } catch {
    return { status: 'waiting', reason: 'the workspace did not answer' };
  } finally {
    await run(RESTORE).catch(() => {});
  }
}
