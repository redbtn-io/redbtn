/**
 * Bounded collection of a CLI child's output.
 *
 * A step may run for days, so how much a child writes in total is never a
 * reason to end it. Output is handled one line at a time and only bounded
 * pieces of it are kept. A single oversized line is shortened, not dropped:
 * its long JSON strings lose their middle, so the event still parses and every
 * check on its structure (forbidden items included) still sees it.
 */
import type { Readable } from 'stream';

/** A stdout line longer than this is shortened while it is being read. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** Tail of answer / streamed text an executor keeps. */
export const MAX_REPORT_CHARS = MAX_LINE_CHARS;
/** One error message. */
export const MAX_ERROR_CHARS = 8 * 1024;
/** One session / thread / request / message id. */
export const MAX_ID_CHARS = 256;
/** Text waiting to be published before the child's stdout is paused. */
export const MAX_PUBLISH_BACKLOG_CHARS = 4 * 1024 * 1024;

/** A copy that does not keep the (possibly huge) source string alive. */
function detach(text: string): string {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

/** The last `max` characters. */
export function clipTail(text: string, max: number): string {
  return text.length <= max ? text : detach(text.slice(-max));
}

/** Beginning and end of `text`, for messages where both matter. */
export function clipMiddle(text: string, max: number = MAX_ERROR_CHARS): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return detach(`${text.slice(0, half)} ...[shortened]... ${text.slice(-half)}`);
}

export function appendTail(acc: string, add: string, max: number = MAX_REPORT_CHARS): string {
  const out = acc + add;
  return out.length <= max ? out : out.slice(-max);
}

// ── shortening one oversized JSON line ──────────────────────────────────────

const STRING_HEAD = 64 * 1024;
const STRING_TAIL = 512 * 1024;
/** Once this much is kept, strings get short and further list members go. */
const SOFT_CAP = 4 * 1024 * 1024;
const SHORT_STRING = 256;
const MAX_DEPTH = 32;
const MAX_MEMBERS_AFTER_CAP = 256;
const MAX_PRIMITIVE = 512;

/**
 * Rewrites JSON fed in pieces so that it stays small and stays valid. Escape
 * sequences are kept or removed whole. Input that is not a JSON object keeps
 * only its beginning.
 */
class JsonShortener {
  private out = '';
  private stack: Array<{ object: boolean; members: number }> = [];
  /** Nesting depth inside a part that is being removed; -1 when not removing. */
  private skip = -1;
  /** True when `skip` removes the rest of a container (its close is kept). */
  private skipRest = false;
  private inString = false;
  private escape = '';
  private head = '';
  private prev = '';
  private current = '';
  private dropped = 0;
  private headMax = STRING_HEAD;
  private tailMax = STRING_TAIL;
  private primitive = 0;
  private json: boolean | null = null;

  push(piece: string): void {
    if (this.json === null) {
      const first = piece.trimStart()[0];
      if (first) this.json = first === '{';
    }
    if (this.json === false) {
      if (this.out.length < SHORT_STRING) this.out += piece.slice(0, SHORT_STRING - this.out.length);
      return;
    }
    const special = /["\\]/g;
    let i = 0;
    while (i < piece.length) {
      if (this.escape) {
        this.escape += piece[i++];
        if (this.escape.length >= (this.escape[1] === 'u' ? 6 : 2)) {
          this.addToString(this.escape, false);
          this.escape = '';
        }
      } else if (this.inString) {
        special.lastIndex = i;
        const found = special.exec(piece);
        const end = found ? found.index : piece.length;
        if (end > i) this.addToString(piece.slice(i, end), true);
        i = end + 1;
        if (!found) break;
        if (found[0] === '\\') this.escape = '\\';
        else this.endString();
      } else {
        this.structural(piece[i++]);
      }
    }
  }

  finish(): string {
    return this.out;
  }

  private addToString(text: string, plain: boolean): void {
    if (this.skip >= 0) return;
    if (this.head.length < this.headMax) {
      const room = plain ? this.headMax - this.head.length : text.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
      if (!text) return;
    }
    if (plain && text.length > this.tailMax) {
      this.dropped += this.prev.length + this.current.length + text.length - this.tailMax;
      this.prev = '';
      this.current = '';
      text = this.tailMax ? text.slice(-this.tailMax) : '';
    }
    this.current += text;
    if (this.current.length >= this.tailMax) {
      this.dropped += this.prev.length;
      this.prev = this.current;
      this.current = '';
    }
  }

  private endString(): void {
    this.inString = false;
    if (this.skip >= 0) return;
    const marker = this.dropped > 0 ? ` ...[${this.dropped} characters shortened]... ` : '';
    this.out += `${this.head}${marker}${this.prev}${this.current}"`;
    this.head = this.prev = this.current = '';
  }

  private structural(c: string): void {
    if (c === '"') {
      this.inString = true;
      this.primitive = 0;
      this.dropped = 0;
      const full = this.out.length < SOFT_CAP;
      this.headMax = full ? STRING_HEAD : SHORT_STRING;
      this.tailMax = full ? STRING_TAIL : 0;
      if (this.skip < 0) this.out += '"';
      return;
    }
    const open = c === '{' || c === '[';
    const close = c === '}' || c === ']';
    if (this.skip >= 0) {
      if (open) this.skip++;
      else if (close) {
        if (this.skip > 0) this.skip--;
        else if (this.skipRest) {
          this.skip = -1;
          this.stack.pop();
          this.out += c;
        }
        // A removed value ends when its own bracket closes.
        if (this.skip === 0 && !this.skipRest) this.skip = -1;
      }
      return;
    }
    if (c === ' ' || c === '\t' || c === '\r') return;
    if (open) {
      this.primitive = 0;
      if (this.stack.length >= MAX_DEPTH) {
        this.out += 'null';
        this.skip = 1;
        this.skipRest = false;
        return;
      }
      this.stack.push({ object: c === '{', members: 1 });
    } else if (close) {
      this.primitive = 0;
      this.stack.pop();
    } else if (c === ',') {
      this.primitive = 0;
      const container = this.stack[this.stack.length - 1];
      if (container && this.out.length >= SOFT_CAP) {
        // The event and its item (two object levels) keep their keys.
        const outer = container.object && this.stack.length <= 2;
        if (!outer || container.members >= MAX_MEMBERS_AFTER_CAP) {
          this.skip = 0;
          this.skipRest = true;
          return;
        }
      }
      if (container) container.members++;
    } else if (c !== ':' && ++this.primitive > MAX_PRIMITIVE) {
      return;
    }
    this.out += c;
  }
}

export function shortenJsonLine(line: string): string {
  const shortener = new JsonShortener();
  shortener.push(line);
  return shortener.finish();
}

// ── lines ───────────────────────────────────────────────────────────────────

/** Splits decoded stdout into lines without ever holding an unbounded one. */
export function createLineReader(
  onLine: (line: string, shortened: boolean) => void,
  maxLineChars: number = MAX_LINE_CHARS,
): { push: (chunk: string) => void; end: () => void } {
  let parts: string[] = [];
  let length = 0;
  let shortener: JsonShortener | null = null;

  const add = (part: string): void => {
    if (!part) return;
    if (!shortener && length + part.length <= maxLineChars) {
      parts.push(part);
      length += part.length;
      if (parts.length > 1024) parts = [parts.join('')];
      return;
    }
    if (!shortener) {
      shortener = new JsonShortener();
      for (const earlier of parts) shortener.push(earlier);
      parts = [];
      length = 0;
    }
    shortener.push(part);
  };

  const flush = (): void => {
    const shortened = shortener !== null;
    const line = shortener ? shortener.finish() : parts.join('');
    parts = [];
    length = 0;
    shortener = null;
    if (line) onLine(line, shortened);
  };

  return {
    push(chunk) {
      let start = 0;
      for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
        add(chunk.slice(start, nl));
        flush();
        start = nl + 1;
      }
      add(chunk.slice(start));
    },
    end: flush,
  };
}

// ── publishing ──────────────────────────────────────────────────────────────

export interface PublishQueue {
  push: (chars: number, publish: () => unknown) => void;
  /** Stop holding the child back (it is being killed and must be drained). */
  release: () => void;
  done: () => Promise<void>;
}

/**
 * One serial publish chain. While too much text waits in it, `source` is
 * paused, so a slow publisher slows the child down instead of filling memory.
 */
export function createPublishQueue(
  source: Readable | null,
  onError: (error: unknown) => void,
  maxBacklogChars: number = MAX_PUBLISH_BACKLOG_CHARS,
): PublishQueue {
  let chain: Promise<void> = Promise.resolve();
  let backlog = 0;
  let released = false;
  return {
    push(chars, publish) {
      const cost = chars + 256;
      backlog += cost;
      if (!released && backlog > maxBacklogChars) source?.pause();
      chain = chain.then(async () => {
        try {
          await publish();
        } catch (err) {
          onError(err);
        }
        backlog -= cost;
        if (source?.isPaused() && backlog <= maxBacklogChars / 2) source.resume();
      });
    },
    release() {
      released = true;
      if (source?.isPaused()) source.resume();
    },
    done: () => chain,
  };
}
