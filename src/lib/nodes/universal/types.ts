/**
 * Universal Node Types
 *
 * This module defines the type system for universal nodes - config-driven nodes
 * that execute 1-N steps sequentially without requiring code deployment.
 *
 * Universal nodes support step types:
 * - neuron: Execute LLM calls
 * - tool: Call MCP tools
 * - transform: Transform data (map/filter/select)
 * - conditional: Set fields based on conditions
 * - loop: Iterate over steps
 * - delay: Wait for specified time
 * - connection: Access user's external service credentials
 */

/**
 * Step types available in universal nodes
 */
export type StepType = 'neuron' | 'tool' | 'transform' | 'conditional' | 'loop' | 'delay' | 'connection' | 'graph';

/**
 * Error Handling Configuration
 *
 * Controls retry logic, fallback strategies, and error propagation behavior
 * for individual steps in universal nodes.
 */
export interface ErrorHandlingConfig {
    /**
     * Number of retry attempts after initial failure. Default: 0 (no retries).
     * A tool step whose command may have run already is not retried, unless the
     * step sets `safeToRepeat`.
     */
    retry?: number;
    /** Delay in milliseconds between retry attempts. Default: 1000ms */
    retryDelay?: number;
    /** Value to use if step fails after all retries. Only used with onError='fallback' */
    fallbackValue?: any;
    /**
     * Error handling strategy:
     * - 'throw': Throw error and stop execution (default)
     * - 'fallback': Use fallbackValue and continue
     * - 'skip': Skip this step and continue (outputField will be undefined)
     * - 'continue': Carry on with the next step; outputField holds an error
     *   marker `{ _stepError: true, error, code, stepType, attempts, at, ... }`
     *   (a plain-object fallbackValue's keys are kept under it; a primitive,
     *   null or array fallbackValue is written as-is). Neuron, tool and
     *   connection steps.
     *
     * On neuron and tool steps, 'fallback', 'skip' and 'continue' also record the error at
     * `state.data._stepErrors[<outputField>]` (see `StepErrorRecord` in
     * executors/errorHandler.ts). A later successful neuron or tool step that
     * writes the same outputField clears it.
     */
    onError?: 'throw' | 'fallback' | 'skip' | 'continue';
}

/**
 * Neuron Step - Execute an LLM call
 *
 * Use cases:
 * - Generate text (summaries, answers, explanations)
 * - Classify or analyze content
 * - Extract structured data from text
 * - Refine or optimize queries
 *
 * Template variables:
 * - Use {{state.fieldName}} to inject state values
 * - Supports nested paths: {{state.user.name}}
 */
export interface NeuronStepConfig {
    /** Overrides the graph's model-only message times. */
    messageTimes?: import('../../conversation/message-times').MessageTimes | `{{parameters.${string}}}`;
    prompts?: import('../../config/prompts').PromptOverrides;
    /**
     * Engine-internal, never read from graph config: this attempt is a lane
     * check-in after a silent attempt. The check-in is sent as its own message
     * after that attempt's transcript (lib/run/step-resume.ts).
     */
    laneCheckIn?: boolean;
    /** Which neuron (model) to use. If not specified, uses defaultNeuronId from state */
    neuronId?: string;
    /**
     * Neuron to re-run this step against when the primary fails in a way a
     * DIFFERENT neuron would plausibly survive.
     *
     * The motivating case: `neuronId` names a subscription-backed CLI neuron —
     * `claude-code` (a Claude Code child) or `agy-cli` (an Antigravity child
     * running Gemini Flash on George's subscription). A CLI is a process, so it
     * can fail to spawn, fail its startup guard, time out in the worker's slot
     * queue, or hit a subscription rate limit — none of which says anything
     * about the prompt. `fallbackNeuronId: 'sonnet-5'` re-runs the same step,
     * once, against a metered API neuron instead of failing the run.
     *
     * Trigger set (see `neuronFallback.ts` for the full rationale):
     *   - `claude-code`: spawn_failed, init_failed, rate_limited, queue_timeout,
     *     auth_401, timeout, failed (non-zero exit), error_result.
     *   - `agy-cli`: spawn_failed, rate_limited, queue_timeout, timeout, failed,
     *     error_result. NOT `agy_auth_required` — that one means a human has to
     *     redo a Google login, and hiding it behind a fallback would keep the
     *     graphs green while the subscription stopped being used at all.
     *   - `opencode`: spawn_failed, rate_limited, queue_timeout, timeout,
     *     failed, error_result. NOT auth_failed / no_host_login /
     *     free_tier_refused / tool_denied (config or security defects).
     *   - `codex-cli`: spawn_failed, rate_limited, queue_timeout,
     *     refresh_lock_timeout, timeout, failed, error_result. NOT
     *     auth_required / secret_write_failed / tool_denied / config defects.
     *   - API providers: 429, 5xx, network errors, timeouts.
     *   - NEVER: run interrupt/abort, provider 4xx, bad schemas, content
     *     refusals, or either CLI provider's config/security codes.
     *
     * Resolution precedence: this field as a literal id > this field as a
     * template (`"{{parameters.fallbackNeuronId}}"`) > the node parameter
     * `parameters.fallbackNeuronId` (which a graph sets via the graph node's
     * `config.parameters`). `null` disables the fallback outright and is NOT
     * overridable by the node parameter.
     *
     * Validated at run time: the id must resolve for the same caller and must
     * not be the primary. Exactly ONE hop — the fallback attempt runs with its
     * own fallback forced off, so chains and loops are impossible.
     */
    fallbackNeuronId?: string | null;
    /** A nonempty template overrides the first system message of an API message array. */
    systemPrompt?: string;
    /** User prompt - REQUIRED. Supports template variables like {{state.field}} */
    userPrompt: string;
    /** Temperature for LLM (0.0 = deterministic, 1.0 = creative). Default: 0.7 */
    temperature?: number;
    /** Maximum tokens in LLM response. Default: 2000 */
    maxTokens?: number;
    /** Field name to store LLM response in state. REQUIRED */
    outputField: string;
    /**
     * Whether to stream this neuron's output to the user in real-time.
     *
     * - `true`: Stream chunks to user (like ChatGPT typing effect)
     * - `false` or `undefined`: Run silently, only final result visible (internal step)
     *
     * Use Cases:
     * - Final response generation: `stream: true` (user sees progress)
     * - Internal evaluation/classification: `stream: false` (silent processing)
     * - Analysis shown to user: `stream: true` (engaging UX)
     *
     * Note: All neurons use streaming internally for 10-20% performance improvement,
     * this flag only controls whether chunks are sent to the user.
     *
     * @default false
     */
    stream?: boolean;
    /**
     * Enable multimodal content parts in the user message.
     *
     * When true (or when audioInput/imageInput is true), the executor will
     * inspect state for audio/image data and build a multimodal HumanMessage
     * before calling the LLM.
     *
     * @default false
     */
    multimodal?: boolean;
    /**
     * Accept audio data from state.data.input.audioData (base64 WAV).
     *
     * When enabled, looks for audioData + audioMimeType in state.data.input
     * and prepends a media content part to the user message before sending
     * to the model. Requires a multimodal-capable model (e.g. Gemini).
     *
     * @default false
     */
    audioInput?: boolean;
    /**
     * Accept image attachments from state.data.input.attachments or
     * state.data._trigger.metadata.attachments.
     *
     * When enabled, images found in the attachments array are appended as
     * image_url content parts to the user message.
     *
     * @default false
     */
    imageInput?: boolean;
    /**
     * Non-vision fallback ladder for image attachments. Consulted when the
     * resolved neuron is NOT vision-capable (per the vision-matrix) but the
     * user message carries image attachments. See Phase 10
     * (media-nonvision-fallback) and explanations/MEDIA-MULTIMODAL-PATCH-PLAN.md.
     *
     *   - `'ocr'`       → run OCR on each image, inject `<image_text>...</image_text>` into the prompt
     *   - `'describe'`  → invoke a system vision-fallback neuron to produce a textual description,
     *                     inject as `<image_description>...</image_description>` (default)
     *   - `'skip'`      → drop image attachments silently, proceed text-only
     *
     * @default 'describe'
     */
    imageFallback?: 'ocr' | 'describe' | 'skip';
    /**
     * Pictures of EARLIER messages, when `userPrompt` is a messages array: how
     * many go along with the text at most. When a new one passes the limit, the
     * oldest go until half of it is left (rarer, bigger steps keep the prompt
     * cache). A picture outside is one line of text. `0` switches it off. The
     * pictures of the message that started the run always go along. Only for a
     * model that sees: vision-matrix, or `capabilities.vision` on the neuron.
     * When the provider refuses the request, it is made once more without them
     * (executors/earlierPictures.ts).
     *
     * @default 10
     */
    historyImages?: number;
    /**
     * Total size of those pictures in bytes, after scaling down; same steps as
     * `historyImages`. `0` switches it off.
     *
     * @default 8000000
     */
    historyImageBytes?: number;
    /**
     * Images RETURNED BY TOOLS (view_image, screenshots). `'pass'` (default):
     * the model gets the pixels (API neurons as a vision turn; CLI neurons as
     * the MCP image block, which claude-code and agy were verified to see on
     * 2026-10-14). `'describe'`: for a model or CLI that cannot see them, each
     * image is replaced by a vision-model description (lib/media/describe-image).
     */
    toolImages?: 'pass' | 'describe';
    /**
     * Request audio output from the model.
     *
     * NOTE: Audio output requires model-level support (e.g. Gemini Live API)
     * which is not yet available in @langchain/google-genai v2.x.
     * This flag is reserved for future use — currently a no-op.
     *
     * When audio IS returned, the raw bytes are stored in state.data._audioOutput
     * as { data: base64, mimeType: string }.
     *
     * @default false
     */
    audioOutput?: boolean;
    /**
     * JSON Schema for structured output.
     *
     * When provided, uses LangChain's `.withStructuredOutput()` to force the model
     * to return a valid JSON object matching the schema. This is more reliable than
     * parsing JSON from freeform text responses.
     *
     * Supported by: OpenAI, Anthropic, Google, and most modern models.
     *
     * Use Cases:
     * - Planning/routing decisions (force valid plan structure)
     * - Classification (force specific categories)
     * - Data extraction (force specific fields)
     *
     * Example:
     * ```json
     * {
     *   "type": "object",
     *   "properties": {
     *     "decision": {"type": "string", "enum": ["search", "respond"]},
     *     "confidence": {"type": "number", "minimum": 0, "maximum": 1}
     *   },
     *   "required": ["decision", "confidence"]
     * }
     * ```
     *
     * @default undefined (freeform text response)
     */
    structuredOutput?: {
        /** JSON Schema object defining the expected structure */
        schema: Record<string, any>;
        /**
         * Method to use for structured output (optional).
         * Default: 'auto' (uses best method for the model)
         * Options: 'auto', 'function_calling', 'json_mode', 'jsonSchema'
         */
        method?: 'auto' | 'function_calling' | 'json_mode' | 'jsonSchema';
        /** Optional name for the structured output function (default: 'extract') */
        name?: string;
    };
    /** Error handling configuration for this neuron step */
    errorHandling?: ErrorHandlingConfig;
    /**
     * Tools attached to this neuron step.
     *
     * The engine resolves each tool through the existing native registry,
     * the user-supplied MCP registry, or the GraphRegistry (graph-as-tool),
     * then binds them to the LLM call using the strategy chosen by
     * `toolStrategy`.
     *
     * When non-empty AND the resolved strategy is `'native'`, the engine
     * runs an inner tool-use loop until the LLM emits a final assistant
     * message OR `maxToolIterations` is hit.
     *
     * Supported shorthand forms in the `string` variant:
     *   - `'web_search'`            — native registry lookup
     *   - `'mcp:my-server.lookup'`  — MCP registry lookup
     *   - `'graph:my-subgraph'`     — graph-as-tool dispatch
     *
     * Mutually exclusive with `structuredOutput` — combining the two is a
     * config error and the executor will throw.
     */
    tools?: ToolRef[];
    /**
     * Runtime tool list: a dot path into run state (e.g. `"data.opTools"`;
     * a leading `state.` is accepted and ignored) whose value is read when
     * the step EXECUTES.
     *
     * When that value is an array of ToolRefs (exactly the shapes `tools`
     * accepts: `'get_global_state'`, `'mcp:...'`, `'mcp:<server>.<tool>'`,
     * `'graph:...'`, `'hosted:...'`, or `{ name, source }` objects) its
     * entries are appended AFTER the literal `tools`, de-duplicated by ref
     * identity (`toolRefKey`: `'now'`, `{ name: 'now' }` and
     * `{ name: 'now', source: 'native' }` are one ref). Strings are taken
     * literally — no template rendering.
     *
     * A missing value or a non-array is ignored with a warning in the run log
     * (never an error); malformed entries inside the array are skipped the
     * same way. The merged list goes through the same resolver, capability
     * grants and (for CLI neurons: claude-code, agy-cli, copilot-sdk,
     * codex-cli, opencode) the same per-run MCP bridge as literal `tools`: the bridge
     * offers exactly the resolved merged list.
     *
     * An empty / whitespace-only string is treated as absent.
     */
    toolsFrom?: string;
    /**
     * Tool-binding strategy. Defaults to `'auto'`.
     *
     * - `'auto'`             — consult the capability matrix to pick the best
     *                           strategy for this neuron's (provider, model)
     *                           pair. Falls back to `'none'` if unknown.
     * - `'native'`           — call `model.bindTools(tools)`. Used by OpenAI,
     *                           Anthropic, Google, and tool-capable Ollama
     *                           models. Engine runs the tool-use loop.
     * - `'prompt-injection'` — inject a `<tools>` block into the system
     *                           prompt and parse `<tool_call>` from the LLM's
     *                           text output. Engine runs the tool-use loop.
     *                           NOTE: Stubbed in this PR — will throw
     *                           "not yet implemented".
     * - `'structured-output'`— existing structuredOutput path. Mutually
     *                           exclusive with `tools` — throws when combined.
     * - `'none'`             — plain LLM call, attached tools are ignored
     *                           (with a warning log).
     */
    toolStrategy?: 'auto' | 'native' | 'prompt-injection' | 'structured-output' | 'none';
    /**
     * Max iterations for the inner tool-use loop. Default: 5.
     *
     * When the LLM keeps emitting tool calls beyond this cap, the engine
     * synthesizes a final assistant message from the last tool result and
     * exits the loop.
     */
    maxToolIterations?: number;
    /**
     * With `stream: true` and tools attached, show the answer while the model
     * writes it. Without this the whole answer appears at once when it is done.
     * Text that comes just before a tool call is only shown once it is longer
     * than a short remark. Ignored together with `completion`, where a text
     * can still turn out not to be the answer.
     */
    streamToolTurns?: boolean;
    /**
     * Opt-in completion check for the native tool-use loop. When set, a
     * no-tool-call turn is only final when its text matches `requireMatch`;
     * otherwise the engine nudges the model (as a `user` turn) and continues
     * the loop, up to `maxNudges` times. Unset (or `maxNudges: 0`, or an
     * invalid regex) disables the check entirely — any no-tool-call turn is
     * final, exactly as before.
     */
    completion?: {
        /** Regex source (JS RegExp, flags "i" unless `flags` given). */
        requireMatch: string;
        /** Regex flags. Default: "i". */
        flags?: string;
        /** Nudge message sent back as a `user` turn. See DEFAULT_COMPLETION_NUDGE. */
        nudge?: string;
        /** Nudges per run before giving up. Default 3. 0 = feature off. */
        maxNudges?: number;
    };
    /**
     * Per-run credentials injected into every model-driven (native tool-use
     * loop) tool call's `_meta.credentials`. Use this when an attached MCP
     * tool must authenticate as the END USER with a token that lives in run
     * state (e.g. a short-lived bearer passed in via the webhook body) rather
     * than via a stored ConnectionManager connection.
     *
     * `headers` values support template variables resolved against state, e.g.:
     *   { "headers": { "Authorization": "Bearer {{state.data.input.userToken}}" } }
     *
     * When a header renders to an empty / unresolved value it is dropped, so a
     * run without the token simply makes unauthenticated calls (the tool side
     * decides whether that is a 401).
     *
     * NOTE: only honoured by the `native` toolStrategy loop. Deterministic
     * `tool` steps continue to resolve credentials via ConnectionManager.
     */
    toolCredentials?: {
        /** Credential type label forwarded to the tool (informational). Defaults to 'bearer'. */
        type?: string;
        /** HTTP headers, values templated against state. */
        headers: Record<string, string>;
    };
}

/**
 * Reference to a tool attachable to a neuron step.
 *
 * Shorthand string forms:
 *   - `'web_search'`           — native registry
 *   - `'mcp:server.toolName'`  — MCP registry
 *   - `'graph:graphId'`        — graph-as-tool (graph must have `publishAsTool: true`)
 *
 * Object form lets you pin the source explicitly and override the
 * description shown to the LLM.
 */
export type ToolRef =
  | string
  | {
      /** Tool name (without prefix when `source` is set) */
      name: string;
      /** Override the tool description shown to the LLM */
      description?: string;
      /**
       * Force a specific resolution path (skips prefix sniffing).
       * `'hosted'` marks a PROVIDER-executed tool (e.g. `web_search`) — the
       * provider runs it and returns grounded output inline; redbtn never
       * executes it. Referenced by normalised capability name, resolved to
       * the provider wire format via the hosted capability matrix.
       */
      source?: 'native' | 'mcp' | 'graph' | 'hosted';
    };

/**
 * Tool Step - Call an MCP tool
 *
 * Use cases:
 * - Search the web or vector database
 * - Scrape URLs for content
 * - Execute system commands
 * - Fetch data from external APIs
 *
 * Available tools:
 * - web_search: Google search via MCP web server
 * - scrape_url: Fetch and parse URL content
 * - run_command: Execute shell command (sandboxed)
 * - search_documents: RAG vector search
 * - get_conversation: Load conversation history
 */
export interface ToolStepConfig {
    prompts?: import('../../config/prompts').PromptOverrides;
    /** Name of the MCP tool to call (e.g., 'web_search', 'scrape_url') */
    toolName: string;
    /** Parameters to pass to the tool. Supports template variables in values */
    parameters: Record<string, any>;
    /** Field name to store tool result in state. REQUIRED */
    outputField: string;
    /**
     * Connection ID for authenticated tool calls.
     * When set, the tool executor resolves credentials from the user's
     * connected accounts and passes them to the tool via meta/context.
     * Supports template variables: "{{state.connectionId}}"
     */
    connectionId?: string;
    /**
     * Provider ID for authenticated tool calls (e.g., 'google', 'github', 'stripe').
     * Uses the user's default connection for this provider.
     * Only used if connectionId is not set.
     */
    providerId?: string;
    /** @deprecated Use errorHandling.retry instead */
    retryOnError?: boolean;
    /** @deprecated Use errorHandling.retry instead */
    maxRetries?: number;
    /**
     * Repeating this step does no harm, so a retry may repeat it even when the
     * answer was lost and its command may have run already. Default: false.
     */
    safeToRepeat?: boolean;
    /**
     * Tool idle watchdog window in milliseconds. This is not a total runtime
     * cap; output/progress resets the timer. 0 disables the watchdog.
     */
    idleTimeoutMs?: number;
    /** Error handling configuration for this tool step */
    errorHandling?: ErrorHandlingConfig;
}

/**
 * Transform Step - Data manipulation operations
 *
 * Supported operations:
 * - map: Extract field from array items (e.g., item.url → array of URLs)
 * - filter: Filter array items by condition (e.g., item.score > 0.8)
 * - select: Extract nested property from object (e.g., response.user.name)
 * - parse-json: Parse JSON string into object/array
 * - append: Append value to array (creates array if doesn't exist)
 * - concat: Concatenate two arrays
 * - build-messages: Build LLM message array with role/content pairs
 * - increment: Add to a number value (defaults to +1)
 * - decrement: Subtract from a number value (defaults to -1)
 */
export interface TransformStepConfig {
    /** Type of transformation to perform */
    operation: 'map' | 'filter' | 'select' | 'json' | 'parse-json' | 'append' | 'concat' | 'build-messages' | 'set' | 'set-global' | 'get-global' | 'increment' | 'decrement';
    /** Source field in state to transform (optional for build-messages) */
    inputField?: string;
    /** Destination field in state to store result. REQUIRED */
    outputField: string;
    /**
     * For map/select: Path expression to extract (e.g., 'item.url' for map, 'user.name' for select)
     * item.property for map operations (applied to each array item)
     * property.nested for select operations (applied to single object)
     */
    transform?: string;
    /**
     * For filter: Condition expression (e.g., 'item.score > 0.5')
     * Supports: >, <, >=, <=, ===, !==
     */
    filterCondition?: string;
    /**
     * For append: Value to append to the array (supports template variables)
     * For concat: Second array field to concatenate with inputField
     */
    value?: any;
    /**
     * For append: Optional condition to check before appending.
     * If provided and evaluates to false, the value will not be appended.
     * Supports template variables and boolean expressions.
     * Example: '{{state.needsRespond}} == false' (only append if false)
     */
    condition?: string;
    /**
     * For build-messages: Array of message templates with role and content
     * Example: [{ role: 'system', content: '{{state.systemMessage}}' }, { role: 'user', content: '{{state.query}}' }]
     */
    messages?: Array<{
        role: string;
        timestamp?: number | string;
        /**
         * Either a string (renderTemplate applies) OR a parts array
         * forwarded untouched — used for multimodal user messages whose
         * content is `[{ type:'image_url', ... }, { type:'text', ... }]`.
         */
        content: string | unknown[];
    }>;
    /**
     * For build-messages: State field containing pre-built messages array
     * If present, return this field directly instead of building from scratch
     */
    useExistingField?: string;
    /**
     * For set-global/get-global: Global state namespace
     * Example: 'user-settings', 'workflow-state'
     */
    namespace?: string;
    /**
     * For set-global/get-global: Key within the namespace
     * Example: 'api_key', 'counter'
     */
    key?: string;
    /**
     * For set-global: TTL in seconds (optional)
     * If provided, the value will auto-expire after this time
     */
    ttlSeconds?: number;
    /**
     * For set-global: Description of the value (optional)
     */
    description?: string;
}

/**
 * Conditional Step - Set field based on condition evaluation
 *
 * Use cases:
 * - Set flags based on state conditions
 * - Control subsequent node routing
 * - Make binary decisions
 *
 * Condition expressions support:
 * - Comparisons: ===, !==, >, <, >=, <=
 * - Logical: &&, ||
 * - String methods: .includes(), .startsWith(), .toLowerCase()
 * - Nested paths: state.user.accountLevel >= 3
 */
export interface ConditionalStepConfig {
    /** Boolean expression to evaluate (e.g., 'state.confidence > 0.8') */
    condition: string;
    /** Field name to set in state based on condition result. REQUIRED */
    setField: string;
    /** Value to set if condition is true */
    trueValue: any;
    /** Value to set if condition is false */
    falseValue: any;
}

/**
 * Loop Step - Execute steps repeatedly until exit condition is met
 *
 * Use cases:
 * - Iterative web search (search → evaluate → refine query → repeat)
 * - Retry logic with refinement
 * - Batch processing with accumulation
 * - Progressive improvement of results
 *
 * Exit condition support:
 * - State field comparison: state.confidence > 0.8
 * - Iteration count: state.loopIteration >= 3
 * - Boolean flags: state.searchComplete === true
 * - Complex expressions: state.resultsCount > 5 && state.relevance > 0.7
 */
export interface LoopStepConfig {
    /** Maximum iterations before forcing exit (safety limit). REQUIRED */
    maxIterations: number;
    /**
     * Exit condition expression evaluated after each iteration.
     * Loop exits when this evaluates to true.
     *
     * Examples:
     * - "state.searchComplete === true"
     * - "state.confidence > 0.8"
     * - "state.resultsFound > 10"
     * - "state.loopIteration >= 3"
     *
     * Available variables:
     * - state.* - All fields set by loop steps and previous nodes
     * - state.loopIteration - Current iteration number (1-indexed)
     * - state.loopAccumulator - Accumulated results array
     */
    exitCondition: string;
    /**
     * Field to accumulate results from each iteration.
     * If specified, after each iteration the value of state[accumulatorField]
     * is appended to an array stored in state[accumulatorField + 'Array']
     *
     * Example: accumulatorField='searchResults' creates 'searchResultsArray'
     *
     * Optional - omit if you only need the final iteration's state
     */
    accumulatorField?: string;
    /**
     * Steps to execute in each iteration.
     * These steps run sequentially and can read/write state fields
     */
    steps: UniversalStep[];
    /**
     * Behavior when maxIterations is reached without meeting exit condition
     * - 'continue': Proceed with current state (default, safe)
     * - 'throw': Throw error (use for critical failures)
     */
    onMaxIterations?: 'continue' | 'throw';
}

/**
 * Connection Step - Access user's external service credentials
 *
 * Use cases:
 * - Get OAuth tokens for API calls (Google, GitHub, Slack, etc.)
 * - Get API keys for external services (OpenAI, SendGrid, etc.)
 * - Make authenticated HTTP requests to third-party services
 *
 * The connection step fetches credentials from the user's connected accounts
 * and makes them available in the state for subsequent tool/transform steps.
 *
 * Security: Credentials are decrypted at runtime but never logged or exposed.
 */
export interface ConnectionStepConfig {
    /**
     * Connection ID to use. If not provided, uses the default connection for the provider.
     * Supports template variables: "{{state.connectionId}}"
     */
    connectionId?: string;
    /**
     * Provider ID to use for default connection lookup.
     * Required if connectionId is not provided.
     * Examples: 'google', 'github', 'openai', 'twilio'
     */
    providerId?: string;
    /**
     * Field name to store the connection context in state.
     * The context includes: headers (for authenticated requests),
     * accountInfo (email, name), and raw credentials (for custom use).
     * REQUIRED
     */
    outputField: string;
    /**
     * What to include in the output:
     * - 'headers': Only auth headers (safest, recommended for most cases)
     * - 'full': Headers + accountInfo + raw credentials
     * - 'account': Headers + accountInfo (useful for display)
     *
     * Default: 'headers'
     */
    include?: 'headers' | 'full' | 'account';
    /**
     * Error handling configuration for this connection step
     */
    errorHandling?: ErrorHandlingConfig;
}

/**
 * Graph Step — invoke another graph as a subgraph
 *
 * Use cases:
 * - Compose complex workflows from smaller, reusable graphs
 * - Run a specialist graph (e.g. "research") from within a coordinator graph
 * - Fan out to multiple specialist graphs and merge results
 *
 * Execution semantics:
 * - Shares the parent's RunPublisher, mcpClient, neuronRegistry, and connectionManager
 * - Does NOT acquire a separate RunLock — runs within the parent's lock
 * - Does NOT create its own Redis run state — events flow through parent's publisher
 * - Recursion guard: max depth 5 (configurable via MAX_SUBGRAPH_DEPTH in graphExecutor)
 */
export interface GraphStepConfig {
    /** ID of the graph to invoke — must exist in the MongoDB 'graphs' collection */
    graphId: string;
    /**
     * Maps subgraph input fields to parent state paths.
     * Source paths support {{state.X}} template syntax.
     * If omitted, the parent's entire data object is passed through.
     *
     * Example: { "topic": "{{state.data.userTopic}}", "depth": "{{state.data.searchDepth}}" }
     */
    inputMapping?: Record<string, string>;
    /**
     * State field where the subgraph's output will be stored in the parent state.
     * Supports dot-notation for nested writes: "data.subResult"
     */
    outputField: string;
    /** Maximum execution time in milliseconds. No timeout if omitted. */
    timeout?: number;
    /**
     * Per-node parameter overrides injected into the subgraph as
     * `state.data.input._configOverrides`. The universalNode picks these up
     * the same way automation runs do.
     *
     * Example: { "search-node": { maxResults: 5 }, "respond-node": { temperature: 0.2 } }
     */
    configOverrides?: Record<string, any>;
    /**
     * Secret names to resolve and forward to the subgraph.
     * Resolved secrets are injected as `state.data.input._secrets` in the subgraph.
     * Falls back to forwarding parent state's `_secrets` when the list is empty.
     */
    secretNames?: string[];
    /** Error handling configuration for this graph step */
    errorHandling?: {
        retry?: number;
        retryDelay?: number;
        fallbackValue?: any;
        onError?: 'throw' | 'fallback' | 'skip' | 'continue';
    };
}

/**
 * Universal Step - One of the step types
 *
 * Each step executes sequentially and can read state from previous steps.
 * Steps accumulate state changes that are merged at the end of node execution.
 */
export interface UniversalStep {
    /** Type of step to execute */
    type: StepType;
    /** Configuration for the step (type depends on step type) */
    config: NeuronStepConfig | ToolStepConfig | TransformStepConfig | ConditionalStepConfig | LoopStepConfig | ConnectionStepConfig | GraphStepConfig;
    /**
     * Optional condition to determine if this step should run.
     * If provided, the step only runs if the condition evaluates to true.
     * Supports template syntax: "{{state.someField}} == 'someValue'"
     */
    condition?: string;
}

/**
 * Parameter Definition for Node
 * Defines an exposed parameter that can be customized at the graph level
 */
export interface ParameterDefinition {
    /** Parameter value type */
    type: 'string' | 'number' | 'boolean' | 'select' | 'json';
    /** Default value (used when graph doesn't override) */
    default: any;
    /** Human-readable description */
    description?: string;
    /** For number type: minimum value */
    min?: number | null;
    /** For number type: maximum value */
    max?: number | null;
    /** For select type: allowed values */
    enum?: any[] | null;
    /** Whether this parameter is required (no default fallback) */
    required?: boolean;
    /** Which step index this parameter applies to (for UI hints) */
    stepIndex?: number | null;
    /** The path within step config where this parameter is used */
    configPath?: string | null;
}

/**
 * Map of parameter name to definition
 */
export type NodeParameters = Record<string, ParameterDefinition>;

/**
 * Resolved parameter values (merged defaults + overrides)
 */
export type ResolvedParameters = Record<string, any>;

/**
 * Universal Node Configuration
 *
 * Supports two formats:
 *
 * 1. Single-step (shorthand):
 *    { type: 'neuron', config: { ... } }
 *
 * 2. Multi-step (array):
 *    { steps: [{ type: 'neuron', config: {...} }, { type: 'tool', config: {...} }] }
 *
 * Multi-step nodes execute steps sequentially, with each step able to access
 * state fields set by previous steps.
 *
 * Parameters System:
 * - Node defines `parameters` schema (exposed customizable values)
 * - Graph can override via `config.parameters: { temperature: 0.3 }`
 * - At runtime, parameters are merged and available as {{parameters.xxx}}
 */
export interface NodeConfig {
    /**
     * Node identifier (e.g., "router", "search", "respond")
     */
    nodeId?: string;
    /**
     * Human-readable node name (e.g., "Intelligent Router", "Web Search")
     */
    name?: string;
    /**
     * Multi-step format: Array of steps to execute sequentially
     * Each step can read state from previous steps
     */
    steps?: UniversalStep[];
    /**
     * Single-step format (shorthand): Step type
     * Use this for simple single-operation nodes
     */
    type?: StepType;
    /**
     * Single-step format (shorthand): Step configuration
     * Use this for simple single-operation nodes
     */
    config?: NeuronStepConfig | ToolStepConfig | TransformStepConfig | ConditionalStepConfig | LoopStepConfig;
    /**
     * Exposed parameters schema
     * Defines what values can be customized at the graph level
     *
     * Example:
     * {
     *   temperature: { type: 'number', default: 0.7, min: 0, max: 2 },
     *   model: { type: 'select', default: 'gpt-4', enum: ['gpt-4', 'gpt-3.5'] }
     * }
     */
    parameters?: NodeParameters;
    /**
     * Resolved parameter values (set at runtime after merging defaults + graph overrides)
     * Available in templates as {{parameters.xxx}}
     */
    resolvedParameters?: ResolvedParameters;
}
