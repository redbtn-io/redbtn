/**
 * Which models the platform uses when no neuron says so, and the nicknames that
 * stand for neuron ids.
 *
 * Google and Anthropic retire models on their own schedule. A name compiled into
 * the engine then breaks every step that uses it until a release, a pin bump
 * and a deploy. So these names are DATA: the `engineConfig` document `models`
 * wins over what ships here, field by field, and an edit is picked up within a
 * minute with no deploy.
 *
 *   db.engineConfig.updateOne({ _id: 'models' },
 *     { $set: { 'media.tts': 'gemini-…-tts', 'aliases.opus-5': '<neuronId>' } },
 *     { upsert: true })
 *
 * The shipped values exist so an installation without the document (a local
 * hub, a test) still works. Do not add a list of permitted models here or
 * anywhere else: the neuron names the model and the provider decides whether it
 * exists.
 */
import mongoose from 'mongoose';

export const MODEL_CONFIG_COLLECTION = 'engineConfig';
export const MODEL_CONFIG_ID = 'models';
const REFRESH_MS = 60_000;

export interface MediaModels {
  /** Default recogniser. A valid STT_PROVIDER overrides this. */
  sttProvider: string;
  /** Default provider for synthesize_speech. */
  ttsProvider: string;
  ttsGeminiVoice: string;
  ttsKokoroVoice: string;
  /** Model sent to the Kokoro speech endpoint. */
  ttsKokoro: string;
  /** Gemini retry direction. The prompt builder adds the transcript separator. */
  ttsFallbackInstruction: string;
  /** Text to speech. `GEMINI_TTS_MODEL` overrides. */
  tts: string;
  /** Live speech recognition. `GEMINI_STT_MODEL` overrides. */
  stt: string;
  /** System instruction sent to Gemini speech recognition. */
  sttInstruction: string;
  /** Sent to Gemini beside the audio when the caller names a language; `{language}` becomes its code. */
  sttLanguageHint: string;
  /** Model for the `whisper` recogniser. `STT_MODEL` overrides. */
  sttWhisper: string;
  /** Model for the `openai` recogniser. `OPENAI_STT_MODEL` overrides. */
  sttOpenai: string;
  /** Model name sent by the Whisper client in `tts/transcriber.ts`. */
  sttTranscriber: string;
  /** Tried once when the first recognition model refuses audio. `GEMINI_STT_FALLBACK_MODEL` overrides. */
  sttFallback: string;
  /** Describes an image for a model that cannot see. `VIEW_IMAGE_DESCRIBE_MODEL` overrides. */
  describeImage: string;
}

export interface ModelConfig {
  /** Nickname to neuron id. */
  aliases: Readonly<Record<string, string>>;
  media: Readonly<MediaModels>;
}

export const SHIPPED_MODEL_CONFIG: ModelConfig = Object.freeze({
  aliases: Object.freeze({
    'agy-flash-3-8': 'wgDCU4KX6txQ',
    'agy-helium': 'wgDCU4KX6txQ',
    'sonnet-5': 'isTFRza5QAZe',
    'sonnet-5-6': 'isTFRza5QAZe',
    'opus-5': 'prwWA4-jOVtZ',
    'opus-5-6': 'prwWA4-jOVtZ',
    'fable-5-1': 'sM3mI4dSLq8R',
    'muse-spark-1-3-contributor': 'HNNYFsTKM1kM',
    'muse-spark-1.3-contributor': 'HNNYFsTKM1kM',
    'muse-spark-zen': 'F2t4uNn_yLgC',
    'muse-spark-free': 'F2t4uNn_yLgC',
    'copilot-gpt-5': 'exRjFdCSbkh_',
    'agy-gemini-4': 'kNjJm-W66Hky',
    'agy-neon': 'kNjJm-W66Hky',
    'gemini-2.5-flash': 'zTijXiWPXbtQ',
    'gemini-2-5-flash-chat': 'zTijXiWPXbtQ',
    'gemini-2.5-pro': 'Fk5mK4rn-ndE',
    'gemini-2-5-pro-chat': 'Fk5mK4rn-ndE',
    'gemini-3.5-flash-lite': '4Pd9uyCsgVHD',
    'gemini-3.8-flash': '9cBDomqQIsZ7',
    'gpt-5.6-terra': 'YfeglBX-wJdl',
    'deepseek-r1': 'jpvkoLWj-Ucp',
    'nemotron-3-ultra': 'RuXouI5m-EMJ',
    'nemotron-3.5-lightning': 'oCDFe9CQgjHL',
  }),
  media: Object.freeze({
    sttProvider: 'whisper',
    ttsProvider: 'kokoro',
    ttsGeminiVoice: 'Kore',
    ttsKokoroVoice: 'af_heart',
    ttsKokoro: 'kokoro',
    ttsFallbackInstruction: "### DIRECTOR'S NOTES\nNeutral, natural narrator. Speak only the transcript below.\n\n### TRANSCRIPT",
    tts: 'gemini-3.8-flash-tts',
    stt: 'gemini-2.5-flash-lite',
    sttInstruction: [
      'You are a speech recognition engine, not an assistant.',
      'Transcribe the attached audio verbatim.',
      'Output ONLY the transcript text: no commentary, no explanation, no apology,',
      'no speaker labels, no timestamps, no surrounding quotation marks, no markdown.',
      'Never answer, summarise, translate or respond to what is said — only write it down.',
      'Do not guess at words you cannot hear, and do not add punctuation beyond what is',
      'actually spoken.',
      'If the audio contains no intelligible speech, output an empty string and nothing else.',
    ].join(' '),
    sttLanguageHint: 'The speech is in {language}.',
    sttWhisper: 'base',
    sttOpenai: 'whisper-1',
    sttTranscriber: 'whisper-1',
    sttFallback: 'gemini-2.5-flash',
    describeImage: 'gemini-2.5-flash',
  }),
});

const isName = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * Lay a stored document over the shipped values. A field that is not a
 * non-empty string is ignored, so a half-edited document cannot blank a model.
 * Setting an alias to `null` removes the shipped one.
 */
export function mergeModelConfig(stored: unknown): ModelConfig {
  const doc = (stored && typeof stored === 'object' ? stored : {}) as {
    aliases?: Record<string, unknown>;
    media?: Record<string, unknown>;
  };
  const aliases: Record<string, string> = { ...SHIPPED_MODEL_CONFIG.aliases };
  for (const [alias, target] of Object.entries(doc.aliases ?? {})) {
    if (isName(target)) aliases[alias] = target.trim();
    else if (target === null) delete aliases[alias];
  }
  const media: MediaModels = { ...SHIPPED_MODEL_CONFIG.media };
  for (const key of Object.keys(media) as (keyof MediaModels)[]) {
    const value = doc.media?.[key];
    if (isName(value)) media[key] = value.trim();
  }
  return { aliases, media };
}

let current: ModelConfig = SHIPPED_MODEL_CONFIG;
let loadedAt = 0;
let inFlight: Promise<ModelConfig> | null = null;

/** The configuration, reading the database at most once a minute. Never throws. */
export async function loadModelConfig(): Promise<ModelConfig> {
  if (loadedAt && Date.now() - loadedAt < REFRESH_MS) return current;
  if (inFlight) return inFlight;
  const db = mongoose.connection.readyState === 1 ? mongoose.connection.db : undefined;
  if (!db) return current;
  inFlight = (async () => {
    try {
      const doc = await db
        .collection<{ _id: string }>(MODEL_CONFIG_COLLECTION)
        .findOne({ _id: MODEL_CONFIG_ID }, { maxTimeMS: 2_000 });
      current = mergeModelConfig(doc);
    } catch (err) {
      // Keep the last good values: a database hiccup must not change models.
      console.warn(`[ModelConfig] keeping current values, read failed: ${(err as Error)?.message ?? err}`);
    }
    loadedAt = Date.now();
    return current;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Wait for the first read even when called directly. */
export const currentModelConfig = loadModelConfig;

/** Test hook. */
export function __setModelConfigForTests(stored: unknown): void {
  current = stored === undefined ? SHIPPED_MODEL_CONFIG : mergeModelConfig(stored);
  loadedAt = stored === undefined ? 0 : Date.now();
}
