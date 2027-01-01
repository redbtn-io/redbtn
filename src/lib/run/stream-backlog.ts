/** Stream producers await each chunk. Let small writes overlap but apply
 * backpressure before a slow downstream can retain an entire transcript. */
export class StreamBacklog {
  private readonly pending = new Set<Promise<void>>();
  private units = 0;

  async track(write: Promise<void>, text: string): Promise<void> {
    const size = text.length;
    const done = write.finally(() => {
      this.pending.delete(done);
      this.units -= size;
    });
    this.pending.add(done);
    this.units += size;
    if (this.pending.size >= 32 || this.units >= 1024 * 1024) {
      await Promise.all(this.pending);
    }
  }
}

// UTF-16 code units. Discard in batches to avoid copying megabytes on
// every token. Copy the retained slice so V8 can release the backing text.
const MAX_UNITS = 16 * 1024 * 1024;
export function appendReport(previous: string, chunk: string): string {
  if (previous.length + chunk.length <= MAX_UNITS) return previous + chunk;
  const tail = (previous + chunk).slice(-MAX_UNITS / 2);
  const start = /^[\uDC00-\uDFFF]/.test(tail) ? 1 : 0;
  return '[earlier output omitted]\n' + Buffer.from(tail.slice(start), 'utf16le').toString('utf16le');
}
