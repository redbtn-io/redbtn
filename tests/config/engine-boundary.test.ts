import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Exceptions are per kind. A provider adapter may call a model, never set a persona.
const allowed = {
  call: [
    /^lib\/(neurons\/NeuronRegistry|models|utils\/retry)\.ts$/, // provider adapters, direct factories and retry transport
    /^lib\/nodes\/universal\/executors\/neuronExecutor\.ts$/, // configured neuron steps
    /^lib\/(voice\/stt-request|media\/describe-image|tools\/native\/synthesize-speech)\.ts$/, // media transports
    /^functions\/background\/(title|summarization)\.ts$/, // legacy background jobs
  ],
  model: [
    /^lib\/(config\/model-config|models)\.ts$/, // shipped defaults and direct factories
    /^lib\/memory\/vectors\.ts$/, // embedding vocabulary for the vector index
    /^lib\/neurons\/(capability-matrix|vision-matrix|prompt-cache)\.ts$/, // model compatibility rules
    /^lib\/(utils\/tokenizer|tools\/native\/count-tokens)\.ts$/, // tokenizer vocabularies
  ],
  graph: [
    /^lib\/permissions\/red-.*-profile\.ts$/, // named grants
    /^lib\/workspaces\/workspace-task-contract\.ts$/, // fixed child identity checked by get_workspace_task
  ],
  prompt: [
    /^lib\/config\/model-config\.ts$/, // system record defaults for speech
    /^functions\/background\/title\.ts$/, // legacy title generation
  ],
};

function scan(file: string, text: string) {
  const errors: string[] = [];
  const root = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(n: ts.Node) {
    const flag = (kind: keyof typeof allowed) => {
      // Fixed wire identifiers and delimiting frames, not agent instructions.
      if (kind === 'model' && /^(?:lib\/tts\/synthesizer|lib\/tools\/native\/synthesize-speech)\.ts$/.test(file) && n.getText() === "'kokoro'") return;
      if (kind === 'prompt' && /\/(agyCli|opencode)Executor\.ts$/.test(file) && ts.isTemplateExpression(n) && n.head.text === '=== SYSTEM INSTRUCTIONS ===\n') return;
      // Only beta's unconverted speech adapter can contain these defaults. PR #796 removes them.
      if (/^lib\/(tts\/transcriber|voice\/stt-request)\.ts$/.test(file) &&
        !readFileSync('src/lib/config/model-config.ts', 'utf8').includes('whisper-1') &&
        ["'base'", "'whisper-1'", "'You are a speech recognition engine, not an assistant.'", "'Transcribe the attached audio verbatim.'"].includes(n.getText())) return;
      if (!allowed[kind].some(rx => rx.test(file))) {
        const line = root.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        errors.push(file + ':' + line + ' ' + kind + ' ' + n.getText().slice(0, 55));
      }
    };
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const call = n.expression.getText();
      if (/(?:^|\.)(?:callNeuron|invokeWithRetry|generateContent(?:Stream)?|generateText|streamText|ChatOpenAI|ChatAnthropic|ChatOllama|ChatGoogleGenerativeAI|OpenAI|Anthropic|GoogleGenAI)$|(?:chat\.completions|responses|messages)\.(?:create|stream)$|(?:model|llm|chat)\w*\??\.(?:invoke|stream|generate)$/i.test(call)) flag('call');
    }
    if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
      const value = ts.isTemplateExpression(n) ? n.head.text : n.text;
      if (value === 'unknown' || value === 'string') return;
      const parent = n.parent;
      const key = ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)
        ? parent.name.getText().replace(/['"_]/g, '') : ts.isBinaryExpression(parent) ? parent.left.getText() : '';
      const call = ts.isCallExpression(parent) || ts.isNewExpression(parent) ? parent : undefined;
      const fn = call && call.arguments?.[0] === n ? call.expression.getText() : '';
      if (call && /loadGraph$/.test(call.expression.getText()) && call.arguments?.[1] === n) flag('graph');
      if (/^(red-assistant|red-chat)$/.test(value) || (value && (/graphId$/i.test(key) || /(?:get|invoke)Graph$/.test(fn)))) flag('graph');
      if (/^(?:gpt-\d|claude-(?:\d|opus|sonnet|haiku)|gemini-\d|whisper-\d|o[134](?:-|$)|deepseek-|llama-?\d)/i.test(value)
        || value && /model(?:name|id)?$/i.test(key)) flag('model');
      if (/^\s*(?:You are |Your answer was empty|Are you still working\?|Transcribe the |Summarize the |\[INTERRUPT NOTICE\])/i.test(value)
        || value.trim() && /(?:prompt|instructions?|systemmessage|systemprefix|nudge)$/i.test(key) && !value.startsWith('{{')
        || value.trim() && /(?:System|Human)Message$/.test(fn)
        || key === 'content' && /\s/.test(value.trim()) && ts.isObjectLiteralExpression(parent.parent) && /role:\s*['"](?:user|system)['"]/.test(parent.parent.getText())) flag('prompt');
      if (/\/(?:v1\/)?(?:chat\/completions|audio\/transcriptions|responses)$|:generateContent\?/.test(value)) flag('call');
    }
    ts.forEachChild(n, visit);
  }
  visit(root);
  return errors;
}

it('keeps model calls, prompt text, model names and graph ids out of engine mechanisms', () => {
  const probes = ["client.chat.completions.create({})", "const systemPrompt = 'Say good morning'", "const model = 'demo'", "const graphId = 'demo'"];
  for (const probe of probes) expect(scan('lib/run/new.ts', probe), probe).toHaveLength(1);
  const paths = readdirSync('src', { recursive: true, encoding: 'utf8' });
  const errors = paths.filter(f => /\.[jt]s$/.test(f) && !f.endsWith('.d.ts'))
    .flatMap(f => scan(f, readFileSync('src/' + f, 'utf8')));
  expect(errors).toEqual([]);
}, 30_000);
