import { currentInvocation, withoutStateIdentity, serverIdentity, withServerIdentity, runIdentity } from '../../../run/identity';
import { markStateModelDriven } from '../../../tools/caller-trust';
import { ReservedFieldError, stepUpdates } from '../../../run/state-updates';
/**
 * ParserExecutor -- processes streaming chunks through parser node steps.
 *
 * Handles buffering (line/chunk/json modes), executes transform/conditional/tool
 * steps per-unit, and returns parsed content for conversation streaming.
 *
 * Tool steps enable side-effects (e.g. send-discord) directly from the parser.
 * The caller provides an `executeTool` callback that handles the actual invocation.
 *
 * Error-isolated: parser failures never crash the tool execution.
 */
import type { NodeConfig, UniversalStep } from '../types';
import { getToolResultErrorMessage } from './toolResultError';
// Static, unlike the transform/conditional executors below it: templateRenderer
// pulls in nothing that reaches back here, and a lazy `require` of it is not
// resolvable from an ESM caller — which silently turned every parser tool step
// into a swallowed "Cannot find module" instead of a tool call.
import { renderTemplate, resolveValue, renderParameters } from '../templateRenderer';
import { getByPath } from '../safeExpression';

/**
 * `{{secret:NAME}}` — the reference form output configs use to name a secret
 * instead of carrying its value.
 *
 * Output configs live in a node document, and a node document is readable by
 * anyone who can call `get_node`. A credential written there is a credential
 * published, so the config names the secret and the run supplies the value:
 * enrichInput already scans node configs for these references and resolves
 * exactly those into `state.data.input._secrets`, which reaches this executor
 * via `setContext({ _secrets })`.
 */
const SECRET_REF_RE = /\{\{\s*secret:([^}]+?)\s*\}\}/g;

interface ParserConfig {
    inputField?: string;
    outputField?: string;
    bufferMode?: 'line' | 'chunk' | 'json';
    skipEmpty?: boolean;
}

/**
 * Callback for executing tool steps within the parser.
 * Fire-and-forget: the parser doesn't wait for results.
 */
export type ParserToolExecutor = (
    toolName: string,
    parameters: Record<string, any>,
) => Promise<any>;

export class ParserExecutor {
    private steps: UniversalStep[];
    private inputField: string;
    private outputField: string;
    private bufferMode: 'line' | 'chunk' | 'json';
    private skipEmpty: boolean;
    private _buffer: string;
    private _parserState: Record<string, any>;
    private _consecutiveErrors: number;
    private _disabled: boolean;
    private _maxErrors: number;
    private _executeTool: ParserToolExecutor | null;

    constructor(
        parserNodeConfig: NodeConfig,
        parserConfig?: ParserConfig,
        executeTool?: ParserToolExecutor,
    ) {
        this.steps = parserNodeConfig.steps || [];
        this.inputField = (parserConfig && parserConfig.inputField) || 'chunk';
        this.outputField = (parserConfig && parserConfig.outputField) || 'parsedContent';
        this.bufferMode = (parserConfig && parserConfig.bufferMode) || 'line';
        this.skipEmpty = parserConfig ? parserConfig.skipEmpty !== false : true;
        this._buffer = '';
        this._parserState = {};
        this._consecutiveErrors = 0;
        this._disabled = false;
        this._maxErrors = 5;
        this._executeTool = executeTool || null;
        this._processingChain = Promise.resolve();
        // Config-driven outputs from parserConfig (optional)
        const rawOutputs = (parserConfig as any)?.outputs;
        this._outputs = Array.isArray(rawOutputs) ? rawOutputs : [];
        // Legacy: promote voiceOutput to outputs[] entry
        const legacyVoice = (parserConfig as any)?.voiceOutput;
        if (legacyVoice && !this._outputs.some((o: any) => o.type === 'http' && o.id === 'voice')) {
            this._outputs.push({ id: 'voice', type: 'http', condition: { voiceChannel: true }, ...legacyVoice });
        }
    }

    /** Serialized processing chain — ensures concurrent processChunk calls are queued. */
    private _processingChain!: Promise<void>;

    /**
     * Config-driven output routing.
     *
     * Each output fires independently when its condition matches.
     * Types:
     *   - http:         POST to an endpoint with body template
     *   - tts_http:     TTS synthesis + delivery chained per sentence
     *   - conversation: publish to conversation stream via RunPublisher
     *   - websocket:    placeholder (not yet implemented)
     *   - email:        fire-and-forget POST to an email service endpoint
     *   - storage:      POST content to a storage endpoint (GridFS, S3, etc.)
     *   - pubsub:       POST to a relay that publishes to a Redis channel
     *   - subgraph:     invoke a graph when a specific tool call is dispatched
     *
     * All matching outputs fire in parallel per chunk.
     */
    private _outputs: Array<{
        id?: string;
        type: 'http' | 'tts_http' | 'conversation' | 'websocket' | 'stream' | 'email' | 'storage' | 'pubsub' | 'subgraph';
        condition?: Record<string, unknown>;
        sentenceSplit?: boolean;
        // For type: 'http' | 'email' | 'storage' | 'pubsub'
        endpoint?: string;
        headers?: Record<string, string>;
        body?: Record<string, string>;
        // For type: 'tts_http' — chains TTS + delivery per sentence
        ttsEndpoint?: string;
        ttsHeaders?: Record<string, string>;
        ttsVoice?: string;
        ttsModel?: string;
        ttsResponsePath?: string;
        deliveryEndpoint?: string;
        deliveryHeaders?: Record<string, string>;
        deliveryBody?: Record<string, string>;
        // For type: 'email'
        to?: string;
        subject?: string;
        bodyField?: string;
        // For type: 'storage'
        filenameTemplate?: string;
        mimeType?: string;
        // For type: 'pubsub'
        channel?: string;
        // For type: 'websocket'
        // (no extra fields — placeholder only)
        // For type: 'subgraph'
        // When true: run in background, don't block the parser, publish result to stream:result:{sessionId}
        fireAndForget?: boolean;
        // Maps tool names → graph invocation config
        graphMapping?: Record<string, {
            graphId: string;
            configOverrides?: Record<string, any>;
            inputMapping?: Record<string, string>;
        }>;
        // Fallback graphId when the tool name isn't in graphMapping
        defaultGraphId?: string;
        // Signals the result should be fed back to the session
        returnTo?: string;
    }>;

    /** RunPublisher instance injected via setContext({ runPublisher }). */
    private _runPublisher: any | null = null;

    /** GraphRegistry instance injected via setContext({ _graphRegistry }). */
    private _graphRegistry: any | null = null;

    /**
     * WebSocket send callback injected via setContext({ _wsSend }).
     * Used by the 'stream' output type to forward text to the client WS.
     * Signature: (text: string, isFinal: boolean) => void
     */
    private _wsSend: ((text: string, isFinal: boolean) => void) | null = null;

    /**
     * Secrets resolved for THIS run, injected via setContext({ _secrets }).
     *
     * Deliberately a field rather than part of `_parserState._context`: the
     * `{{context.X}}` renderer would otherwise hand the whole map to any output
     * body that asked for `{{context._secrets}}`.
     */
    private _secrets: Record<string, string> = {};

    /** Inject context into the parser state (e.g. channelId, triggerType, runPublisher). */
    // Capture only what the server gave us before any parser step executed.
    private serverParent?: ReturnType<typeof serverIdentity>;
    private sessionProfile?: unknown;

    setContext(ctx: Record<string, any>): void {
        const parent = ctx._parentState ?? ctx;
        const identity = serverIdentity(parent);
        if (identity) {
            this.serverParent = identity;
            this.sessionProfile = parent.capabilityProfile;
        }
        if (ctx.runPublisher !== undefined) {
            this._runPublisher = ctx.runPublisher;
        }
        if (ctx._graphRegistry !== undefined) {
            this._graphRegistry = ctx._graphRegistry;
        }
        if (ctx._wsSend !== undefined) {
            this._wsSend = ctx._wsSend;
        }
        if (ctx._secrets !== undefined) {
            this._secrets = (ctx._secrets && typeof ctx._secrets === 'object') ? ctx._secrets : {};
        }
        const { runPublisher: _rp, _graphRegistry: _gr, _wsSend: _ws, _secrets: _sec, ...rest } = ctx;
        this._parserState._context = { ...this._parserState._context, ...rest };
    }

    /**
     * Substitute `{{secret:NAME}}` in one string against this run's secrets.
     *
     * Returns null when a referenced name did not resolve. Callers skip the
     * whole request on null: sending the literal `{{secret:NAME}}` to a
     * third-party endpoint authenticates as nobody and publishes the config to
     * whoever is on the other end, so an unresolved reference fails closed.
     */
    private _renderSecretRefs(value: string, label: string, field: string): string | null {
        if (!value.includes('{{secret:') && !value.includes('{{ secret:')) return value;
        let missing: string | null = null;
        const rendered = value.replace(SECRET_REF_RE, (_match, rawName: string) => {
            const name = rawName.trim();
            const resolved = this._secrets[name];
            if (typeof resolved !== 'string') {
                if (!missing) missing = name;
                return '';
            }
            return resolved;
        });
        if (missing) {
            console.error(
                `[ParserExecutor] Output(${label}) ${field}: secret "${missing}" did not resolve ` +
                `for this run — skipping the request. Add "${missing}" to the run owner's secrets.`,
            );
            return null;
        }
        return rendered;
    }

    /**
     * Render `{{secret:NAME}}` across an output's credential-bearing fields.
     *
     * Accepts strings (endpoints) and flat string maps (headers, body
     * templates) and leaves everything else alone. Returns null if ANY field
     * referenced a secret that did not resolve — one missing credential
     * invalidates the whole request, not just the field that named it.
     */
    private _resolveOutputSecrets<T extends Record<string, unknown>>(fields: T, label: string): T | null {
        const out: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(fields)) {
            if (typeof value === 'string') {
                const rendered = this._renderSecretRefs(value, label, field);
                if (rendered === null) return null;
                out[field] = rendered;
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                const map: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                    if (typeof v !== 'string') { map[k] = v; continue; }
                    const rendered = this._renderSecretRefs(v, label, `${field}.${k}`);
                    if (rendered === null) return null;
                    map[k] = rendered;
                }
                out[field] = map;
            } else {
                out[field] = value;
            }
        }
        return out as T;
    }

    /**
     * Swap resolved secret values back for their names before a string is logged.
     *
     * The parser logs its rendered tool parameters, and after migration those
     * parameters legitimately CONTAIN credentials — the whole point of the
     * reference form is that the value only exists at run time, so it must not
     * be written to a log line on the way past.
     */
    private _redactSecrets(text: string): string {
        let out = text;
        for (const [name, value] of Object.entries(this._secrets)) {
            // Short values are too collision-prone to blind-replace in a log line.
            if (typeof value !== 'string' || value.length < 8) continue;
            if (out.includes(value)) out = out.split(value).join(`{{secret:${name}}}`);
        }
        return out;
    }

    /**
     * Feed raw text directly (bypasses step pipeline).
     * Used by neuronExecutor to route LLM output through configured outputs
     * (voice sentence splitting, etc.) without needing a parser transform step.
     */
    async feedText(text: string): Promise<void> {
        const prev = this._processingChain;
        let resolveNext!: () => void;
        this._processingChain = new Promise<void>((resolve) => { resolveNext = resolve; });
        await prev;
        try {
            this._parserState._textBuffer = (this._parserState._textBuffer || '') + text;
            await this._flushOutputs();
        } finally {
            resolveNext();
        }
    }

    /**
     * Flush any remaining text buffer through outputs (call after streaming ends).
     */
    async flushText(): Promise<void> {
        const prev = this._processingChain;
        let resolveNext!: () => void;
        this._processingChain = new Promise<void>((resolve) => { resolveNext = resolve; });
        await prev;
        try {
            if (this._parserState._textBuffer && this._parserState._textBuffer.length > 0) {
                // Force flush everything remaining
                this._parserState._shouldSendText = true;
                this._parserState._pendingText = this._parserState._textBuffer;
                this._parserState._textBuffer = '';
                // Fire outputs with the remaining text
                for (const output of this._outputs) {
                    if (output.condition) {
                        const ctx = this._parserState._context || {};
                        let matches = true;
                        for (const [k, v] of Object.entries(output.condition)) {
                            if (v === true && !ctx[k]) { matches = false; break; }
                            if (v === false && ctx[k]) { matches = false; break; }
                            if (typeof v === 'string' && ctx[k] !== v) { matches = false; break; }
                        }
                        if (!matches) continue;
                    }
                    const flushPs = { ...this._parserState, _textBuffer: this._parserState._pendingText };
                    const flushCtx = this._parserState._context || {};
                    if (output.type === 'http') {
                        await this._flushHttpOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'tts_http') {
                        await this._flushTtsHttpOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'conversation') {
                        await this._flushConversationOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'stream') {
                        await this._flushStreamOutput(output, flushPs, true);
                    } else if (output.type === 'email') {
                        await this._flushEmailOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'storage') {
                        await this._flushStorageOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'pubsub') {
                        await this._flushPubsubOutput(output, flushPs, flushCtx);
                    } else if (output.type === 'subgraph') {
                        await withoutStateIdentity(() => this._flushSubgraphOutput(output, flushPs, flushCtx));
                    } else if (output.type === 'websocket') {
                        console.log(`[ParserExecutor] WebSocket output "${output.id || 'websocket'}" not yet implemented`);
                    }
                }
            }
        } finally {
            resolveNext();
        }
    }

    /**
     * Flush configured outputs — fires AFTER each _processUnit.
     *
     * Iterates all outputs whose conditions match the current context.
     * Each output can independently split sentences, POST to endpoints,
     * or publish to internal streams.
     *
     * Config-driven: the executor has zero platform knowledge.
     */
    private async _flushOutputs(): Promise<void> {
        if (this._outputs.length === 0) return;
        const ps = this._parserState;
        const ctx = ps._context || {};
        if (!ps._textBuffer || ps._textBuffer.length < 5) return;

        for (const output of this._outputs) {
            // Check condition — every key in condition must match context
            if (output.condition) {
                let matches = true;
                for (const [k, v] of Object.entries(output.condition)) {
                    if (v === true && !ctx[k]) { matches = false; break; }
                    if (v === false && ctx[k]) { matches = false; break; }
                    if (typeof v === 'string' && ctx[k] !== v) { matches = false; break; }
                }
                if (!matches) continue;
            }

            if (output.type === 'http') {
                await this._flushHttpOutput(output, ps, ctx);
            } else if (output.type === 'tts_http') {
                await this._flushTtsHttpOutput(output, ps, ctx);
            } else if (output.type === 'conversation') {
                await this._flushConversationOutput(output, ps, ctx);
            } else if (output.type === 'stream') {
                await this._flushStreamOutput(output, ps, false);
            } else if (output.type === 'email') {
                await this._flushEmailOutput(output, ps, ctx);
            } else if (output.type === 'storage') {
                await this._flushStorageOutput(output, ps, ctx);
            } else if (output.type === 'pubsub') {
                await this._flushPubsubOutput(output, ps, ctx);
            } else if (output.type === 'subgraph') {
                await withoutStateIdentity(() => this._flushSubgraphOutput(output, ps, ctx));
            } else if (output.type === 'websocket') {
                console.log(`[ParserExecutor] WebSocket output "${output.id || 'websocket'}" not yet implemented`);
            }
        }
    }

    /** Flush text buffer to an HTTP endpoint output. */
    private async _flushHttpOutput(
        output: { sentenceSplit?: boolean; endpoint?: string; headers?: Record<string, string>; body?: Record<string, string>; id?: string },
        ps: Record<string, any>,
        ctx: Record<string, any>,
    ): Promise<void> {
        const { endpoint, headers, body: bodyTemplate, sentenceSplit } = output;
        if (!endpoint) return;

        let chunks: string[];
        if (sentenceSplit !== false) {
            const boundaries = /(?<=[.!?])\s+|(?<=\.)\n|(?<=!)\n|(?<=\?)\n|(?<=—)\s+|(?<=:)\n|\n\n/;
            const sentences = ps._textBuffer.split(boundaries).filter((s: string) => s && s.trim().length > 2);
            if (sentences.length === 0) return;

            const endsClean = /[.!?—]\s*$/.test(ps._textBuffer.trimEnd()) || ps._textBuffer.endsWith('\n\n');
            chunks = endsClean ? sentences : sentences.slice(0, -1);
            const remainder = endsClean ? '' : sentences[sentences.length - 1];
            if (chunks.length === 0) return;
            ps._textBuffer = remainder;
        } else {
            chunks = [ps._textBuffer];
            ps._textBuffer = '';
        }

        ps._shouldSendText = false;

        for (const chunk of chunks) {
            const text = chunk.trim();
            if (!text) continue;
            const label = output.id || 'http';
            console.log(`[ParserExecutor] Output(${label}): "${text.substring(0, 60)}${text.length > 60 ? '...' : ''}" (${text.length} chars)`);
            try {
                const renderedBody: Record<string, unknown> = {};
                if (bodyTemplate && typeof bodyTemplate === 'object') {
                    for (const [k, v] of Object.entries(bodyTemplate as Record<string, string>)) {
                        if (v === '{{text}}') renderedBody[k] = text;
                        else if (typeof v === 'string' && v.startsWith('{{context.') && v.endsWith('}}')) {
                            renderedBody[k] = ctx[v.slice(10, -2)] ?? '';
                        } else {
                            renderedBody[k] = v;
                        }
                    }
                } else {
                    renderedBody.text = text;
                }

                fetch(endpoint, {
                    method: 'POST',
                    headers: headers || { 'Content-Type': 'application/json' },
                    body: JSON.stringify(renderedBody),
                }).catch(() => {});
            } catch { /* ignore */ }
        }
    }

    /**
     * TTS + delivery output: for each sentence, call a TTS API to get audio,
     * then forward the audio to a delivery endpoint. All in TypeScript — no
     * config template eval with large base64 strings.
     */
    private async _flushTtsHttpOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        ctx: Record<string, any>,
    ): Promise<void> {
        const { ttsVoice, ttsResponsePath, sentenceSplit } = output;
        if (!output.ttsEndpoint || !output.deliveryEndpoint) return;

        const label = output.id || 'tts_http';

        // Resolve `{{secret:NAME}}` in every credential-bearing field BEFORE the
        // buffer is consumed below: on a missing secret we bail out, and bailing
        // out after the split would silently swallow the text this output was
        // asked to speak.
        const creds = this._resolveOutputSecrets({
            ttsEndpoint: output.ttsEndpoint as string,
            ttsHeaders: output.ttsHeaders as Record<string, string> | undefined,
            deliveryEndpoint: output.deliveryEndpoint as string,
            deliveryHeaders: output.deliveryHeaders as Record<string, string> | undefined,
            deliveryBody: output.deliveryBody as Record<string, string> | undefined,
        }, label);
        if (!creds) return;
        const { ttsEndpoint, ttsHeaders, deliveryEndpoint, deliveryHeaders, deliveryBody } = creds;

        // Split sentences (same logic as _flushHttpOutput)
        let chunks: string[];
        if (sentenceSplit !== false) {
            const boundaries = /(?<=[.!?])\s+|(?<=\.)\n|(?<=!)\n|(?<=\?)\n|(?<=—)\s+|(?<=:)\n|\n\n/;
            const sentences = ps._textBuffer.split(boundaries).filter((s: string) => s && s.trim().length > 2);
            if (sentences.length === 0) return;
            const endsClean = /[.!?—]\s*$/.test(ps._textBuffer.trimEnd()) || ps._textBuffer.endsWith('\n\n');
            chunks = endsClean ? sentences : sentences.slice(0, -1);
            const remainder = endsClean ? '' : sentences[sentences.length - 1];
            if (chunks.length === 0) return;
            ps._textBuffer = remainder;
        } else {
            chunks = [ps._textBuffer];
            ps._textBuffer = '';
        }

        ps._shouldSendText = false;
        const voice = ttsVoice || 'Kore';

        // Build the TTS request body from config template (provider-agnostic)
        const ttsRequestBody = output.ttsRequestBody;
        const ttsResponseFormat = output.ttsResponseFormat || 'json_base64'; // 'json_base64' | 'binary'
        const responsePath = ttsResponsePath || 'candidates[0].content.parts[0].inlineData.data';
        const ttsTextPrefix = output.ttsTextPrefix || ''; // e.g. "Say naturally: " for Gemini

        // Fire ALL TTS calls in parallel, then deliver audio sequentially (preserves order)
        const ttsPromises = chunks.map((chunk) => {
            const text = chunk.trim();
            if (!text) return Promise.resolve(null);
            console.log(`[ParserExecutor] TTS(${label}): "${text.substring(0, 60)}${text.length > 60 ? '...' : ''}" (${text.length} chars)`);

            // Build request body — render {{text}} placeholder in the template
            let requestBody: any;
            if (ttsRequestBody && typeof ttsRequestBody === 'object') {
                const rendered = JSON.parse(JSON.stringify(ttsRequestBody));
                const replaceText = (obj: any): any => {
                    if (typeof obj === 'string') return obj.replace(/\{\{text\}\}/g, ttsTextPrefix + text);
                    if (Array.isArray(obj)) return obj.map(replaceText);
                    if (obj && typeof obj === 'object') {
                        const out: any = {};
                        for (const [k, v] of Object.entries(obj)) out[k] = replaceText(v);
                        return out;
                    }
                    return obj;
                };
                requestBody = replaceText(rendered);
            } else {
                // Legacy Gemini format (backward compat)
                requestBody = {
                    contents: [{ parts: [{ text: `${ttsTextPrefix}${text}` }] }],
                    generationConfig: {
                        responseModalities: ['AUDIO'],
                        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
                    },
                };
            }

            const ttsStart = Date.now();

            return fetch(ttsEndpoint, {
                method: 'POST',
                headers: ttsHeaders || { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody),
            }).then(async (resp) => {
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    console.error(`[ParserExecutor] TTS(${label}) failed: ${resp.status} ${errText.substring(0, 200)}`);
                    return null;
                }

                const ttsDuration = Date.now() - ttsStart;
                let audioData: string | null = null;

                if (ttsResponseFormat === 'binary') {
                    // Response IS the audio (OpenAI, ElevenLabs, etc.)
                    const buffer = Buffer.from(await resp.arrayBuffer());
                    audioData = buffer.toString('base64');
                } else {
                    // JSON response with base64 audio at a path (Gemini, etc.)
                    const data = await resp.json() as any;
                    // Navigate the response path with a safe nested getter — no
                    // `new Function`/eval, so a hostile `responsePath` cannot run
                    // code in the worker. Falls back to common provider paths.
                    audioData = (getByPath(data, responsePath) as string | undefined) || null;
                    if (!audioData) {
                        audioData = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data
                                 || data?.audio?.data
                                 || data?.audio_content
                                 || null;
                    }
                }

                if (audioData) {
                    console.log(`[ParserExecutor] TTS(${label}): got ${audioData.length} base64 chars in ${ttsDuration}ms`);
                } else {
                    console.error(`[ParserExecutor] TTS(${label}) no audio in response (${ttsDuration}ms)`);
                }
                return audioData;
            }).catch((err) => {
                console.error(`[ParserExecutor] TTS(${label}) fetch error:`, err.message);
                return null;
            });
        });

        // Wait for all TTS to complete, then deliver in order
        const audioResults = await Promise.all(ttsPromises);

        for (const audioData of audioResults) {
            if (!audioData) continue;
            try {
                const renderedDelivery: Record<string, unknown> = {};
                if (deliveryBody && typeof deliveryBody === 'object') {
                    for (const [k, v] of Object.entries(deliveryBody as Record<string, string>)) {
                        if (v === '{{audio}}') renderedDelivery[k] = audioData;
                        else if (typeof v === 'string' && v.startsWith('{{context.') && v.endsWith('}}')) {
                            renderedDelivery[k] = ctx[v.slice(10, -2)] ?? '';
                        } else {
                            renderedDelivery[k] = v;
                        }
                    }
                }
                // Await delivery to preserve playback order
                await fetch(deliveryEndpoint, {
                    method: 'POST',
                    headers: deliveryHeaders || { 'Content-Type': 'application/json' },
                    body: JSON.stringify(renderedDelivery),
                });
                console.log(`[ParserExecutor] TTS(${label}): audio delivered`);
            } catch (err: any) {
                console.error(`[ParserExecutor] TTS(${label}) delivery failed:`, err.message);
            }
        }
    }

    /**
     * Conversation output: publish text chunks to the conversation stream
     * via the RunPublisher injected through setContext({ runPublisher }).
     *
     * Sentence splitting is off by default for conversation output
     * (the RunPublisher handles its own chunking). Set sentenceSplit: true
     * in the output config to split into sentences before publishing.
     */
    private async _flushConversationOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        _ctx: Record<string, any>,
    ): Promise<void> {
        if (!this._runPublisher) {
            console.warn(`[ParserExecutor] conversation output "${output.id || 'conversation'}" — no RunPublisher available (pass runPublisher via setContext)`);
            return;
        }
        if (!ps._textBuffer || ps._textBuffer.length === 0) return;

        const label = output.id || 'conversation';
        let chunks: string[];

        if (output.sentenceSplit === true) {
            const boundaries = /(?<=[.!?])\s+|(?<=\.)\n|(?<=!)\n|(?<=\?)\n|(?<=—)\s+|(?<=:)\n|\n\n/;
            const sentences = ps._textBuffer.split(boundaries).filter((s: string) => s && s.trim().length > 2);
            if (sentences.length === 0) return;
            const endsClean = /[.!?—]\s*$/.test(ps._textBuffer.trimEnd()) || ps._textBuffer.endsWith('\n\n');
            chunks = endsClean ? sentences : sentences.slice(0, -1);
            const remainder = endsClean ? '' : sentences[sentences.length - 1];
            if (chunks.length === 0) return;
            ps._textBuffer = remainder;
        } else {
            chunks = [ps._textBuffer];
            ps._textBuffer = '';
        }

        for (const chunk of chunks) {
            const text = chunk.trim();
            if (!text) continue;
            console.log(`[ParserExecutor] Output(${label}): "${text.substring(0, 60)}${text.length > 60 ? '...' : ''}" (${text.length} chars) → conversation`);
            try {
                await this._runPublisher.chunk(text);
            } catch (err: any) {
                console.warn(`[ParserExecutor] conversation output "${label}" chunk failed:`, err.message);
            }
        }
    }

    /**
     * Email output: fire-and-forget POST to an email service endpoint.
     * Uses email-specific fields (to, subject) alongside the text body.
     * The email service handles actual delivery.
     */
    private async _flushEmailOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        ctx: Record<string, any>,
    ): Promise<void> {
        const { endpoint, headers, sentenceSplit, to, subject, bodyField } = output;
        if (!endpoint) return;
        if (!ps._textBuffer || ps._textBuffer.length === 0) return;

        // Email bodies should be full paragraphs — sentenceSplit defaults to false
        let chunks: string[];
        if (sentenceSplit === true) {
            const boundaries = /(?<=[.!?])\s+|(?<=\.)\n|(?<=!)\n|(?<=\?)\n|(?<=—)\s+|(?<=:)\n|\n\n/;
            const sentences = ps._textBuffer.split(boundaries).filter((s: string) => s && s.trim().length > 2);
            if (sentences.length === 0) return;
            const endsClean = /[.!?—]\s*$/.test(ps._textBuffer.trimEnd()) || ps._textBuffer.endsWith('\n\n');
            chunks = endsClean ? sentences : sentences.slice(0, -1);
            const remainder = endsClean ? '' : sentences[sentences.length - 1];
            if (chunks.length === 0) return;
            ps._textBuffer = remainder;
        } else {
            chunks = [ps._textBuffer];
            ps._textBuffer = '';
        }

        const label = output.id || 'email';

        const renderStr = (tpl: string | undefined): string => {
            if (!tpl) return '';
            if (tpl.startsWith('{{context.') && tpl.endsWith('}}')) return ctx[tpl.slice(10, -2)] ?? '';
            return tpl;
        };

        for (const chunk of chunks) {
            const text = chunk.trim();
            if (!text) continue;
            console.log(`[ParserExecutor] Output(${label}): email to="${renderStr(to)}" subject="${renderStr(subject)}" (${text.length} chars)`);
            try {
                const emailBody: Record<string, unknown> = {
                    to: renderStr(to),
                    subject: renderStr(subject),
                    [bodyField || 'text']: text,
                };
                fetch(endpoint, {
                    method: 'POST',
                    headers: headers || { 'Content-Type': 'application/json' },
                    body: JSON.stringify(emailBody),
                }).catch(() => {});
            } catch { /* ignore */ }
        }
    }

    /**
     * Storage output: POST content to a storage endpoint (GridFS, S3, etc.)
     * and log the returned URL. Useful for persisting generated audio as
     * shareable files.
     */
    private async _flushStorageOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        ctx: Record<string, any>,
    ): Promise<void> {
        const { endpoint, headers, filenameTemplate, mimeType } = output;
        if (!endpoint) return;
        if (!ps._textBuffer || ps._textBuffer.length === 0) return;

        const text = ps._textBuffer;
        ps._textBuffer = '';

        const label = output.id || 'storage';

        const renderFilename = (tpl: string | undefined): string => {
            if (!tpl) return `parser-output-${Date.now()}`;
            return tpl.replace(/\{\{timestamp\}\}/g, String(Date.now()))
                      .replace(/\{\{context\.(\w+)\}\}/g, (_: string, k: string) => ctx[k] ?? '');
        };

        const filename = renderFilename(filenameTemplate);
        console.log(`[ParserExecutor] Output(${label}): storage upload "${filename}" mimeType="${mimeType || 'text/plain'}" (${text.length} chars)`);

        try {
            const storageBody: Record<string, unknown> = {
                filename,
                mimeType: mimeType || 'text/plain',
                content: text,
            };
            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: headers || { 'Content-Type': 'application/json' },
                body: JSON.stringify(storageBody),
            });
            if (resp.ok) {
                const result = await resp.json().catch(() => ({})) as any;
                const url = result?.url || result?.fileUrl || result?.id || '(no url returned)';
                console.log(`[ParserExecutor] Output(${label}): stored at ${url}`);
            } else {
                console.warn(`[ParserExecutor] Output(${label}): storage upload failed ${resp.status}`);
            }
        } catch (err: any) {
            console.warn(`[ParserExecutor] Output(${label}): storage upload error:`, err.message);
        }
    }

    /**
     * Subgraph output: invoke a graph when a pending tool call is dispatched.
     *
     * The parser checks `ps._pendingToolCall` (set by a preceding transform step
     * that parsed a tool_call event from the stream). It looks up the tool name in
     * `output.graphMapping` and calls executeGraph() with the matched graphId +
     * configOverrides + inputMapping.
     *
     * When `output.returnTo === 'session'`, the result is stored in
     * `this._parserState._subgraphResult` so the session layer can feed it back.
     */
    private async _flushSubgraphOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        _ctx: Record<string, any>,
    ): Promise<void> {
        const label = output.id || 'subgraph';

        if (!this._graphRegistry) {
            console.warn(`[ParserExecutor] subgraph output "${label}" — no graphRegistry available (pass _graphRegistry via setContext)`);
            return;
        }

        // Retrieve the pending tool call from parser state
        const pendingCall = ps._pendingToolCall as { name?: string; args?: Record<string, any> } | undefined;
        if (!pendingCall || !pendingCall.name) {
            console.warn(`[ParserExecutor] subgraph output "${label}" — no _pendingToolCall in parser state, skipping`);
            return;
        }

        const toolName: string = pendingCall.name;
        const toolArgs: Record<string, any> = pendingCall.args || {};

        // Resolve which graph to invoke
        const graphMapping: Record<string, { graphId: string; configOverrides?: Record<string, any>; inputMapping?: Record<string, string> }> = output.graphMapping || {};
        const mappedEntry = graphMapping[toolName];
        const resolvedGraphId: string | undefined = mappedEntry?.graphId || output.defaultGraphId;

        if (!resolvedGraphId) {
            console.warn(`[ParserExecutor] subgraph output "${label}" — tool "${toolName}" not in graphMapping and no defaultGraphId, skipping`);
            return;
        }

        console.log(`[ParserExecutor] subgraph output "${label}": dispatching tool "${toolName}" → graph "${resolvedGraphId}"${output.fireAndForget ? ' (fire-and-forget)' : ''}`);

        // Build the common execution helper (shared by both sync and async paths)
        // Standalone voice dispatch supplies its server-built parent. In a run the binding always wins.
        const { executeGraph } = await import('./graphExecutor');
        const invoke = () => executeGraph(stepConfig, fakeState, runtimeOverrides);
        const execute = () => this.serverParent && !currentInvocation() && !runIdentity()
            ? withServerIdentity(this.serverParent, invoke, this.sessionProfile) : invoke();
        const stepConfig = {
            graphId: resolvedGraphId,
            outputField: '_subgraphOutput',
            configOverrides: mappedEntry?.configOverrides,
            inputMapping: mappedEntry?.inputMapping,
        };

        const parentState = ps._parentState || {};
        const fakeState: Record<string, any> = markStateModelDriven({
            ...parentState,
            _graphRegistry: this._graphRegistry,
            _subgraphDepth: parentState._subgraphDepth ?? 0,
        });

        const runtimeOverrides = {
            input: toolArgs,
        };

        // Helper: publish result to stream:result:{sessionId} so the session
        // manager can feed it back to the realtime provider as context text.
        const publishStreamResult = (subgraphOutput: unknown): void => {
            const ctx = this._parserState._context || {};
            const sessionId: string | undefined = ctx.sessionId;
            const redis: any | undefined = ctx.redis;
            if (redis && sessionId) {
                const { StreamSessionKeys } = require('../../../streams/types');
                redis.publish(
                    StreamSessionKeys.result(sessionId),
                    JSON.stringify({ toolName, result: subgraphOutput }),
                ).catch(() => {});
            }
        };

        if (output.fireAndForget && !currentInvocation()) {
            // Don't await — run in background and publish result when done.
            // Clear the pending tool call immediately so the parser can continue.
            this._parserState._pendingToolCall = undefined;

            execute()
                .then((result: Record<string, any>) => {
                    const subgraphOutput = result['_subgraphOutput'];
                    console.log(`[ParserExecutor] subgraph output "${label}": async graph "${resolvedGraphId}" completed`);
                    publishStreamResult(subgraphOutput);
                })
                .catch((err: any) => {
                    console.error(`[ParserExecutor] subgraph output "${label}" — async graph "${resolvedGraphId}" failed:`, err.message);
                });
            return;
        }

        try {
            const result = await execute();
            const subgraphOutput = result['_subgraphOutput'];

            console.log(`[ParserExecutor] subgraph output "${label}": graph "${resolvedGraphId}" completed`);

            // Store result for session layer if requested
            if (output.returnTo === 'session') {
                this._parserState._subgraphResult = {
                    toolName,
                    graphId: resolvedGraphId,
                    output: subgraphOutput,
                    returnTo: output.returnTo,
                };
            }

            // Publish to stream result channel if sessionId is in context
            publishStreamResult(subgraphOutput);

            // Clear the pending tool call
            this._parserState._pendingToolCall = undefined;
        } catch (err: any) {
            console.error(`[ParserExecutor] subgraph output "${label}" — graph "${resolvedGraphId}" failed:`, err.message);
        }
    }

    /**
     * Stream output: forward parsed text directly to the client WebSocket via the
     * _wsSend callback injected through setContext({ _wsSend }).
     *
     * This is the canonical way for a parser node to route output back to the
     * connected client. When a parser is configured and has a 'stream' output,
     * the SessionManager will NOT also send directly to the WS (avoids duplicates).
     *
     * isFinal is true when called from flushText (end-of-turn), false during streaming.
     */
    private async _flushStreamOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        isFinal: boolean,
    ): Promise<void> {
        if (!this._wsSend) {
            console.warn(`[ParserExecutor] stream output "${output.id || 'stream'}" — no _wsSend callback (pass _wsSend via setContext)`);
            return;
        }
        const text: string = ps._textBuffer || ps._pendingText || '';
        if (!text) return;
        ps._textBuffer = '';
        const label = output.id || 'stream';
        console.log(`[ParserExecutor] Output(${label}): → WS "${text.substring(0, 60)}${text.length > 60 ? '...' : ''}" (${text.length} chars, isFinal=${isFinal})`);
        try {
            this._wsSend(text, isFinal);
        } catch (err: any) {
            console.warn(`[ParserExecutor] stream output "${label}" _wsSend failed:`, err.message);
        }
    }

    /**
     * Pub/sub output: POST to a relay endpoint that publishes to a Redis channel.
     * Semantically equivalent to http but with channel-oriented body construction.
     * Uses the same fire-and-forget pattern as the http output.
     */
    private async _flushPubsubOutput(
        output: Record<string, any>,
        ps: Record<string, any>,
        ctx: Record<string, any>,
    ): Promise<void> {
        const { endpoint, headers, body: bodyTemplate, channel, sentenceSplit } = output;
        if (!endpoint) return;
        if (!ps._textBuffer || ps._textBuffer.length === 0) return;

        let chunks: string[];
        if (sentenceSplit === true) {
            const boundaries = /(?<=[.!?])\s+|(?<=\.)\n|(?<=!)\n|(?<=\?)\n|(?<=—)\s+|(?<=:)\n|\n\n/;
            const sentences = ps._textBuffer.split(boundaries).filter((s: string) => s && s.trim().length > 2);
            if (sentences.length === 0) return;
            const endsClean = /[.!?—]\s*$/.test(ps._textBuffer.trimEnd()) || ps._textBuffer.endsWith('\n\n');
            chunks = endsClean ? sentences : sentences.slice(0, -1);
            const remainder = endsClean ? '' : sentences[sentences.length - 1];
            if (chunks.length === 0) return;
            ps._textBuffer = remainder;
        } else {
            chunks = [ps._textBuffer];
            ps._textBuffer = '';
        }

        const label = output.id || 'pubsub';

        const resolveChannel = (tpl: string | undefined): string => {
            if (!tpl) return '';
            if (tpl.startsWith('{{context.') && tpl.endsWith('}}')) return ctx[tpl.slice(10, -2)] ?? '';
            return tpl;
        };

        const resolvedChannel = resolveChannel(channel);

        for (const chunk of chunks) {
            const text = chunk.trim();
            if (!text) continue;
            console.log(`[ParserExecutor] Output(${label}): pubsub channel="${resolvedChannel}" (${text.length} chars)`);
            try {
                const renderedBody: Record<string, unknown> = {};
                if (bodyTemplate && typeof bodyTemplate === 'object') {
                    for (const [k, v] of Object.entries(bodyTemplate as Record<string, string>)) {
                        if (v === '{{text}}') renderedBody[k] = text;
                        else if (v === '{{channel}}') renderedBody[k] = resolvedChannel;
                        else if (typeof v === 'string' && v.startsWith('{{context.') && v.endsWith('}}')) {
                            renderedBody[k] = ctx[v.slice(10, -2)] ?? '';
                        } else {
                            renderedBody[k] = v;
                        }
                    }
                } else {
                    // Default pubsub body when no template specified
                    renderedBody.channel = resolvedChannel;
                    renderedBody.message = text;
                }
                fetch(endpoint, {
                    method: 'POST',
                    headers: headers || { 'Content-Type': 'application/json' },
                    body: JSON.stringify(renderedBody),
                }).catch(() => {});
            } catch { /* ignore */ }
        }
    }

    /**
     * Process a raw chunk from tool output.
     * Returns array of parsed content strings (may be 0, 1, or many).
     *
     * Calls are serialized via an internal promise chain — this is critical
     * for parsers with awaited tool steps (e.g. Discord sends). Without
     * serialization, concurrent invocations would interleave their mutations
     * to _parserState and cause duplicate messages, lost captured IDs, etc.
     */
    async processChunk(rawChunk: string, streamType?: string): Promise<any[]> {
        // Queue on the processing chain — each call waits for the previous
        const prev = this._processingChain;
        let resolveNext!: () => void;
        this._processingChain = new Promise<void>((resolve) => { resolveNext = resolve; });
        await prev;
        try {
            return await this._processChunkInternal(rawChunk, streamType);
        } finally {
            resolveNext();
        }
    }

    private async _processChunkInternal(rawChunk: string, _streamType?: string): Promise<any[]> {
        if (this._disabled) {
            // Passthrough mode after too many errors
            return rawChunk ? [rawChunk] : [];
        }

        if (!rawChunk) return [];

        this._buffer += rawChunk;
        const outputs: any[] = [];

        try {
            if (this.bufferMode === 'chunk') {
                // Process entire buffer as one unit
                const result = await this._processUnit(this._buffer);
                this._buffer = '';
                if (result != null) outputs.push(result);
                await this._flushOutputs();
            } else if (this.bufferMode === 'line') {
                // Split on newlines, process each complete line
                const lines = this._buffer.split('\n');
                // Keep the last element (may be incomplete line)
                this._buffer = lines.pop() || '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed && this.skipEmpty) continue;
                    const result = await this._processUnit(trimmed);
                    if (result != null) outputs.push(result);
                    // Voice mode: flush individual sentences after each event
                    await this._flushOutputs();
                }
            } else if (this.bufferMode === 'json') {
                // Try to parse buffer as JSON
                try {
                    const parsed = JSON.parse(this._buffer);
                    this._buffer = '';
                    const result = await this._processUnit(typeof parsed === 'string' ? parsed : JSON.stringify(parsed));
                    if (result != null) outputs.push(result);
                } catch {
                    // Not valid JSON yet, keep buffering
                    // But check for buffer overflow (1MB)
                    if (this._buffer.length > 1024 * 1024) {
                        console.warn('[ParserExecutor] Buffer overflow (1MB), flushing');
                        this._buffer = '';
                    }
                }
            }
        } catch (err: any) {
            console.warn('[ParserExecutor] processChunk error:', err.message || err);
            this._consecutiveErrors++;
            if (this._consecutiveErrors >= this._maxErrors) {
                console.error(`[ParserExecutor] ${this._maxErrors} consecutive errors, switching to passthrough`);
                this._disabled = true;
            }
        }

        return outputs;
    }

    /**
     * Flush any remaining buffer content (end of stream).
     * Serialized on the same chain as processChunk.
     */
    async flush(): Promise<any> {
        const prev = this._processingChain;
        let resolveNext!: () => void;
        this._processingChain = new Promise<void>((resolve) => { resolveNext = resolve; });
        await prev;
        try {
            return await this._flushInternal();
        } finally {
            resolveNext();
        }
    }

    private async _flushInternal(): Promise<any> {
        if (!this._buffer || this._disabled) {
            const remaining = this._buffer;
            this._buffer = '';
            return remaining || null;
        }

        try {
            const result = await this._processUnit(this._buffer.trim());
            this._buffer = '';
            return result;
        } catch {
            const remaining = this._buffer;
            this._buffer = '';
            return remaining || null;
        }
    }

    /**
     * Process a single complete unit through the parser steps.
     */
    private async _processUnit(unit: string): Promise<any> {
        if (!unit && this.skipEmpty) return null;

        // Build minimal state for parser steps.
        // `_secrets` is the run's resolved secret map, so a parser step names a
        // credential as `{{state._secrets.NAME}}` instead of embedding it in the
        // node document (see SECRET_REF_RE).
        const state: Record<string, any> = {
            [this.inputField]: unit,
            _parserState: this._parserState,
            _secrets: this._secrets,
            [this.outputField]: null,
        };

        try {
            // Execute each step in sequence
            for (const step of this.steps) {
                if (step.type === 'transform') {
                    // Check condition if present (transform steps can have conditions too)
                    const tCondition = (step as any).condition;
                    if (tCondition) {
                        try {
                            const ok = Boolean(resolveValue(tCondition, state));
                            if (!ok) continue;
                        } catch {
                            continue;
                        }
                    }
                    const { executeTransform } = require('./transformExecutor');
                    const result = await withoutStateIdentity(() => executeTransform(step.config, state));
                    // Merge result into state — with special handling for nested
                    // paths like `_parserState.X` that should be written into the
                    // actual _parserState object (transformExecutor returns these
                    // as flat keys with dots in the name).
                    if (result && typeof result === 'object') {
                        for (const [key, value] of Object.entries(result)) {
                            if (key.startsWith('_parserState.')) {
                                const path = key.substring('_parserState.'.length).split('.');
                                let cur: any = this._parserState;
                                for (let i = 0; i < path.length - 1; i++) {
                                    if (!Object.prototype.hasOwnProperty.call(cur, path[i]) || cur[path[i]] == null || typeof cur[path[i]] !== 'object') cur[path[i]] = {};
                                    cur = cur[path[i]];
                                }
                                cur[path[path.length - 1]] = value;
                            } else {
                                state[key] = value;
                            }
                        }
                    }
                } else if (step.type === 'conditional') {
                    const { executeConditional } = require('./conditionalExecutor');
                    const result = executeConditional(step.config, state);
                    if (result && typeof result === 'object') {
                        Object.assign(state, stepUpdates(result));
                    }
                } else if (step.type === 'tool' && this._executeTool) {
                    // Check condition if present
                    const condition = (step as any).condition;
                    if (condition) {
                        try {
                            const ok = Boolean(resolveValue(condition, state));
                            if (!ok) continue;
                        } catch (condErr: any) {
                            console.warn(`[ParserExecutor] Condition eval error: ${condErr.message}`);
                            continue;
                        }
                    }
                    // Render parameters from state
                    const toolConfig = (step as any).config || {};
                    const toolName = renderTemplate(toolConfig.toolName || '', state);
                    // renderParameters (not a flat loop) so nested objects — an
                    // http tool's `headers`, say — are rendered too; that is where
                    // a credential reference has to live.
                    const rendered: Record<string, any> = renderParameters(toolConfig.parameters || {}, state);
                    // Log the tool call for diagnostics (parser tool steps don't
                    // show up in the ToolExecutor's normal logging path).
                    console.log(`[ParserExecutor] tool step: ${toolName} params=${this._redactSecrets(JSON.stringify(rendered)).substring(0, 400)}`);
                    // If outputField is specified, await the result and store it in _parserState.
                    // Otherwise fire-and-forget (doesn't block parser processing).
                    const outputField = toolConfig.outputField;
                    if (outputField) {
                        try {
                            const result = await this._executeTool(toolName, rendered);
                            const toolError = getToolResultErrorMessage(result, toolName, 'Parser');
                            if (toolError) {
                                throw new Error(toolError);
                            }
                            // Unwrap common result shapes: MCP { content: [{text: jsonStr}] } or plain
                            let extracted: any = result;
                            if (result && typeof result === 'object' && Array.isArray((result as any).content)) {
                                const textBlock = (result as any).content.find((b: any) => b?.type === 'text');
                                if (textBlock?.text) {
                                    try { extracted = JSON.parse(textBlock.text); } catch { extracted = textBlock.text; }
                                }
                            }
                            // Store at the path in _parserState
                            const setPath = (obj: any, path: string, val: any) => {
                                const keys = path.split('.');
                                let cur = obj;
                                for (let i = 0; i < keys.length - 1; i++) {
                                    if (!Object.prototype.hasOwnProperty.call(cur, keys[i]) || cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
                                    cur = cur[keys[i]];
                                }
                                cur[keys[keys.length - 1]] = val;
                            };
                            const updates = stepUpdates({ [outputField]: extracted }, [], state);
                            for (const [path, value] of Object.entries(updates)) {
                                setPath(this._parserState, path, value);
                                console.log(`[ParserExecutor] tool step ${toolName} → ${path}: ${JSON.stringify(value)?.substring(0, 200)}`);
                            }
                        } catch (err: any) {
                            if (err instanceof ReservedFieldError) throw err;
                            console.warn(`[ParserExecutor] Tool step "${toolName}" failed:`, err.message);
                        }
                    } else {
                        this._executeTool(toolName, rendered).then((result: any) => {
                            const toolError = getToolResultErrorMessage(result, toolName, 'Parser');
                            if (toolError) {
                                throw new Error(toolError);
                            }
                        }).catch((err: any) => {
                            console.warn(`[ParserExecutor] Tool step "${toolName}" failed:`, err.message);
                        });
                    }
                }
            }

            // Extract output
            const output = state[this.outputField];

            if (output == null || (this.skipEmpty && output === '')) {
                return null;
            }

            this._consecutiveErrors = 0; // Reset on success
            // Return as-is — strings, arrays, and objects are all valid
            // The toolExecutor handles routing based on type
            return output;
        } catch (err: any) {
            if (err instanceof ReservedFieldError) throw err;
            console.warn(`[ParserExecutor] Step execution error: ${err.message || err}`);
            this._consecutiveErrors++;
            if (this._consecutiveErrors >= this._maxErrors) {
                console.error(`[ParserExecutor] Too many errors, disabling parser`);
                this._disabled = true;
            }
            return null;
        }
    }
}
