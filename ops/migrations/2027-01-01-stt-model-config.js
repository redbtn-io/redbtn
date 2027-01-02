// Put the speech providers, voices, models and instructions into the system record
// engineConfig/models, so they can be edited there without a release.
// Only fields the record does not have are written: an edited value stays.
// The engine works without this (it ships the same defaults).
//
// Run with mongosh. Dry run unless APPLY is true:
//   { echo 'var APPLY=false;'; cat 2027-01-01-stt-model-config.js; } | mongosh "$MONGODB_URI_ADMIN"
//   { echo 'var APPLY=true;';  cat 2027-01-01-stt-model-config.js; } | mongosh "$MONGODB_URI_ADMIN"
// Save the printed rollback commands on apply. Run them in mongosh to unset
// only fields added by this run that still have the values written here.
// `var DBS = [...]` changes the databases.
if (typeof APPLY === 'undefined') var APPLY = false;
if (typeof DBS === 'undefined') var DBS = ['redbtn', 'redbtn-beta'];

const DEFAULTS = {
  sttProvider: 'whisper',
  ttsProvider: 'kokoro',
  ttsGeminiVoice: 'Kore',
  ttsKokoroVoice: 'af_heart',
  ttsKokoro: 'kokoro',
  ttsFallbackInstruction: "### DIRECTOR'S NOTES\nNeutral, natural narrator. Speak only the transcript below.\n\n### TRANSCRIPT",
  stt: 'gemini-2.5-flash-lite',
  sttFallback: 'gemini-2.5-flash',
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
};

for (const name of DBS) {
  const records = db.getSiblingDB(name).engineConfig;
  const media = records.findOne({ _id: 'models' })?.media ?? {};
  const missing = Object.entries(DEFAULTS).filter(([key]) => media[key] === undefined);
  print(`${name}: ${missing.length ? missing.map(([key]) => key).join(', ') : 'nothing to add'}${APPLY ? '' : ' (dry run)'}`);
  if (!APPLY || !missing.length) continue;
  records.updateOne(
    { _id: 'models' },
    { $set: Object.fromEntries(missing.map(([key, value]) => [`media.${key}`, value])) },
    { upsert: true },
  );
  for (const [key, value] of missing) {
    const field = 'media.' + key;
    const filter = { _id: 'models', [field]: value };
    const undo = { $unset: { [field]: '' } };
    print('db.getSiblingDB(' + JSON.stringify(name) + ').engineConfig.updateOne(' +
      JSON.stringify(filter) + ', ' + JSON.stringify(undo) + ');');
  }
}
