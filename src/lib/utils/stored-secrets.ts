/**
 * Shared secret masking and write-back preservation for stored documents.
 *
 * Used by native tools that return or update stored definitions (automations,
 * graphs, nodes, neurons, streams, environments, workspaces, state, runs,
 * logs, conversations, documents, tasks).
 *
 * Detection priority:
 *   1. Field meaning in a schema when available (explicit JSON Schema /
 *      inputSchema / parameter definitions, or built-in document semantics
 *      such as webhook trigger configs, HTTP headers, environment maps, and
 *      secret containers).
 *   2. Generic field-name matching (no provider-specific names or prefixes).
 *   3. Generic credential patterns in strings (PEM private keys, URL logins,
 *      sensitive URL query parameters, HTTP auth schemes, JWTs, and key=value
 *      secret assignments).
 *
 * Write-back preservation:
 *   When an agent reads a masked definition and writes it back containing the
 *   mark (`[set]`), `preserveStoredSecrets` / `preservePatchOps` restores the
 *   existing stored secret values (or drops no-op marked updates) so real
 *   secrets are never overwritten with the mark.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** Sentinel mark indicating that a secret value is set without revealing any part of it. */
export const SECRET_SET_MARK = '[set]';

export type StoredDocumentType =
  | 'automation'
  | 'graph'
  | 'node'
  | 'neuron'
  | 'stream'
  | 'stream_session'
  | 'environment'
  | 'workspace'
  | 'state'
  | 'run'
  | 'log'
  | 'conversation'
  | 'document'
  | 'task'
  | 'generic';

export interface MaskStoredSecretsOptions {
  /** Optional explicit schema (JSON Schema object, inputSchema array, or parameter map). */
  schema?: unknown;
  /** Optional hint for known stored document layouts. */
  documentType?: StoredDocumentType;
  /** Optional root field name when masking a standalone value (e.g. a single state key). */
  rootKey?: string;
}

export interface PreserveStoredSecretsOptions {
  /** Optional explicit schema for the document being written. */
  schema?: unknown;
  /** Optional hint for known stored document layouts. */
  documentType?: StoredDocumentType;
  /** Optional root field name when preserving a standalone value. */
  rootKey?: string;
}

export interface PatchOpLike {
  op: 'set' | 'append' | 'prepend' | 'merge' | 'remove' | 'inc';
  path: string;
  value?: unknown;
}

// ---------------------------------------------------------------------------
// Normalization & word splitting
// ---------------------------------------------------------------------------

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Semantic key categories (generic, provider-agnostic)
// ---------------------------------------------------------------------------

/** Field names that refer to secret references, counts, or metadata rather than secret values. */
const NON_SECRET_METADATA_EXACT = new Set([
  'secretname',
  'secretnames',
  'secretref',
  'secretrefs',
  'secretid',
  'secretids',
  'secretkeyname',
  'secretkeynames',
  'secretcount',
  'hassecret',
  'hassecrets',
  'issecret',
  'secretrequired',
  'apikeyname',
  'apikeyref',
  'apikeyenv',
  'apikeyenvvar',
  'hasapikey',
  'tokenname',
  'tokenref',
  'tokentype',
  'tokenendpoint',
  'tokenurl',
  'tokencount',
  'hastoken',
  'passwordpolicy',
  'passwordrequired',
  'haspassword',
  'sshkeypath',
  'privatekeypath',
  'keypath',
  'certpath',
  'publickey',
  'publickeys',
  'keycount',
  'keysonly',
  'keysset',
  'keyspreserved',
  'checkoutkey',
  'idempotencykey',
  'sortkey',
  'partitionkey',
  'foreignkey',
  'primarykey',
  'routingkey',
  'cachekey',
  'hotkey',
  'shortcutkey',
  'keyboardkey',
  'authtype',
  'authmode',
  'authmethod',
  'authscheme',
  'authheadername',
  'signatureheader',
  'signaturealgorithm',
  'headername',
  'environmentid',
  'envname',
  'nodeenv',
  'holder',
]);

/** Suffix words that turn a secret-adjacent field name into metadata (not the secret itself). */
const METADATA_SUFFIX_WORDS = new Set([
  'name',
  'names',
  'ref',
  'refs',
  'path',
  'paths',
  'dir',
  'count',
  'counts',
  'length',
  'size',
  'limit',
  'max',
  'min',
  'timeout',
  'ttl',
  'expiry',
  'expiresat',
  'createdat',
  'updatedat',
  'algorithm',
  'alg',
  'headername',
  'type',
  'mode',
  'method',
  'scheme',
  'status',
  'enabled',
  'required',
  'optional',
  'format',
  'encoding',
  'version',
  'label',
  'description',
  'hint',
  'policy',
  'rules',
  'field',
  'fields',
  'endpoint',
  'url',
  'uri',
]);

/** Exact normalized names that denote a secret value or secret container. */
const SENSITIVE_EXACT_KEYS = new Set([
  'secret',
  'secrets',
  'secretvalue',
  'secretvalues',
  'secretdata',
  'secretmap',
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'passphrases',
  'pwd',
  'pin',
  'token',
  'tokens',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'bearertoken',
  'servicetoken',
  'bottoken',
  'webhooktoken',
  'verificationtoken',
  'signingtoken',
  'csrftoken',
  'xsrftoken',
  'registrationtoken',
  'apikey',
  'apikeys',
  'privatekey',
  'privatekeys',
  'secretkey',
  'secretkeys',
  'signingkey',
  'signingkeys',
  'authkey',
  'authkeys',
  'accesskey',
  'accesskeys',
  'accesskeyid',
  'secretaccesskey',
  'sshkey',
  'sshkeys',
  'resolvedsshkey',
  'clientsecret',
  'clientsecrets',
  'clientkey',
  'masterkey',
  'encryptionkey',
  'decryptionkey',
  'sessionkey',
  'internalkey',
  'servicekey',
  'sharedkey',
  'presharedkey',
  'webhookkey',
  'webhooksecret',
  'webhooksecrets',
  'signingsecret',
  'signingsecrets',
  'hmacsecret',
  'hmackey',
  'jwtsecret',
  'jwtkey',
  'appsecret',
  'appkey',
  'consumerkey',
  'consumersecret',
  'verificationkey',
  'licensekey',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'cookies',
  'credential',
  'credentials',
  'bearer',
  'basicauth',
]);

/** Final word that indicates a secret value (e.g. `myWebhookSecret`, `deploy_token`). */
const SENSITIVE_LAST_WORDS = new Set([
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'passphrases',
  'token',
  'tokens',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'authorization',
]);

/** Modifier word immediately before `key` / `keys` indicating secret key material. */
const SENSITIVE_KEY_MODIFIERS = new Set([
  'api',
  'private',
  'secret',
  'signing',
  'auth',
  'access',
  'ssh',
  'client',
  'master',
  'encryption',
  'decryption',
  'session',
  'internal',
  'service',
  'shared',
  'preshared',
  'webhook',
  'hmac',
  'jwt',
  'app',
  'consumer',
  'verification',
  'license',
  'bearer',
]);

/** Container keys whose child object/array holds HTTP headers. */
const HEADERS_CONTAINER_KEYS = new Set([
  'headers',
  'defaultheaders',
  'authheaders',
  'requestheaders',
  'webhookheaders',
  'httpheaders',
  'customheaders',
]);

/** Container keys whose plain-object/array value holds environment variable key-value pairs. */
const ENV_MAP_CONTAINER_KEYS = new Set([
  'env',
  'envvars',
  'environmentvariables',
]);

/** Container keys whose entries are secret values (maps, arrays, or rotation objects). */
const SECRET_CONTAINER_KEYS = new Set([
  'secrets',
  'secretvalues',
  'secretmap',
  'credentials',
  'dbcredentials',
  'authcredentials',
  'apikeys',
  'webhooksecrets',
  'signingsecrets',
  'privatekeys',
  'passwords',
  'passphrases',
]);

/** Keys inside a secret rotation object (e.g. `{ id, value, active, createdAt }`) that are metadata, not the secret value. */
const SECRET_ENTRY_METADATA_KEYS = new Set([
  'id',
  'keyid',
  'secretid',
  'name',
  'label',
  'description',
  'active',
  'enabled',
  'primary',
  'status',
  'version',
  'algorithm',
  'alg',
  'header',
  'headername',
  'encoding',
  'format',
  'createdat',
  'updatedat',
  'expiresat',
  'rotatedat',
  'lastusedat',
]);

/** Keys inside an `auth` config object that describe the auth scheme rather than credentials. */
const AUTH_OBJECT_METADATA_KEYS = new Set([
  'type',
  'scheme',
  'mode',
  'method',
  'in',
  'placement',
  'header',
  'headername',
  'param',
  'paramname',
  'prefix',
  'algorithm',
  'alg',
  'enabled',
  'required',
  'scope',
  'scopes',
  'audience',
  'issuer',
  'tokenurl',
  'authurl',
  'authorizationurl',
]);

/** Sensitive HTTP header names (normalized). */
const SENSITIVE_HEADER_EXACT = new Set([
  'authorization',
  'proxyauthorization',
  'wwwauthenticate',
  'proxyauthenticate',
  'cookie',
  'setcookie',
  'xapikey',
  'apikey',
  'xauthtoken',
  'xaccesstoken',
  'xrefreshtoken',
  'xsecret',
  'xsecretkey',
  'xwebhooksecret',
  'xwebhooktoken',
  'xwebhookkey',
  'xsigningsecret',
  'xsigningkey',
  'xhubsignature',
  'xhubsignature256',
  'xsignature',
  'xsignature256',
  'xinternalkey',
  'xservicekey',
  'xtoken',
  'xsessiontoken',
  'xcsrftoken',
  'xxsrftoken',
  'xclientsecret',
  'xpassword',
  'xpassphrase',
  'xprivatekey',
  'xauth',
  'xcredentials',
  'xmasterkey',
  'xencryptionkey',
  'xbearer',
  'privatetoken',
  'accesstoken',
  'authtoken',
  'webhooksecret',
  'signingsecret',
]);

/**
 * Numeric usage counters (`inputTokens`, `outputTokens`, `maxTokens`,
 * `tokens: { input, output, total }`) are counts, not credentials.
 */
function isTokenCount(key: string, value: unknown): boolean {
  const norm = normalizeKey(key);
  if (!norm.endsWith('tokens')) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (norm === 'tokens' && value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.values(value as Record<string, unknown>);
    return entries.length > 0 && entries.every((v) => typeof v === 'number' && Number.isFinite(v));
  }
  return false;
}

/**
 * Decide by field name alone whether a field carries a secret.
 * Strictly generic (no provider names).
 */
export function isSensitiveFieldName(key: string, value?: unknown): boolean {
  if (!key) return false;
  const norm = normalizeKey(key);
  if (!norm) return false;

  if (NON_SECRET_METADATA_EXACT.has(norm)) return false;
  if (value !== undefined && isTokenCount(key, value)) return false;

  // Boolean capability/presence flags like `hasSecret`, `isSecret`, `requireAuth`
  if (typeof value === 'boolean' && (norm.startsWith('has') || norm.startsWith('is') || norm.endsWith('enabled') || norm.endsWith('required'))) {
    return false;
  }

  if (SENSITIVE_EXACT_KEYS.has(norm)) return true;

  const words = splitKeyWords(key);
  if (words.length === 0) return false;

  const last = words[words.length - 1];
  const prev = words.length >= 2 ? words[words.length - 2] : '';

  // Never treat reference/metadata suffixes as secret values
  if (METADATA_SUFFIX_WORDS.has(last)) return false;

  // Explicit `publicKey` / `publicKeys` are not private secrets
  if (prev === 'public' && (last === 'key' || last === 'keys')) return false;

  if (SENSITIVE_LAST_WORDS.has(last)) return true;

  if ((last === 'key' || last === 'keys') && SENSITIVE_KEY_MODIFIERS.has(prev)) {
    return true;
  }

  if (words.length >= 3 && last === 'id' && prev === 'key' && words[words.length - 3] === 'access') {
    return true;
  }

  if (words.includes('bearer') && !METADATA_SUFFIX_WORDS.has(last)) return true;
  if (words.includes('passphrase') || words.includes('passwd')) return true;

  // Normalized suffix fallbacks for concatenated keys without camelCase/underscores
  if (
    norm.endsWith('secret') ||
    norm.endsWith('secrets') ||
    norm.endsWith('password') ||
    norm.endsWith('passwords') ||
    norm.endsWith('passwd') ||
    norm.endsWith('passphrase') ||
    norm.endsWith('token') ||
    norm.endsWith('tokens') ||
    norm.endsWith('credential') ||
    norm.endsWith('credentials') ||
    norm.endsWith('apikey') ||
    norm.endsWith('apikeys') ||
    norm.endsWith('privatekey') ||
    norm.endsWith('sshkey') ||
    norm.endsWith('secretkey') ||
    norm.endsWith('signingkey') ||
    norm.endsWith('authkey') ||
    norm.endsWith('accesskey') ||
    norm.endsWith('masterkey') ||
    norm.endsWith('encryptionkey') ||
    norm.endsWith('sessionkey') ||
    norm.endsWith('internalkey') ||
    norm.endsWith('servicekey') ||
    norm.endsWith('webhookkey')
  ) {
    return true;
  }

  return false;
}

/** Decide whether an HTTP header name is sensitive. */
export function isSensitiveHeaderName(headerName: string): boolean {
  const norm = normalizeKey(headerName);
  if (!norm) return false;
  if (SENSITIVE_HEADER_EXACT.has(norm)) return true;
  if (isSensitiveFieldName(headerName)) return true;

  const words = splitKeyWords(headerName);
  const last = words[words.length - 1] ?? '';
  if (last === 'signature' || last === 'auth' || last === 'cookie') return true;
  if (words.includes('signature') && (last === '256' || last === '512' || last === '1' || last === 'hmac')) {
    return true;
  }
  if (last === 'key' && (words[0] === 'x' || words.includes('auth') || words.includes('api') || words.includes('secret') || words.includes('webhook'))) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Schema inspection helpers (JSON Schema + inputSchema[] + parameter maps)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is AnyObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

/** True when a schema entry explicitly marks a field as secret/password/sensitive. */
export function isSchemaFieldSecret(schemaNode: unknown): boolean {
  if (!isPlainObject(schemaNode)) return false;
  if (schemaNode.secret === true || schemaNode.sensitive === true) return true;
  if (schemaNode['x-secret'] === true || schemaNode['x-sensitive'] === true) return true;
  if (schemaNode.writeOnly === true) return true;
  const fmt = typeof schemaNode.format === 'string' ? schemaNode.format.toLowerCase() : '';
  if (fmt === 'password' || fmt === 'secret') return true;
  const typ = typeof schemaNode.type === 'string' ? schemaNode.type.toLowerCase() : '';
  if (typ === 'password' || typ === 'secret') return true;
  if (typeof schemaNode.role === 'string' && schemaNode.role.toLowerCase() === 'secret') return true;
  return false;
}

/** Extract a JSON-Schema-like property lookup map from any supported schema format. */
function schemaPropertiesMap(schema: unknown): Record<string, AnyObject> | null {
  if (!schema) return null;

  // Array-style inputSchema: [{ key, name, type, secret, sensitive, writeOnly, format, ... }]
  if (Array.isArray(schema)) {
    const map: Record<string, AnyObject> = {};
    for (const entry of schema) {
      if (!isPlainObject(entry)) continue;
      const fieldKey =
        typeof entry.key === 'string' && entry.key.trim()
          ? entry.key.trim()
          : typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : '';
      if (fieldKey) map[fieldKey] = entry;
    }
    return Object.keys(map).length > 0 ? map : null;
  }

  if (!isPlainObject(schema)) return null;

  // Standard JSON Schema with `properties` (and optional `allOf`/`anyOf`/`oneOf`)
  const merged: Record<string, AnyObject> = {};
  if (isPlainObject(schema.properties)) {
    for (const [k, v] of Object.entries(schema.properties)) {
      if (isPlainObject(v)) merged[k] = v;
    }
  }
  for (const compositeKey of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[compositeKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        const sub = schemaPropertiesMap(branch);
        if (sub) {
          for (const [k, v] of Object.entries(sub)) {
            if (!merged[k] || isSchemaFieldSecret(v)) merged[k] = v;
          }
        }
      }
    }
  }
  if (Object.keys(merged).length > 0) return merged;

  // Parameter-map shape (e.g. NodeConfig.parameters: { apiKey: { type: 'password', default: '...' } })
  const values = Object.values(schema);
  if (
    values.length > 0 &&
    values.every((v) => isPlainObject(v) && ('type' in v || 'default' in v || 'secret' in v || 'sensitive' in v || 'format' in v || 'writeOnly' in v))
  ) {
    return schema as Record<string, AnyObject>;
  }

  return null;
}

function childSchemaForKey(schema: unknown, key: string): unknown {
  if (!schema) return undefined;
  const props = schemaPropertiesMap(schema);
  if (props && Object.prototype.hasOwnProperty.call(props, key)) {
    return props[key];
  }
  if (isPlainObject(schema) && isPlainObject(schema.additionalProperties)) {
    return schema.additionalProperties;
  }
  return undefined;
}

function itemSchemaForArray(schema: unknown): unknown {
  if (!isPlainObject(schema)) return undefined;
  if (isPlainObject(schema.items)) return schema.items;
  return undefined;
}

// ---------------------------------------------------------------------------
// Generic string masking (bounded regexes, linear time, zero provider names)
// ---------------------------------------------------------------------------

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*/g;

/** Matches `scheme://userinfo@` (never crosses `/`, quotes, angle brackets, or whitespace). */
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/"'<>@]{1,512})@/gi;

/** Matches `?key=value` or `&key=value` in URLs. */
const URL_QUERY_PARAM_RE = /([?&])([A-Za-z][A-Za-z0-9_.-]{0,63})(=)([^&\s"'<>#]{1,2048})/g;

/** Generic RFC 7519 JWT (three dot-separated base64url segments starting with JSON header `eyJ`). */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,1024}\.eyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,1024}\b/g;

/** Header-style `Authorization: <scheme> <credential>` (plain or JSON-quoted) inside free text. */
const AUTH_HEADER_LINE_RE =
  /((?:["']?)\b(?:Proxy-)?Authorization(?:["']?)\s{0,4}:\s{0,4}["']?)(Bearer|Basic|Digest|Token|ApiKey|HMAC|OAuth)\s+([^\s"'`,;}\]]{1,2048})/gi;

/** Standalone `Bearer <token>` / `Basic <base64>` / `Digest <...>` in free text. */
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Digest)\s+([A-Za-z0-9._~+/=-]{4,2048})/gi;

/** Header-like `X-Api-Key: value` / `key=value` / `"key": "value"` in free text. */
const KEY_VALUE_RE =
  /(["']?)([A-Za-z][A-Za-z0-9_.-]{0,63})\1(\s{0,4}[:=]\s{0,4})(["']?)([^\s"',;}\]]{1,4096})\4/g;

const AUTH_PROSE_STOPWORDS = new Set([
  'token',
  'tokens',
  'auth',
  'authentication',
  'authorization',
  'header',
  'headers',
  'scheme',
  'credential',
  'credentials',
  'mode',
  'type',
  'value',
  'values',
  'string',
  'prefix',
  'format',
  'optional',
  'required',
  'first',
  'only',
  'setup',
  'usage',
  'config',
  'configuration',
  'plan',
  'tier',
  'flow',
  'example',
  'support',
  'access',
  'check',
  'info',
  'details',
  'the',
  'and',
  'for',
  'with',
  'from',
]);

function looksLikeStandaloneAuthCredential(scheme: string, value: string): boolean {
  if (value === SECRET_SET_MARK) return false;
  if (AUTH_PROSE_STOPWORDS.has(value.toLowerCase())) return false;
  if (scheme.toLowerCase() === 'basic') {
    // Base64 credential blobs carry digits, mixed case, padding `=`, or `+`/`/`
    if (value.length < 8) return false;
    return /[0-9=+/]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));
  }
  // Bearer / Digest: credential if >= 8 chars or has token punctuation/digits
  return value.length >= 8 || /[0-9._~+/=-]/.test(value);
}

/**
 * Credential-shaped heuristic for `key=value` in free text so code/prose
 * (`token: string`, `apiKey: config.apiKey`, `totalTokens: 42`) passes through.
 */
function looksLikeInlineSecretValue(val: string): boolean {
  if (val === SECRET_SET_MARK) return false;
  if (val.length < 6) return false;
  // Code references like `process.env.TOKEN`, `state.data.token`, `config.apiKey`
  if (/^(?:process\.env|state|config|ctx|context|params|args|input|data|env|this)\./i.test(val)) return false;
  // Template expressions like `{{state.data.token}}`
  if (val.startsWith('{{') && val.endsWith('}}')) return false;
  // Plain numbers or JS literals / type names
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return false;
  if (/^(?:true|false|null|undefined|string|number|boolean|object|unknown|any|void|never)$/i.test(val)) return false;
  // Must carry a digit or mixed token characters (`-`, `_`, `.`, `/`, `+`, `=`) or high length
  return /\d/.test(val) || (val.length >= 16 && /[A-Z]/.test(val) && /[a-z]/.test(val)) || (val.length >= 8 && /[_/+=]/.test(val));
}

/** True when a header value starts with an HTTP auth scheme (Bearer, Basic, etc.). */
const HEADER_AUTH_VALUE_RE = /^(Bearer|Basic|Digest|Token|ApiKey|HMAC|OAuth)\s+\S+/i;

/** Mask URL logins and sensitive query params inside a string. */
function maskUrlsInString(input: string): string {
  let out = input;
  if (out.includes('://')) {
    out = out.replace(URL_USERINFO_RE, (match, scheme: string, userinfo: string) => {
      if (userinfo === SECRET_SET_MARK) return match;
      // Preserve conventional passwordless SSH git remote `ssh://git@host/...`
      if (scheme.toLowerCase() === 'ssh://' && userinfo === 'git') return match;
      return `${scheme}${SECRET_SET_MARK}@`;
    });
  }
  if (out.includes('?') || out.includes('&')) {
    out = out.replace(URL_QUERY_PARAM_RE, (match, sep: string, param: string, eq: string, val: string) => {
      if (val === SECRET_SET_MARK) return match;
      if (!isSensitiveFieldName(param)) return match;
      return `${sep}${param}${eq}${SECRET_SET_MARK}`;
    });
  }
  return out;
}

/** Mask generic secret patterns inside an arbitrary string. */
export function maskSecretsInString(value: string): string {
  if (!value || value === SECRET_SET_MARK) return value;
  let out = value;

  if (out.includes('-----BEGIN')) {
    out = out.replace(PRIVATE_KEY_RE, SECRET_SET_MARK).replace(PRIVATE_KEY_HEADER_RE, SECRET_SET_MARK);
  }
  if (out.includes('://') || out.includes('?') || out.includes('&')) {
    out = maskUrlsInString(out);
  }
  if (/authorization/i.test(out)) {
    out = out.replace(AUTH_HEADER_LINE_RE, `$1$2 ${SECRET_SET_MARK}`);
  }
  if (out.includes(':') || out.includes('=')) {
    out = out.replace(KEY_VALUE_RE, (match, q1: string, key: string, sep: string, q2: string, val: string) => {
      if (!isSensitiveFieldName(key) && !isSensitiveHeaderName(key)) return match;
      if (!looksLikeInlineSecretValue(val)) return match;
      return `${q1}${key}${q1}${sep}${q2}${SECRET_SET_MARK}${q2}`;
    });
  }
  if (/bearer|basic|digest/i.test(out)) {
    out = out.replace(AUTH_SCHEME_RE, (match, scheme: string, cred: string) => {
      if (!looksLikeStandaloneAuthCredential(scheme, cred)) return match;
      return `${scheme} ${SECRET_SET_MARK}`;
    });
  }
  if (out.includes('eyJ')) {
    out = out.replace(JWT_RE, SECRET_SET_MARK);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Leaf / container masking helpers
// ---------------------------------------------------------------------------

function isEmptySecretValue(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

/**
 * Mask a value known to be a secret (either by schema or by field name).
 * - Empty (`null` / `undefined` / `""`) stays empty (not set).
 * - Non-empty primitives become `SECRET_SET_MARK`.
 * - Objects/arrays keep their structural shape (keys / rotation metadata) while
 *   replacing every non-empty secret leaf with `SECRET_SET_MARK`.
 */
function maskSecretValue(value: unknown, seen: WeakSet<object>, preserveEntryMetadata = false): unknown {
  if (isEmptySecretValue(value)) return value;
  if (typeof value !== 'object') return SECRET_SET_MARK;
  if (value instanceof Date) return SECRET_SET_MARK;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => {
      if (isEmptySecretValue(item)) return item;
      if (typeof item !== 'object') return SECRET_SET_MARK;
      return maskSecretValue(item, seen, true);
    });
  }

  const obj = value as AnyObject;
  const keys = Object.keys(obj);
  if (keys.length === 0) return {};

  // Detect whether this object is a rotation/descriptor entry (e.g. `{ id, value, active }`)
  // vs a flat secret map (e.g. `{ primary: "s1", secondary: "s2" }`).
  const hasDescriptorShape =
    preserveEntryMetadata &&
    keys.some((k) => SECRET_ENTRY_METADATA_KEYS.has(normalizeKey(k))) &&
    keys.some((k) => {
      const n = normalizeKey(k);
      return n === 'value' || n === 'secret' || n === 'token' || n === 'key' || n === 'password' || isSensitiveFieldName(k);
    });

  const out: AnyObject = {};
  for (const [k, v] of Object.entries(obj)) {
    if (hasDescriptorShape && SECRET_ENTRY_METADATA_KEYS.has(normalizeKey(k))) {
      out[k] = typeof v === 'string' ? maskSecretsInString(v) : v;
    } else {
      out[k] = maskSecretValue(v, seen, false);
    }
  }
  return out;
}

/** Mask an environment variable map (`Record<string, string>` or `Array<{ name|key, value }>`). */
function maskEnvContainer(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskSecretsInString(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (!isPlainObject(entry)) {
        return typeof entry === 'string' ? maskSecretsInString(entry) : entry;
      }
      const next: AnyObject = { ...entry };
      if ('value' in next && !isEmptySecretValue(next.value)) {
        next.value = SECRET_SET_MARK;
      }
      return next;
    });
  }

  const out: AnyObject = {};
  for (const [k, v] of Object.entries(value as AnyObject)) {
    if (isEmptySecretValue(v)) {
      out[k] = v;
    } else if (typeof v === 'object') {
      out[k] = maskSecretValue(v, seen, false);
    } else {
      out[k] = SECRET_SET_MARK;
    }
  }
  return out;
}

/** Mask an HTTP headers map (`Record<string, string>`) or header array (`[{ name|key, value }]`). */
function maskHeadersContainer(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskSecretsInString(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (!isPlainObject(entry)) {
        return typeof entry === 'string' ? maskSecretsInString(entry) : entry;
      }
      const headerName =
        typeof entry.name === 'string'
          ? entry.name
          : typeof entry.key === 'string'
            ? entry.key
            : '';
      const next: AnyObject = { ...entry };
      if ('value' in next && !isEmptySecretValue(next.value)) {
        if (
          (headerName && isSensitiveHeaderName(headerName)) ||
          (typeof next.value === 'string' && HEADER_AUTH_VALUE_RE.test(next.value.trim()))
        ) {
          next.value = SECRET_SET_MARK;
        } else if (typeof next.value === 'string') {
          next.value = maskSecretsInString(next.value);
        }
      }
      return next;
    });
  }

  const out: AnyObject = {};
  for (const [headerName, headerVal] of Object.entries(value as AnyObject)) {
    if (isEmptySecretValue(headerVal)) {
      out[headerName] = headerVal;
    } else if (isSensitiveHeaderName(headerName)) {
      out[headerName] = typeof headerVal === 'object' ? maskSecretValue(headerVal, seen, false) : SECRET_SET_MARK;
    } else if (typeof headerVal === 'string') {
      if (HEADER_AUTH_VALUE_RE.test(headerVal.trim())) {
        out[headerName] = SECRET_SET_MARK;
      } else {
        out[headerName] = maskSecretsInString(headerVal);
      }
    } else if (typeof headerVal === 'object') {
      out[headerName] = maskHeadersContainer(headerVal, seen);
    } else {
      out[headerName] = headerVal;
    }
  }
  return out;
}

/** Mask an `auth` configuration object or string (preserving non-secret scheme metadata). */
function maskAuthObject(value: unknown, seen: WeakSet<object>): unknown {
  if (isEmptySecretValue(value)) return value;
  if (typeof value !== 'object') return SECRET_SET_MARK;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => maskAuthObject(item, seen));
  }

  const out: AnyObject = {};
  for (const [k, v] of Object.entries(value as AnyObject)) {
    const norm = normalizeKey(k);
    if (AUTH_OBJECT_METADATA_KEYS.has(norm)) {
      out[k] = typeof v === 'string' ? maskSecretsInString(v) : v;
    } else if (HEADERS_CONTAINER_KEYS.has(norm)) {
      out[k] = maskHeadersContainer(v, seen);
    } else if (isEmptySecretValue(v)) {
      out[k] = v;
    } else if (typeof v === 'object') {
      out[k] = maskSecretValue(v, seen, true);
    } else {
      out[k] = SECRET_SET_MARK;
    }
  }
  return out;
}

/** Mask secret defaults/const/examples inside a schema definition itself (inputSchema, JSON Schema, parameters). */
function maskSchemaDefinition(schemaObj: AnyObject, seen: WeakSet<object>, parentKey = ''): AnyObject {
  const secretEntry = isSchemaFieldSecret(schemaObj) || (parentKey ? isSensitiveFieldName(parentKey) : false);
  const entryKey =
    typeof schemaObj.key === 'string'
      ? schemaObj.key
      : typeof schemaObj.name === 'string'
        ? schemaObj.name
        : '';
  const entryIsSecret = secretEntry || (entryKey ? isSensitiveFieldName(entryKey) : false);

  const out: AnyObject = {};
  for (const [k, v] of Object.entries(schemaObj)) {
    if (entryIsSecret && (k === 'default' || k === 'const' || k === 'value')) {
      out[k] = isEmptySecretValue(v) ? v : maskSecretValue(v, seen, false);
    } else if (entryIsSecret && k === 'examples' && Array.isArray(v)) {
      out[k] = v.map((ex) => (isEmptySecretValue(ex) ? ex : SECRET_SET_MARK));
    } else if (k === 'properties' && isPlainObject(v)) {
      const nextProps: AnyObject = {};
      for (const [pk, pv] of Object.entries(v)) {
        nextProps[pk] = isPlainObject(pv) ? maskSchemaDefinition(pv, seen, pk) : pv;
      }
      out[k] = nextProps;
    } else if ((k === 'items' || k === 'additionalProperties') && isPlainObject(v)) {
      out[k] = maskSchemaDefinition(v, seen, '');
    } else if ((k === 'allOf' || k === 'anyOf' || k === 'oneOf') && Array.isArray(v)) {
      out[k] = v.map((b) => (isPlainObject(b) ? maskSchemaDefinition(b, seen, '') : b));
    } else {
      out[k] = visitMask(v, seen, k, undefined);
    }
  }
  return out;
}

function looksLikeSchemaDefinitionObject(obj: AnyObject): boolean {
  return (
    isSchemaFieldSecret(obj) ||
    ('properties' in obj && isPlainObject(obj.properties)) ||
    ('default' in obj && ('type' in obj || 'format' in obj || 'secret' in obj || 'sensitive' in obj || 'writeOnly' in obj))
  );
}

// ---------------------------------------------------------------------------
// Core recursive masking walk
// ---------------------------------------------------------------------------

function visitMask(
  input: unknown,
  seen: WeakSet<object>,
  key: string,
  schemaNode: unknown,
): unknown {
  const norm = key ? normalizeKey(key) : '';

  // 1. Explicit schema meaning wins first
  if (schemaNode && isSchemaFieldSecret(schemaNode)) {
    return maskSecretValue(input, seen, true);
  }

  // 2. Built-in semantic container meanings (headers, env maps, auth objects, secret containers)
  if (norm && HEADERS_CONTAINER_KEYS.has(norm) && input && typeof input === 'object') {
    return maskHeadersContainer(input, seen);
  }
  if (norm && ENV_MAP_CONTAINER_KEYS.has(norm) && input && typeof input === 'object') {
    return maskEnvContainer(input, seen);
  }
  if (norm === 'auth') {
    return maskAuthObject(input, seen);
  }
  if (norm && SECRET_CONTAINER_KEYS.has(norm)) {
    return maskSecretValue(input, seen, true);
  }

  // 3. Name-based fallback
  if (key && isSensitiveFieldName(key, input)) {
    return maskSecretValue(input, seen, true);
  }

  // 4. Primitives & strings
  if (typeof input === 'string') {
    return maskSecretsInString(input);
  }
  if (input === null || typeof input !== 'object') {
    return input;
  }
  if (input instanceof Date) {
    return input;
  }
  if (seen.has(input)) {
    return '[Circular]';
  }
  seen.add(input);

  // 5. Arrays (including array-style inputSchema)
  if (Array.isArray(input)) {
    if (norm === 'inputschema') {
      return input.map((item) => (isPlainObject(item) ? maskSchemaDefinition(item, seen, '') : visitMask(item, seen, '', undefined)));
    }
    const elemSchema = itemSchemaForArray(schemaNode);
    return input.map((item) => visitMask(item, seen, '', elemSchema));
  }

  // 6. Plain objects
  const obj = input as AnyObject;

  // Schema objects themselves (e.g. get_global_schema, JSON Schema inputSchema, node parameters)
  if (norm === 'schema' || norm === 'inputschema' || norm === 'schemacatalog') {
    if (norm === 'schemacatalog') {
      const cat: AnyObject = {};
      for (const [cid, cval] of Object.entries(obj)) {
        cat[cid] = isPlainObject(cval) ? visitMask(cval, seen, '', undefined) : cval;
      }
      return cat;
    }
    return maskSchemaDefinition(obj, seen, '');
  }
  if (norm === 'parameters') {
    // NodeConfig.parameters can be a map of parameter schema definitions `{ param: { type, secret, default } }`
    // OR runtime parameter values `{ url, headers, apiKey }`. Handle both!
    const out: AnyObject = {};
    for (const [pk, pv] of Object.entries(obj)) {
      if (isPlainObject(pv) && looksLikeSchemaDefinitionObject(pv)) {
        out[pk] = maskSchemaDefinition(pv, seen, pk);
      } else {
        out[pk] = visitMask(pv, seen, pk, childSchemaForKey(schemaNode, pk));
      }
    }
    return out;
  }

  // Detect sibling inline schema (e.g. a graph/stream/automation with `inputSchema` + `defaultInput`/`configOverrides`/`parameters`)
  const siblingInputSchema = obj.inputSchema ?? obj.schema ?? null;

  const out: AnyObject = {};
  for (const [childKey, childVal] of Object.entries(obj)) {
    const childNorm = normalizeKey(childKey);
    let childSchema = childSchemaForKey(schemaNode, childKey);
    if (
      !childSchema &&
      siblingInputSchema &&
      (childNorm === 'defaultinput' ||
        childNorm === 'configoverrides' ||
        childNorm === 'input' ||
        childNorm === 'parameters' ||
        childNorm === 'values')
    ) {
      childSchema = siblingInputSchema;
    }
    out[childKey] = visitMask(childVal, seen, childKey, childSchema);
  }
  return out;
}

/**
 * Shared masking function used by every native tool that returns stored
 * documents/definitions.
 *
 * Returns a non-mutating JSON-compatible copy where every secret value is
 * replaced by `SECRET_SET_MARK` (`"[set]"`), never exposing any part of the
 * secret.
 */
export function maskStoredSecrets<T>(value: T, options: MaskStoredSecretsOptions = {}): T {
  const seen = new WeakSet<object>();
  const rootKey = options.rootKey ?? '';
  const schema = options.schema;
  return visitMask(value, seen, rootKey, schema) as T;
}

// ---------------------------------------------------------------------------
// Write-back secret preservation
// ---------------------------------------------------------------------------

/** Internal sentinel meaning "omit this newly-added marked field rather than storing literal `[set]`". */
const OMIT_MARKED = Symbol('OMIT_MARKED');

const EXACT_AUTH_MARK_RE = /^(Bearer|Basic|Digest|Token|ApiKey|HMAC|OAuth)\s+\[set\]$/i;

/** True when a value is literally the secret mark (or `<AuthScheme> [set]`). */
export function isExactSecretMark(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed === SECRET_SET_MARK || EXACT_AUTH_MARK_RE.test(trimmed);
}

/** Fast check: does `value` contain `SECRET_SET_MARK` anywhere inside? */
export function containsSecretSetMark(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') return value.includes(SECRET_SET_MARK);
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsSecretSetMark(item, seen)) return true;
    }
    return false;
  }
  for (const v of Object.values(value as AnyObject)) {
    if (containsSecretSetMark(v, seen)) return true;
  }
  return false;
}

interface ParsedSimpleUrl {
  scheme: string;
  userinfo: string | null;
  hostPort: string;
  rest: string;
}

const SIMPLE_URL_RE = /^([a-z][a-z0-9+.-]{0,31}:\/\/)(?:([^\s/"'<>@]{1,512})@)?([^\s/"'<>?#]+)(.*)$/i;

function parseSimpleUrl(url: string): ParsedSimpleUrl | null {
  const m = SIMPLE_URL_RE.exec(url);
  if (!m) return null;
  return {
    scheme: m[1].toLowerCase(),
    userinfo: m[2] ?? null,
    hostPort: m[3].toLowerCase(),
    rest: m[4] ?? '',
  };
}

function extractQuerySecrets(url: string): Map<string, string> {
  const map = new Map<string, string>();
  const qIdx = url.indexOf('?');
  if (qIdx < 0) return map;
  const hashIdx = url.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? url.slice(qIdx + 1, hashIdx) : url.slice(qIdx + 1);
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const k = pair.slice(0, eq);
    const v = pair.slice(eq + 1);
    if (isSensitiveFieldName(k)) map.set(k.toLowerCase(), v);
  }
  return map;
}

/**
 * Restore credentials inside a URL string containing `[set]@` or `?secret=[set]`
 * ONLY when the incoming URL targets the exact same origin (`scheme://host[:port]`)
 * as the existing stored URL. Never transplants credentials to a different host.
 */
function restoreUrlSecrets(incomingUrl: string, existingUrl: unknown): string {
  const existingStr = typeof existingUrl === 'string' ? existingUrl : '';
  const incParsed = parseSimpleUrl(incomingUrl);
  const exParsed = existingStr ? parseSimpleUrl(existingStr) : null;
  const sameOrigin =
    incParsed !== null &&
    exParsed !== null &&
    incParsed.scheme === exParsed.scheme &&
    incParsed.hostPort === exParsed.hostPort;

  let out = incomingUrl;

  // 1. Userinfo `[set]@` (or `user:[set]@`)
  if (incParsed && incParsed.userinfo && incParsed.userinfo.includes(SECRET_SET_MARK)) {
    if (sameOrigin && exParsed?.userinfo) {
      out = `${incParsed.scheme}${exParsed.userinfo}@${out.slice(incParsed.scheme.length + incParsed.userinfo.length + 1)}`;
    } else {
      // Never write literal `[set]@` or transplant credentials to a new host
      out = `${incParsed.scheme}${out.slice(incParsed.scheme.length + incParsed.userinfo.length + 1)}`;
    }
  }

  // 2. Query parameters `?token=[set]`
  if (out.includes(SECRET_SET_MARK) && (out.includes('?') || out.includes('&'))) {
    const existingParams = sameOrigin ? extractQuerySecrets(existingStr) : new Map<string, string>();
    out = out.replace(URL_QUERY_PARAM_RE, (match, sep: string, param: string, eq: string, val: string) => {
      if (val !== SECRET_SET_MARK) return match;
      const restored = existingParams.get(param.toLowerCase());
      if (restored !== undefined) return `${sep}${param}${eq}${restored}`;
      return sep === '?' ? '?' : '';
    });
    // Clean up leading `?` followed by `&`, `?#`, or dangling `?` / `&` if a query param was stripped
    out = out.replace(/\?&+/, '?').replace(/\?#/, '#').replace(/[?&]$/, '');
  }

  return out;
}

/** Restore inline secret marks inside a free-form string (URLs or exact match). */
function restoreStringSecrets(incoming: string, existing: unknown): unknown {
  if (!incoming.includes(SECRET_SET_MARK)) return incoming;

  if (isExactSecretMark(incoming)) {
    return existing !== undefined ? existing : OMIT_MARKED;
  }

  // If the entire string is a URL with marked login/query params
  if (SIMPLE_URL_RE.test(incoming.trim())) {
    return restoreUrlSecrets(incoming, existing);
  }

  // If the masked form of `existing` equals `incoming`, the caller echoed the
  // masked string back unchanged — restore `existing` verbatim!
  if (typeof existing === 'string' && maskSecretsInString(existing) === incoming) {
    return existing;
  }

  // Handle embedded URLs inside a larger string (e.g. a command or prompt)
  if (typeof existing === 'string' && incoming.includes('://')) {
    const existingUrls = existing.match(/[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi) ?? [];
    return incoming.replace(/[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi, (incUrl) => {
      if (!incUrl.includes(SECRET_SET_MARK)) return incUrl;
      const incParsed = parseSimpleUrl(incUrl);
      const match = incParsed
        ? existingUrls.find((eu) => {
            const ep = parseSimpleUrl(eu);
            return ep !== null && ep.scheme === incParsed.scheme && ep.hostPort === incParsed.hostPort;
          })
        : undefined;
      return restoreUrlSecrets(incUrl, match);
    });
  }

  return incoming;
}

const IDENTITY_KEYS = ['id', 'triggerId', 'graphNodeId', 'nodeId', 'stepId', 'key', 'name'] as const;

function itemIdentity(item: unknown): { field: string; value: string } | null {
  if (!isPlainObject(item)) return null;
  for (const field of IDENTITY_KEYS) {
    const v = item[field];
    if (typeof v === 'string' && v.trim()) {
      return { field, value: v.trim() };
    }
  }
  return null;
}

function findMatchingExistingArrayItem(
  incomingItem: unknown,
  index: number,
  existingArr: unknown[],
): unknown {
  const id = itemIdentity(incomingItem);
  if (id) {
    const byId = existingArr.find(
      (ex) => isPlainObject(ex) && typeof ex[id.field] === 'string' && ex[id.field].trim() === id.value,
    );
    if (byId !== undefined) return byId;
    // If incoming has an explicit id that does not exist in existingArr, do NOT
    // match a different item at the same index by accident.
    const atIndex = existingArr[index];
    const atIndexId = itemIdentity(atIndex);
    if (atIndexId && atIndexId.field === id.field && atIndexId.value !== id.value) {
      return undefined;
    }
  }

  // Fallback for triggers without IDs: if incoming has a unique `type` (e.g. webhook)
  if (isPlainObject(incomingItem) && typeof incomingItem.type === 'string') {
    const atIdx = existingArr[index];
    if (isPlainObject(atIdx) && atIdx.type === incomingItem.type) return atIdx;
    const sameType = existingArr.filter((ex) => isPlainObject(ex) && ex.type === incomingItem.type);
    if (sameType.length === 1) return sameType[0];
  }

  return existingArr[index];
}

function lookupExistingProperty(
  existingObj: AnyObject | undefined,
  key: string,
  caseInsensitive: boolean,
): unknown {
  if (!existingObj) return undefined;
  if (Object.prototype.hasOwnProperty.call(existingObj, key)) {
    return existingObj[key];
  }
  if (caseInsensitive) {
    const lower = key.toLowerCase();
    for (const [ek, ev] of Object.entries(existingObj)) {
      if (ek.toLowerCase() === lower) return ev;
    }
  }
  return undefined;
}

function visitPreserve(
  incoming: unknown,
  existing: unknown,
  key: string,
  inHeaders: boolean,
): unknown {
  if (typeof incoming === 'string') {
    return restoreStringSecrets(incoming, existing);
  }
  if (incoming === null || typeof incoming !== 'object' || incoming instanceof Date) {
    return incoming;
  }

  const norm = key ? normalizeKey(key) : '';
  const childInHeaders = inHeaders || (norm !== '' && HEADERS_CONTAINER_KEYS.has(norm));

  if (Array.isArray(incoming)) {
    const existingArr = Array.isArray(existing) ? existing : [];
    const out: unknown[] = [];
    for (let i = 0; i < incoming.length; i++) {
      const item = incoming[i];
      const matched = findMatchingExistingArrayItem(item, i, existingArr);
      const restored = visitPreserve(item, matched, '', childInHeaders);
      if (restored !== OMIT_MARKED) {
        out.push(restored);
      }
    }
    return out;
  }

  const incomingObj = incoming as AnyObject;
  const existingObj = isPlainObject(existing) ? existing : undefined;
  const out: AnyObject = {};

  for (const [k, v] of Object.entries(incomingObj)) {
    const existingChild = lookupExistingProperty(existingObj, k, childInHeaders);
    const restored = visitPreserve(v, existingChild, k, childInHeaders);
    if (restored !== OMIT_MARKED) {
      out[k] = restored;
    }
  }

  return out;
}

/**
 * Restore real secret values from `existing` wherever `incoming` carries
 * `SECRET_SET_MARK` (`"[set]"`), so writing back a previously masked document
 * never overwrites stored secrets with the mark.
 *
 * Non-marked edits (including setting a brand-new secret or clearing a secret
 * with `""` / `null`) pass through untouched. Any mark at a path with no
 * existing secret is omitted rather than persisted literally.
 */
export function preserveStoredSecrets<T>(
  incoming: T,
  existing: unknown,
  options: PreserveStoredSecretsOptions = {},
): T {
  if (!containsSecretSetMark(incoming)) return incoming;
  const result = visitPreserve(incoming, existing, options.rootKey ?? '', false);
  if (result === OMIT_MARKED) {
    return (existing !== undefined ? existing : undefined) as T;
  }
  return result as T;
}

// ---------------------------------------------------------------------------
// RFC 6901 JSON Pointer helpers for patch tools (graph_patch, node_patch, state_patch)
// ---------------------------------------------------------------------------

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function parseJsonPointer(path: string): string[] {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '/') return [];
  const raw = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  return raw.split('/').map(decodeJsonPointerSegment);
}

function resolveJsonPointer(doc: unknown, path: string): unknown {
  const segments = parseJsonPointer(path);
  let cur: unknown = doc;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      const obj = cur as AnyObject;
      if (Object.prototype.hasOwnProperty.call(obj, seg)) {
        cur = obj[seg];
      } else {
        // Case-insensitive fallback for header segments
        const lower = seg.toLowerCase();
        const found = Object.keys(obj).find((k) => k.toLowerCase() === lower);
        cur = found !== undefined ? obj[found] : undefined;
      }
    }
  }
  return cur;
}

/**
 * Sanitize an RFC 6901 JSON Patch ops list against `existing` so that ops
 * carrying `SECRET_SET_MARK` leave real stored secrets untouched rather than
 * overwriting them with the mark.
 */
export function preservePatchOps<T extends PatchOpLike>(
  ops: readonly T[],
  existing: unknown,
  options: PreserveStoredSecretsOptions = {},
): { ops: T[]; preservedCount: number } {
  const out: T[] = [];
  let preservedCount = 0;

  for (const op of ops) {
    if (op.op === 'remove' || op.op === 'inc' || !containsSecretSetMark(op.value)) {
      out.push(op);
      continue;
    }

    const currentAtPath = resolveJsonPointer(existing, op.path);
    const segments = parseJsonPointer(op.path);
    const leafKey = segments.length > 0 ? segments[segments.length - 1] : (options.rootKey ?? '');
    const inHeaders = segments.some((s) => HEADERS_CONTAINER_KEYS.has(normalizeKey(s)));

    if (op.op === 'set') {
      if (isExactSecretMark(op.value)) {
        // Leaving the secret field untouched on the server
        preservedCount += 1;
        continue;
      }
      const restored = visitPreserve(op.value, currentAtPath, leafKey, inHeaders);
      if (restored === OMIT_MARKED) {
        preservedCount += 1;
        continue;
      }
      out.push({ ...op, value: restored });
      continue;
    }

    if (op.op === 'merge' && isPlainObject(op.value)) {
      const existingObj = isPlainObject(currentAtPath) ? currentAtPath : undefined;
      const mergedVal: AnyObject = {};
      const mergeInHeaders = inHeaders || HEADERS_CONTAINER_KEYS.has(normalizeKey(leafKey));

      for (const [k, v] of Object.entries(op.value)) {
        if (isExactSecretMark(v)) {
          // Omit unchanged marked property from shallow merge so server keeps its real value
          preservedCount += 1;
          continue;
        }
        const existingChild = lookupExistingProperty(existingObj, k, mergeInHeaders);
        const restored = visitPreserve(v, existingChild, k, mergeInHeaders);
        if (restored === OMIT_MARKED) {
          preservedCount += 1;
          continue;
        }
        mergedVal[k] = restored;
      }

      if (Object.keys(mergedVal).length === 0) {
        continue;
      }
      out.push({ ...op, value: mergedVal });
      continue;
    }

    if (op.op === 'append' || op.op === 'prepend') {
      if (isExactSecretMark(op.value)) {
        preservedCount += 1;
        continue;
      }
      const restored = visitPreserve(op.value, undefined, '', inHeaders);
      if (restored === OMIT_MARKED) {
        preservedCount += 1;
        continue;
      }
      out.push({ ...op, value: restored });
      continue;
    }

    out.push(op);
  }

  return { ops: out, preservedCount };
}
