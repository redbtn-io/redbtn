# Running graph expressions

Build with Node 24 on the target Linux architecture (x86-64 or arm64), a C compiler, Linux UAPI headers and Node headers. Run `npm run build` before testing or packaging. Deploy the complete `dist` tree including `expression/child.cjs` and `expression/filter.node`. Rebuild for each target architecture. Run the worker under an unprivileged account. A root worker starts children as uid and gid 65534, which must be able to traverse the install path and load the filter.

The host must permit unprivileged seccomp with thread synchronization. An unsupported host, missing filter or failed installation stops complex evaluation. There is no fallback to evaluating JavaScript in the worker. Check deployment with `npx vitest run tests/security/expression-process.test.ts` in the build workspace. These tests exercise socket and file denial outside the VM.

## What a call does

Plain template paths read own data properties in the worker. Complex expressions use a fresh VM context inside a child process. Only the fixed program and filter path enter the command line. A dedicated pipe carries the expression, pruned JSON data and the result. The child receives an empty environment. Reserved runtime objects and the `_secrets` map are omitted from expression scope. Use direct placeholders for authorized secret references. An expression selecting a named secret with `||` sees an opaque reference that the worker resolves only when returned intact. String operations on secret contents are unsupported. Values already copied into ordinary graph fields are graph data.

Each worker thread retains at most two idle children. Each belongs to a single run context and expires after 15 seconds of inactivity. Calls without a run context use a fresh child each time. The synchronous renderer waits for its result, including process startup on a cold call.

The default expression budget is 250 ms. A CPU-starved call may retry once with 2 seconds. The parent has a separate deadline covering startup, I/O, scope loading and result serialization. A failed exchange discards its child. Limits include a 160 MiB V8 old generation, a 1.5 GiB virtual address space per child, a 64 MiB frame in either direction, one million copied values and 256 Ki UTF-16 code units of source. Use normal worker concurrency and container memory limits as well.

The child returns data. Function and promise results are unsupported. Code that requires live references, accessors or custom prototypes must first convert those values to data.
