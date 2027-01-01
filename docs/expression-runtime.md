# Running graph expressions

## Build and deployment

Use Node 24 on Linux. For development, `npm run build` uses the host C compiler, Node headers and Linux UAPI headers. On Alpine install build-base and linux-headers in the build stage and supply matching Node headers. The release workflow supplies Zig for `npm pack` and `npm publish`. To reproduce locally set ZIG to a Zig executable or put zig on PATH. The prepack step cross-compiles both Linux filters against musl headers. They use Node-API and resolve libc functions in the loading process, with no dependency on a glibc loader. A failed compilation stops packaging.

Deploy the entire dist tree including child.cjs, filter-x64.node and filter-arm64.node. The runtime needs no compiler or extra capabilities. Run as an ordinary user with access to a temporary directory. A root worker drops child uid and gid to 65534, which must be able to traverse the install path.

Run `node scripts/check-expression.cjs /path/to/dist` under the actual worker user and container policy on each architecture before rollout. It exercises a standalone evaluation, reuse, a large input, file and socket denial outside the VM and a simulated missing filter. Expect one diagnostic about missing isolation during this check. The host must permit unprivileged seccomp with thread synchronization. A missing, incompatible or rejected filter logs an operator error once per worker thread and fails complex calls. No graph code runs in the worker as a fallback. Display templates can still keep unresolved source text. Plain paths and supported data expressions remain available.

## Execution and limits

Plain template paths read own data properties locally. The general evaluator also handles simple data lookups locally. For common conditions and defaults, a bounded parser reads the same pruned JSON that would go to the child. It handles literals, static paths from `state` and `parameters`, optional chaining, string trimming, negation, comparisons, numeric addition and chains of one logical operator per parenthesis level. It never compiles source, invokes a method supplied by the graph or converts an object to a primitive. It retains no data between calls.

The parser accepts at most 96 tokens, 1,024 source characters and 256 Ki UTF-16 code units of JSON. Larger inputs, unsupported syntax, inherited members, object conversions and ambiguous reads go to the isolated evaluator. Complex expressions use a fresh VM context in a child with an empty environment and private working directory. Only fixed code and the filter path enter the command line. The child installs the filter before reading request data.

Reserved runtime objects and the _secrets map are omitted from expression scope. A named secret used with || is an opaque reference, resolved only when returned intact. Use direct placeholders for authorized secrets. Values already copied into ordinary graph fields are graph data. Results are data, including dates, undefined, bigints and special numbers. Functions and promises are rejected.

Each worker thread keeps two idle processes, each tied to one live run object. A third owner evicts the least recently used process. Idle processes expire after 15 seconds. Calls outside a run use one fresh process each. Evaluation blocks the worker thread. The default budget is 250 ms with one 2 s retry on CPU starvation. A separate monotonic deadline covers startup, I/O and serialization. A failed exchange discards the child and fails the call without replay. A later call starts clean. Limits include 160 MiB of V8 old generation, 1.5 GiB virtual address space per child, a 64 MiB frame in each direction, one million copied values and 256 Ki UTF-16 code units of source. Keep container and worker concurrency limits in place.

## Reproduce measurements

Build first. Unpack the trusted baseline under node_modules/.baseline so dependencies resolve. Run the following offline with checked-in fixtures only. Older baselines may evaluate source in the benchmark process. For two-core measurements, prefix both commands with `taskset -c 0,2` or select two distinct cores on the host.

```sh
node scripts/compare-expressions.cjs node_modules/.baseline/dist
node scripts/bench-expression-chat.mjs node_modules/.baseline/dist
```

The comparison uses a fixed sample scope, pins current-time reads and compares values and exception names and messages. It excludes the two probes that deliberately exhaust memory or hang serialization. The seed counts cover distinct expressions from data files and seed scripts. Local successes require zero calls to the expression process. Missing fields in the sample can cause matching errors. Static extraction cannot cover generated source or every branch. The cold samples use a new run object per call for a path, a numeric increment and an array callback.

The chat harness invokes run(), compilation, two transforms and a neuron. The model, account lookup, queue, checkpoints and Redis are in memory. Fifty independent chats start together on one event loop. Both the prompt default and response trim in this fixture can run locally. Graphs using callbacks or other arbitrary JavaScript still pay startup costs when owners alternate. Measure on target hardware before setting concurrency.
