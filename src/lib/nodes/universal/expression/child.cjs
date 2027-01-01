/* global process, module, Buffer, setImmediate */
'use strict';
// The worker passes this fixed program to node -e. No request data enters argv.
const vm = process.getBuiltinModule('node:vm');
const fs = process.getBuiltinModule('node:fs');
const { isPromise, isDate } = process.getBuiltinModule('node:util').types;
const once = process.argv[2] === 'once';
const limit = 64 * 1024 * 1024;
try { process.dlopen(module, process.argv[1]); }
catch { process.exit(125); }
if (!once) fs.writeSync(3, Buffer.from([1]));
process.permission.drop?.('addons');
process.on('unhandledRejection', () => {});

function transfer(buffer, operation) {
    const fd = once ? (operation === fs.readSync ? 0 : 1) : 3;
    for (let offset = 0; offset < buffer.length;) {
        const count = operation(fd, buffer, offset, buffer.length - offset);
        if (!count) process.exit(0);
        offset += count;
    }
}

function evaluate({ code, json, timeout }) {
    const context = vm.createContext(Object.assign(Object.create(null), { __scope_json__: json }), {
        codeGeneration: { strings: false, wasm: false },
        microtaskMode: 'afterEvaluate',
    });
    vm.runInContext(
        '"use strict";globalThis.__s=JSON.parse(globalThis.__scope_json__);globalThis.__scope_json__=undefined;',
        context, { timeout: 250 + Math.ceil(json.length / 1e6) * 100 },
    );
    const result = vm.runInContext(code, context, { timeout });
    if (typeof result === 'function' || typeof result === 'symbol' || isPromise(result)) {
        throw Error('Expected a data value');
    }
    // Preserve undefined fields and non-finite numbers, even inside arrays.
    // Escape the prefix on ordinary strings so no data can impersonate a tag.
    let encoded = false;
    const payload = JSON.stringify(result, function (key, v) {
        // JSON.stringify calls Date.toJSON before the replacer. Recover the
        // original data value without invoking a getter a second time.
        const original = Object.getOwnPropertyDescriptor(this, key)?.value;
        if (isDate(original)) {
            encoded = true;
            return '\0d' + Date.prototype.getTime.call(original);
        }
        if (typeof v === 'bigint') {
            encoded = true;
            return '\0b' + v;
        }
        if (v === undefined) {
            encoded = true;
            return '\0u';
        }
        if (typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0))) {
            encoded = true;
            return '\0' + (Object.is(v, -0) ? '-0' : String(v));
        }
        if (typeof v === 'string' && v.startsWith('\0')) {
            encoded = true;
            return '\0' + v;
        }
        return v;
    });
    if (payload === undefined) throw Error('Expected a data value');
    return '{"encoded":' + encoded + ',"value":' + payload + '}';
}

function run(input) {
    const before = process.threadCpuUsage();
    try {
        return evaluate(input);
    } catch (error) {
        // Keep the original one retry for a starved timeout.
        const used = process.threadCpuUsage(before);
        if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' &&
            (used.user + used.system) / 1000 < input.timeout / 2) {
            return evaluate({ ...input, timeout: Math.max(input.timeout, 2000) });
        }
        throw error;
    }
}

function next() {
    const header = Buffer.alloc(4);
    transfer(header, fs.readSync);
    const size = header.readUInt32BE();
    if (size > limit) process.exit(1);
    const frame = Buffer.alloc(size);
    transfer(frame, fs.readSync);
    let output;
    try {
        output = Buffer.from(run(JSON.parse(frame.toString())));
        if (output.length > limit) throw Error('Expression output exceeds limit');
    } catch (error) {
        output = Buffer.from(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
    header.writeUInt32BE(output.length);
    transfer(header, fs.writeSync);
    transfer(output, fs.writeSync);
    if (!once) setImmediate(next);
}
next();
