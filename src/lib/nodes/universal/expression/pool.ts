import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { Socket } from 'node:net';
import { activeRunContext } from '../../../run/private-desktops';

const MAX_BYTES = 64 * 1024 * 1024;
const delay = new Int32Array(new SharedArrayBuffer(4));
const pool = new Map<object, Slot>();
let program: string | undefined;

interface Slot {
    child: ChildProcess;
    pipe: Socket;
    fd: number;
    cwd?: string;
    idle?: NodeJS.Timeout;
}

function close(owner: object, slot: Slot): void {
    if (pool.get(owner) === slot) pool.delete(owner);
    clearTimeout(slot.idle);
    slot.pipe.destroy();
    slot.child.kill('SIGKILL');
    if (slot.cwd) fs.rmdir(slot.cwd, () => {});
}

function acquire(owner: object): Slot {
    const previous = pool.get(owner);
    if (previous) {
        pool.delete(owner);
        clearTimeout(previous.idle);
        return previous;
    }
    if (pool.size >= 2) {
        const [key, oldest] = pool.entries().next().value!;
        close(key, oldest);
    }
    program ??= fs.readFileSync(path.join(__dirname, 'child.cjs'), 'utf8');
    const filter = path.resolve(__dirname, '../../../../..', 'dist/lib/nodes/universal/expression/filter.node');
    const cwd = fs.mkdtempSync(path.join(tmpdir(), 'red-expression-'));
    let child: ChildProcess;
    try {
        child = spawn(process.execPath, [
            '--permission', '--allow-addons', '--allow-fs-read=' + filter,
            '--jitless', '--max-old-space-size=160', '--max-semi-space-size=4',
            '-e', program, filter,
        ], {
            env: Object.create(null), cwd,
            ...(process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {}),
            stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
        });
    } catch (error) {
        fs.rmdirSync(cwd);
        throw error;
    }

    child.on('error', () => { /* the caller sees EOF or a missing fd */ });
    child.unref();
    const pipe = child.stdio[3] as Socket;
    // This API is synchronous throughout the graph renderer. Use a dedicated
    // nonblocking pipe and an independent monotonic deadline for both directions.
    const fd = (pipe as Socket & { _handle?: { fd: number } })?._handle?.fd;
    if (fd === undefined || fd < 0) {
        fs.rmdirSync(cwd);
        pipe?.destroy();
        child.kill('SIGKILL');
        throw Error('Expression process unavailable');
    }
    pipe.on('error', () => pipe.destroy());
    pipe.unref();
    const slot = { child, pipe, fd, cwd };
    child.once('exit', () => {
        if (pool.get(owner) === slot) close(owner, slot);
    });
    return slot;
}

function transfer(fd: number, frame: Buffer, write: boolean, deadline: number): void {
    for (let offset = 0; offset < frame.length;) {
        if (performance.now() >= deadline) throw Error('Expression process timed out');
        try {
            const count = write ? fs.writeSync(fd, frame, offset, frame.length - offset)
                : fs.readSync(fd, frame, offset, frame.length - offset, null);
            if (!count) throw Error('Expression process stopped');
            offset += count;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
            Atomics.wait(delay, 0, 0, 0.1);
        }
    }
}

// A reused process belongs exclusively to one live run object. Calls outside
// a run have no trusted principal and get a single-use process.
export function runExpression(code: string, json: string, timeout: number): unknown {
    const run = activeRunContext();
    const owner = run ?? {};
    const frame = Buffer.from(JSON.stringify({ code, json, timeout }));
    if (frame.length > MAX_BYTES) throw Error('Expression input exceeds limit');
    const deadline = performance.now() + 3000 + timeout * 2 + Math.ceil(frame.length / 1e6) * 150;
    const slot = acquire(owner);
    let reply;
    try {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(frame.length);
        transfer(slot.fd, header, true, deadline);
        transfer(slot.fd, frame, true, deadline);
        transfer(slot.fd, header, false, deadline);
        const size = header.readUInt32BE();
        if (!size || size > MAX_BYTES) throw Error('Invalid expression response');
        const response = Buffer.alloc(size);
        transfer(slot.fd, response, false, deadline);
        reply = JSON.parse(response.toString());
        if (typeof reply.error === 'string') throw Error(reply.error);
        if (reply.encoded === true) reply.value = decode(reply.value);
        // Once the child has bootstrapped the filter disallows file opens.
        // Unlink the empty directory before returning it to the pool.
        if (slot.cwd) {
            fs.rmdirSync(slot.cwd);
            slot.cwd = undefined;
        }
    } catch (err) {
        close(owner, slot);
        throw err;
    }
    if (run) {
        pool.set(owner, slot);
        slot.idle = setTimeout(() => close(owner, slot), 15_000).unref();
    } else close(owner, slot);
    return reply.value;
}

// Undo the child's escaping of values without a JSON representation. No
// property path or constructor name from the response is interpreted here.
function decode(value: unknown): unknown {
    if (typeof value === 'string' && value.startsWith('\0')) {
        if (value[1] === '\0') return value.slice(1);
        if (value === '\0u') return undefined;
        return Number(value.slice(1));
    }
    if (value && typeof value === 'object') {
        const data = value as Record<string, unknown>;
        for (const key of Object.keys(data)) data[key] = decode(data[key]);
    }
    return value;
}
