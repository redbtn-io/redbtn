/**
 * What runs on the machine for a background job: start it, ask for its state,
 * end it. Pure text in, text out; nothing here talks to Redis or a session.
 *
 * Filename is prefixed with `_`: a helper, not a registrable native tool.
 *
 * # The job
 *
 * `ssh_run_async` starts a LEADER: a bash in a session and process group of its
 * own (`setsid`, or perl where there is none (macOS), or at least a group of its
 * own through `set -m`). The leader
 *   - writes its process number and start time to `/tmp/<jobId>_pid`,
 *   - runs the command, output to `/tmp/<jobId>_out` and `/tmp/<jobId>_err`,
 *   - waits until nothing else is left in its group: USR1 ends the command's shell,
 *     but not a program under it that knows the signal,
 *   - writes the exit code to `/tmp/<jobId>_exit`, in one piece (rename).
 * It lets TERM and the like pass, so the command dies and the code is written.
 * Once the command is over it ignores them, and so do the `sleep` and `mv` it needs.
 *
 * # Running
 *
 * No exit code (an empty file is none) AND the process exists AND it is no zombie.
 * In a workspace container process 1 is the connector, which never collects
 * orphans: every job stays there as `<defunct>` and `kill -0` succeeds for ever.
 * Where the leader was killed, the job runs as long as a process that is provably
 * its own.
 *
 * # Whose process is it
 *
 * A number alone proves nothing, it is used again. A process is the job's when
 *   - its number AND start time are the recorded ones, or its arguments are those
 *     of this job's leader (all there is for a job of an older version),
 *   - it is in the leader's group, while the leader is there (a zombie counts, it
 *     keeps the number taken) or a member carries the job's mark in its environment,
 *   - it carries the mark itself, whatever group or session it is in (`timeout`,
 *     `setsid`, `set -m`, a daemon),
 *   - it descends from such a process.
 * 0, 1 and an empty number are never signalled.
 *
 * # What an end ends
 *
 * A job that has its exit code has ended, and is never killed again: what is left of
 * it was left on purpose, and is only listed (`leftAlone`). `_cancel` beside the exit
 * code means that an end was cut off; the next one finishes it.
 *
 * Of a job that runs:
 *   - `everything`, in the container of a lane, where nobody else is: whatever is the
 *     job's.
 *   - On any other machine its group, its living descendants, and what carries the
 *     mark in one of their sessions (`timeout`, `set -m`). A marked process in a
 *     session of its own that descends from the job no more has become independent:
 *     a tmux server, another daemon. Others may use it by now. It is only listed,
 *     and so is everything under it.
 * A signal that is only delivered reaches the group and the descendants.
 *
 * Not found: a process that has left the group and lost its parent AND has no mark
 * any more, because it was started with `env -i` or wrote its title over its
 * environment (nginx and redis do, as daemons).
 *
 * A `run_command` of a lane (`lane-command.ts`) is ended by the same script. It has
 * a leader of its own, with the same files, mark, arguments and `_cancel`.
 *
 * # Portability
 *
 * bash 3.2 (there a `case` inside `$( )` needs `(pattern)`), `/proc` where there is one (Linux, Git Bash on Windows), else `ps`
 * (macOS, BSD). Otherwise only what every base image has. Nothing is written
 * outside `/tmp`, so a read-only root is fine.
 */

/** The job's mark in the environment. Connectors drop names with `REDBTN_` from what they are sent. */
export const JOB_MARK = 'RDBTN_JOB';

/** What identifies a job on its machine. Without `pid` its `/tmp/<jobId>_pid` is read. */
export interface JobAddress {
  jobId: string;
  pid?: number | null;
  /** Start time as the machine words it. Missing for jobs of an older version. */
  startTime?: string;
  /** Processes that descended from it when they were last seen. Their parent can be gone by now. */
  descendants?: number[];
}

export interface JobProcess {
  pid: number;
  command: string;
}

export interface JobState {
  isRunning: boolean;
  exitCode: number | null;
}

export interface JobEnd extends JobState {
  /** False: the machine has never seen the job. It will not start any more. */
  started: boolean;
  wasRunning: boolean;
  /** Processes that were there and are gone now. */
  ended: number[];
  /** Processes of the job that are still there. */
  remaining: JobProcess[];
  /** Not touched: they have become independent, the job had ended already, or nothing proves that they are the job's. */
  leftAlone: Array<JobProcess & { reason: 'left the group' | 'the job had ended' | 'not provably of this job' }>;
}

/** For the agent, with `leftAlone`. */
export const LEFT_ALONE = 'The processes in leftAlone were not ended and are still running: others may use them by now. To end one on purpose, run kill with its pid.';

const JOB_ID = /^(?:job|cmd)_[A-Za-z0-9_-]+$/;

/** Job ids become file names and shell words. */
export function isJobId(jobId: unknown): jobId is string {
  return typeof jobId === 'string' && JOB_ID.test(jobId);
}

/** In bash single quotes no character is special, so nothing in a command or path is expanded. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The last lines of a file, but no more than its last `bytes`: a push connector passes
 * on the FIRST 64 KB of an answer, and here the end is what counts.
 */
export function lastOf(file: string, lines: number, bytes: number): string {
  return `tail -n ${lines} ${file} 2>/dev/null | tail -c ${bytes}`;
}

/** What `lastOf` gave, without the rest of a character it was cut in. A byte that is no character has come as U+FFFD, which has three. */
export function readLast(text: string, bytes: number): { text: string; cut: boolean } {
  const cut = Buffer.byteLength(text.replace(/\uFFFD/g, '?')) >= bytes;
  return { text: cut ? text.replace(/^\uFFFD{1,3}/, '') : text, cut };
}

function bash(script: string, ...args: string[]): string {
  return ['bash', '-c', shQuote(script), ...args.map(shQuote)].join(' ');
}

/** An empty list of descendants is an answer too: then nothing else is taken for one by its session (`ours`). */
function word({ jobId, pid, startTime, descendants }: JobAddress): string {
  if (!isJobId(jobId)) throw new Error(`Not a job id: ${JSON.stringify(jobId)}`);
  const known = Number.isSafeInteger(pid) && pid! > 1;
  return `${jobId}:${known ? pid : ''}:${known && /^\w+$/.test(startTime ?? '') ? startTime : ''}${descendants ? `:${descendants.join(',')}` : ''}`;
}

/**
 * table [pid]     "pid ppid pgid state start session" of one or of all processes; no session without /proc
 * leads pid job   its arguments are those of the job's leader (or older wrapper)
 * is pid start job    the leader is there, maybe as a zombie; sets st, and its session sd
 * live pid start job  the same, and it is no zombie
 * job word        sets id, p (number), s (start time), j (file prefix) and N (" number number ", its descendants)
 * marked pid      it carries the mark of the job set by `job`; never without /proc
 * writes pid      it writes to that job's output; never without /proc
 * runs            that job runs
 */
const LIB = `
table() {
  local d s f r l
  if [ -r /proc/self/stat ]; then
    set +f
    [ $# -gt 0 ] || set -- /proc/[0-9]*
    for d; do
      d=\${d#/proc/} s=
      IFS= read -r -d "" s < "/proc/$d/stat"
      [ -n "$s" ] || continue
      s=\${s##*) }
      f=($s)
      echo "$d \${f[1]} \${f[2]} \${f[0]} \${f[19]} \${f[3]}"
    done
  else
    if [ $# -gt 0 ]; then set -- -p "$1"; else set -- -ax; fi
    LC_ALL=C TZ=UTC0 ps "$@" -o pid= -o ppid= -o pgid= -o stat= -o lstart= |
      while read -r d s f r l; do echo "$d $s $f $r \${l//[ :]/_}"; done
  fi
} 2>/dev/null
leads() {
  local a
  if [ -r "/proc/$1/cmdline" ]; then
    while IFS= read -r -d "" a; do
      case $a in "$2"|*"> /tmp/$2_exit)"*) return 0;; esac
    done < "/proc/$1/cmdline"
    return 1
  fi
  case " $(ps -ww -o command= -p "$1") " in *" $2 "*|*"> /tmp/$2_exit)"*) return 0;; esac
  return 1
} 2>/dev/null
is() {
  st= sd=
  [ "$1" -gt 1 ] 2>/dev/null || return 1
  set -- "$1" "$2" "$3" $(table "$1")
  [ -n "$8" ] || return 1
  st=$7 sd=$9
  [ "$2" = "$8" ] || leads "$1" "$3"
}
live() {
  is "$@" || return 1
  case $st in [ZXx]*) return 1;; esac
}
job() {
  id=\${1%%:*} s=\${1#*:} N=
  p=\${s%%:*} s=\${s#*:} j=/tmp/$id
  case $s in *:*) N=" \${s#*:} " N=\${N//,/ } s=\${s%%:*};; esac
  [ -n "$p" ] || read -r p s < "\${j}_pid"
  case $p in 0*|1|*[!0-9]*) p= s=;; esac
} 2>/dev/null
nap() { sleep 0.1 || sleep 1; } 2>/dev/null
marked() {
  local a
  while IFS= read -r -d "" a; do
    [ "$a" = "${JOB_MARK}=$id" ] && return 0
  done < "/proc/$1/environ"
  return 1
} 2>/dev/null
writes() {
  [ "/proc/$1/fd/1" -ef "\${j}_out" ] || [ "/proc/$1/fd/2" -ef "\${j}_err" ]
}
runs() {
  local a b c d e
  [ -n "$p" ] && [ ! -s "\${j}_exit" ] || return 1
  live "$p" "$s" "$id" && return 0
  while read -r a b c d e; do
    case $d in [ZXx]*) continue;; esac
    if [ -n "$s" ]; then [ "$c" = "$p" ] && marked "$a"; else writes "$a"; fi && return 0
  done < <(table)
  return 1
}
`;

/**
 * Arguments: job id, command. Its own arguments are how `leads` knows it.
 *
 * `others`: something else lives in its group. Its own children do not count, they
 * are what `table` needs. The one found (m) is all it looks at until that is gone.
 */
const LEADER = `${LIB}
others() {
  local a b c d e own=" $$ "
  while read -r a b c d e; do
    case $own in *" $a "*) continue;; *" $b "*) own="$own$a "; continue;; esac
    case $d in [ZXx]*) continue;; esac
    [ "$c" = $$ ] && m=$a && return 0
  done < <(table $m)
  [ -n "$m" ] && m= && others
}
job "$1::"
trap : TERM INT HUP QUIT USR1 USR2
f=($(table $$))
[ "\${f[2]}" = $$ ] && s=\${f[4]} || s=
echo $$ $s > "\${j}_pid.new" && mv -f "\${j}_pid.new" "\${j}_pid" || exit 1
if [ -e "\${j}_cancel" ]; then
  c=143
else
  export ${JOB_MARK}=$id
  nohup bash -c "$2" > "\${j}_out" 2> "\${j}_err"
  c=$?
fi
trap "" TERM INT HUP QUIT USR1 USR2
i=0 m=
while [ -n "$s" ] && others; do
  if [ $((i++)) -lt 10 ]; then nap; else sleep 1; fi
done
echo $c > "\${j}_exit.new" && mv -f "\${j}_exit.new" "\${j}_exit"
`;

/**
 * Arguments: leader script, job id, command. Prints what the leader wrote about
 * itself. A second run of the same start (a dropped SSH connection sends it
 * again) finds that file and starts nothing.
 *
 * `set -m` first: without job control bash makes a background process ignore
 * INT and QUIT for good. The leader must hold none of the channel's descriptors,
 * or the call lasts as long as the job.
 */
const LAUNCHER = `
j=/tmp/$2
if [ ! -s "\${j}_pid" ]; then
  : > "\${j}_out" || exit 1
  set -m
  if command -v setsid >/dev/null 2>&1; then
    exec setsid bash -c "$1" redbtn-job "$2" "$3"
  elif perl -MPOSIX -e 1 2>/dev/null; then
    exec perl -MPOSIX -e 'fork and exit; setsid; exec @ARGV' bash -c "$1" redbtn-job "$2" "$3"
  else
    exec bash -c "$1" redbtn-job "$2" "$3"
  fi </dev/null >/dev/null 2>&1 &
  set +m
  for ((i = 0; i < 200; i++)); do
    [ -s "\${j}_pid" ] && break
    sleep 0.05 2>/dev/null || sleep 1
  done
  if [ ! -s "\${j}_pid" ]; then
    : > "\${j}_cancel"
    [ -s "\${j}_pid" ] || { echo "the job did not start within 10 s" >&2; exit 1; }
  fi
fi
cat "\${j}_pid"
`;

export function startCommand(jobId: string, command: string): string {
  if (!isJobId(jobId)) throw new Error(`Not a job id: ${JSON.stringify(jobId)}`);
  return bash(LAUNCHER, 'redbtn-start', LEADER, jobId, command);
}

/** Process number and start time of the leader. No start time: it got no group of its own. */
export function parseStart(stdout: string): { pid: number; startTime?: string } | null {
  const m = /^(\d+)(?: (\w+))?$/.exec(stdout.trim());
  const pid = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(pid) && pid > 1 ? { pid, ...(m![2] ? { startTime: m![2] } : {}) } : null;
}

/** Shell that prints 1 or 0 for the job set by `job`: it runs. Read the exit code AFTER it. */
export const JOB_LIVES = '{ runs && echo 1 || echo 0; }';

/** Run `body` with the functions above and the job's variables set. */
export function jobCommand(job: JobAddress, body: string): string {
  return bash(`${LIB}job "$1"\n${body}`, 'redbtn-jobs', word(job));
}

export function statesCommand(jobs: JobAddress[]): string {
  return bash(`${LIB}
for a; do
  job "$a"
  r=$(${JOB_LIVES}) e=NONE
  [ ! -s "\${j}_exit" ] || e=$(cat "\${j}_exit")
  echo "JOB $id $r $e"
done
echo END`, 'redbtn-jobs', ...jobs.map(word));
}

/** Null when the answer is not complete: then it says nothing about any job. */
export function parseStates(stdout: string): Map<string, JobState> | null {
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.pop() !== 'END') return null;
  const states = new Map<string, JobState>();
  for (const line of lines) {
    const m = /^JOB (\S+) ([01]) (NONE|\d+)$/.exec(line);
    if (m) states.set(m[1], { isRunning: m[2] === '1' && m[3] === 'NONE', exitCode: m[3] === 'NONE' ? null : Number(m[3]) });
  }
  return states;
}

/**
 * Arguments: seconds until KILL ('' = only deliver the signal), signal, jobs.
 *
 * E is set for `everything`. Signal 0 is no signal: it only looks, and what it finds is
 * what a `cmd_` has running (its `descendants`).
 *
 * All jobs share the rounds, so fifty take no longer than one. Per job (index n):
 *   K  what is to end, " pid:start pid:start "    B  the same at the start
 *   L  what is left alone, in the same form       J  the job's session
 *   O  the group is the job's    W  it was running    X  KILL was sent
 *   Z  it had ended before
 *
 * `<id>_cancel` is written before the number is looked up, and the leader looks
 * for it after it wrote its number: a job that is just being started is either
 * found here or does not run its command.
 *
 * An older wrapper is left out until KILL: it writes the exit code and ends by
 * itself once the command is gone. Where that wrapper has been killed already,
 * the command is found by the output file it writes to.
 *
 * `cmd_` is a `run_command` outside a lane: no leader, it is found by its mark. The
 * session of its shell is that of all commands of an older connector, so also of this
 * script (H). A newer one gives every command a session. While the command runs, its
 * shell is the first of the marked session leaders whose parent is the connector (C).
 * Without a session for every command (H does not lead this script) there is no such shell
 * and no C: a daemon would pass for one where the connector is a service, since the
 * parent of both is then process 1.
 * Later ones can be daemons, where the connector gets all orphans. Once the connector
 * has killed the shell's group, N still has the shell. Where nobody looked in time, its
 * session is one without its leader's group; a daemon lives in its own.
 *
 * T  every process: number, parent, group, start time, session.
 * V  the sessions in which the group of their leader lives.
 * M  the marks of every process, by its number. `grep` looks at all of them at
 *    once; only the few it finds are read here. After T, whose start times are
 *    checked again before a signal: so a number used again is never hit.
 */
const END = `${LIB}
G=$1 S=$2
shift 2
A=("$@") K=() B=() O=() W=() X=() Z=() L=() J=()
f=($(table $$)) H=\${f[5]:-none}
C=
grep -aqs redbtn-jobs "/proc/$H/cmdline" && f=($(table "$H")) C=\${f[1]}
snap() {
  local f a i
  T=($(table | while read -r a b c d e f; do
    case $d in ([ZXx]*) continue;; esac
    [ "$a" -gt 1 ] && [ "$a" != $$ ] && echo "$a $b $c $e \${f:-0}"
  done))
  V=" "
  for ((i = 0; i < \${#T[@]}; i += 5)); do [ "\${T[i+2]}" != "\${T[i+4]}" ] || V="$V\${T[i+4]} "; done
  M=()
  for f in $(set +f; grep -ls "${JOB_MARK}=" /proc/[0-9]*/environ); do
    while IFS= read -r -d "" a; do
      case $a in ${JOB_MARK}=*) a=\${a#*=} f=\${f//[!0-9]/}; M[f]="\${M[f]} $a ";; esac
    done < "$f"
  done 2>/dev/null
}
name() {
  c=
  read -r c < "/proc/$1/comm" || c=$(ps -o comm= -p "$1")
  echo "\${c:-?}"
} 2>/dev/null
# Its session $1 is one of the job's.
ours() {
  [ "$1" = "\${J[n]}" ] || [ "$1" = "$H" ] || [[ $N == *" $1 "* ]] ||
    { [[ $id == cmd_* ]] && [ "$G" ] && [ -z "$N" ] && [[ $V != *" $1 "* ]]; }
}
# Adds to R what descends from it, and what of Y is in the session of one of them.
grow() {
  local i r=1
  while [ $r = 1 ]; do
    r=0
    for ((i = 0; i < \${#T[@]}; i += 5)); do
      [[ $R != *" \${T[i]}:"* ]] || continue
      [[ $R == *" \${T[i+1]}:"* ]] || [[ $Y == *" \${T[i]}:"* && $R == *" \${T[i+4]}:"* ]] || continue
      R="$R\${T[i]}:\${T[i+3]} " r=1
    done
  done
}
gather() {
  local i q g k R=" " Y=" " away
  O[n]= J[n]=
  if is "$p" "$s" "$id"; then
    O[n]=1 J[n]=$sd
  elif [ -n "$s" ]; then
    J[n]=$p
    [ -n "$st" ] || for ((i = 0; i < \${#T[@]}; i += 5)); do
      [ "\${T[i+2]}" = "$p" ] && marked "\${T[i]}" && O[n]=1 && break
    done
  fi
  # Its number is not known, or a wrong one was written down.
  [ "\${O[n]}" ] || for ((i = 0; i < \${#T[@]}; i += 5)); do
    q=\${T[i]} k=\${T[i+3]}
    [ "$q" = "\${T[i+4]}" ] && [[ "\${M[q]}" == *" $id "* ]] || continue
    if [[ $id == job_* ]]; then leads "$q" "$id" && J[n]=$q
    elif [ -z "$G" ] && [ "\${T[i+1]}" = "$C" ] && { [ -z "$g" ] || [ "$k" -lt "$g" ] || { [ "$k" = "$g" ] && [ "$q" -lt "\${J[n]}" ]; }; }; then J[n]=$q g=$k
    fi
  done
  for ((i = 0; i < \${#T[@]}; i += 5)); do
    q=\${T[i]} g=\${T[i+2]} k="$q:\${T[i+3]}"
    if [[ "\${K[n]}" == *" $k "* ]]; then :
    elif [ "\${O[n]}" ] && [ "$q" = "$p" ]; then :
    elif [ "\${O[n]}" ] && [ -n "$s" ] && [ "$g" = "$p" ]; then :
    elif [ -n "$p" ] && [ -z "$s" ] && writes "$q"; then :
    elif [[ "\${M[q]}" != *" $id "* ]]; then continue
    elif [ -z "$G" ] && [[ $id == job_* ]]; then Y="$Y$k "; continue
    elif [ "$E" ] || [[ $N == *" $q "* ]] || ours "\${T[i+4]}"; then :
    else Y="$Y$k "; continue
    fi
    R="$R$k "
  done
  away=$Y
  [ "$G" ] || [[ $id == cmd_* ]] || Y=" "
  grow
  K[n]=$R R=$away Y=" " L[n]=" "
  [ "$R" = " " ] || grow
  if [ "\${Z[n]}" ]; then R="\${K[n]}$R" K[n]=" "; fi
  for k in $R; do
    [[ "\${K[n]}\${L[n]}" == *" $k "* || $k == "$p:"* ]] || L[n]="\${L[n]}$k "
  done
}
# Process $1 carries the mark, has only started since the last look, and is to end too.
late() {
  local f
  [[ "\${K[n]}\${L[n]}" != *" $1:"* ]] || return 1
  f=($(table "$1"))
  case \${f[3]} in ""|[ZXx]*) return 1;; esac
  [ "$E" ] || [ "\${f[5]}" = "\${J[n]}" ] || [ "\${f[5]}" = "$H" ] || [[ "\${K[n]}" == *" \${f[1]}:"* || "\${K[n]}" == *" \${f[5]}:"* ]]
}
each() {
  for ((n = 0; n < \${#A[@]}; n++)); do
    job "\${A[n]}"
    "$@"
  done
}
look() {
  local q
  gather
  [ "\${K[n]}" = " " ] || any=1
  # Started while this look was going on.
  [ "$G" ] && [ -z "\${Z[n]}" ] && for q in "\${!M[@]}"; do
    [[ "\${M[q]}" == *" $id "* ]] && late "$q" && any=1
  done
}
all() {
  any=
  snap
  each look
}
begin() {
  local cut=
  [ ! -e "\${j}_cancel" ] || cut=1
  if [ "$G" ] && [[ $id == job_* ]] && [ ! -s "\${j}_exit" ]; then
    : > "\${j}_cancel"
    job "\${A[n]}"
  fi
  Z[n]= W[n]=0
  if [ -s "\${j}_exit" ] && [ -z "$cut" ]; then
    Z[n]=1
    rm -f "\${j}_cancel"
  fi
  runs && W[n]=1
}
hit() {
  local k q o=
  [ "\${K[n]}" != " " ] || return
  [ "$1" != KILL ] || X[n]=1
  if [ "\${O[n]}" ] && [ -n "$s" ]; then
    o=1
    kill -$1 -- "-$p"
  fi
  for k in \${K[n]}; do
    q=\${k%%:*}
    set -- "$1" $(table "$q")
    [ "$6" = "\${k#*:}" ] || continue
    [ "$o" ] && [ "$4" = "$p" ] && continue
    [ "$1" = KILL ] || [ "$q" != "$p" ] || continue
    kill -$1 "$q"
  done
} 2>/dev/null
tell() {
  local k q i f w e=NONE
  if [ "\${K[n]}" = " " ] && [ -n "$p" ]; then
    [ "\${X[n]}" ] && [ "\${W[n]}" = 1 ] && [ ! -s "\${j}_exit" ] && echo 137 > "\${j}_exit.new" && mv -f "\${j}_exit.new" "\${j}_exit"
    rm -f "\${j}_cancel"
  fi
  [ ! -s "\${j}_exit" ] || e=$(cat "\${j}_exit")
  live "$p" "$s" "$id" && k=1 || k=0
  echo "JOB $id $k $e \${W[n]} \${p:-0}"
  for k in \${B[n]}; do
    [[ "\${K[n]}" == *" $k "* ]] || echo "GONE $id \${k%%:*}"
  done
  for k in \${K[n]}; do echo "LEFT $id \${k%%:*} $(name "\${k%%:*}")"; done
  if [ -z "\${O[n]}" ] && [ -n "$s" ] && ! is "$p" "$s" "$id" && [ -z "$st" ]; then
    for ((i = 0; i < \${#T[@]}; i += 5)); do
      [ "\${T[i+2]}" = "$p" ] && echo "UNSURE $id \${T[i]} $(name "\${T[i]}")"
    done
  fi
  w=AWAY
  [ -z "\${Z[n]}" ] || w=OVER
  for k in \${L[n]}; do
    q=\${k%%:*} f=($(table "\${k%%:*}"))
    case \${f[3]} in ""|[ZXx]*) continue;; esac
    [ "\${f[4]}" != "\${k#*:}" ] || echo "$w $id $q $(name "$q")"
  done
  for q in $(set +f; grep -ls "${JOB_MARK}=$id" /proc/[0-9]*/environ 2>/dev/null); do
    q=\${q#/proc/} q=\${q%/environ}
    [[ "\${K[n]}\${L[n]}" == *" $q:"* ]] || ! marked "$q" && continue
    k=($(table "$q"))
    case \${k[3]} in ""|[ZXx]*) continue;; esac
    # It has only started since the last look.
    if [ -z "\${Z[n]}" ] && { { [ "$G" ] && late "$q"; } || { [ -n "$s" ] && [ "\${k[2]}" = "$p" ]; }; }; then echo "LEFT $id $q $(name "$q")"
    else echo "$w $id $q $(name "$q")"
    fi
  done
}
set -f
each begin
all
B=("\${K[@]}")
if [ "$any" ] && [ "$S" != 0 ]; then
  each hit "$S"
  if [ "$G" ]; then
    e=$((SECONDS + G))
    while all; [ "$any" ] && [ $SECONDS -lt $e ]; do nap; done
    e=$((SECONDS + 3))
    while [ "$any" ] && [ $SECONDS -lt $e ]; do
      each hit KILL
      nap
      all
    done
  else
    nap
    all
  fi
fi
each tell
echo END
`;

/** End the jobs, or with `killAfterSeconds: null` only deliver the signal. `everything`: independent processes too. */
export function endCommand(jobs: JobAddress[], signal: string, killAfterSeconds: number | null, everything = false): string {
  if (!/^[A-Z0-9]+$/.test(signal)) throw new Error(`Not a signal: ${signal}`);
  return bash(`E=${everything ? 1 : ''}${END}`, 'redbtn-jobs', killAfterSeconds === null ? '' : String(killAfterSeconds), signal, ...jobs.map(word));
}

/** Null when the answer is not complete: then it says nothing about any job. */
export function parseEnd(stdout: string): Map<string, JobEnd> | null {
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.pop() !== 'END') return null;
  const ends = new Map<string, JobEnd>();
  for (const line of lines) {
    const head = /^JOB (\S+) ([01]) (NONE|\d+) ([01]) (\d+)$/.exec(line);
    if (head) {
      ends.set(head[1], {
        isRunning: head[2] === '1' && head[3] === 'NONE',
        exitCode: head[3] === 'NONE' ? null : Number(head[3]),
        wasRunning: head[4] === '1',
        started: head[5] !== '0',
        ended: [], remaining: [], leftAlone: [],
      });
      continue;
    }
    const m = /^(GONE|LEFT|AWAY|OVER|UNSURE) (\S+) (\d+) ?(.*)$/.exec(line);
    const end = m && ends.get(m[2]);
    if (!m || !end) continue;
    const process = { pid: Number(m[3]), command: m[4] };
    if (m[1] === 'GONE') end.ended.push(process.pid);
    else if (m[1] === 'LEFT') end.remaining.push(process);
    else end.leftAlone.push({ ...process, reason: m[1] === 'AWAY' ? 'left the group' : m[1] === 'OVER' ? 'the job had ended' : 'not provably of this job' });
  }
  return ends;
}
