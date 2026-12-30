/** MCP hints for the strongest effect supported by a tool, across all arguments. */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

// Most tools reach a service or a user's environment. Only promise idempotence
// when repeating the same call needs no optional deduplication key.
interface Options {
  openWorld?: boolean;
  idempotent?: boolean;
}

export function reads({ openWorld = true }: Pick<Options, 'openWorld'> = {}): ToolAnnotations {
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld };
}

export function changes({ openWorld = true, idempotent = false }: Options = {}): ToolAnnotations {
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: openWorld };
}

export function destroys({ openWorld = true, idempotent = false }: Options = {}): ToolAnnotations {
  return { readOnlyHint: false, destructiveHint: true, idempotentHint: idempotent, openWorldHint: openWorld };
}
