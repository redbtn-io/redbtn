/**
 * `codex-cli` provider plumbing tests.
 *
 * Verifies the four integration points every CLI provider must satisfy:
 *   1. Mongoose `Neuron` schema enum accepts `codex-cli` and Codex effort levels.
 *   2. `capability-matrix` resolves toolStrategy to `none` and hosted tools to null.
 *   3. `vision-matrix` resolves vision capability to false (honoring explicit override).
 *   4. `NeuronRegistry.createModel` throws `NeuronProviderError` naming
 *      `codexCliExecutor` and never falls through to a metered OpenAI API model.
 */

import { describe, it, expect } from 'vitest';
import Neuron from '../../src/lib/models/Neuron';
import {
  resolveToolStrategy,
  resolveHostedToolSpec,
} from '../../src/lib/neurons/capability-matrix';
import { resolveVisionCapability } from '../../src/lib/neurons/vision-matrix';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import type { NeuronConfig } from '../../src/lib/types/neuron';
import { NEURON_EFFORT_LEVELS } from '../../src/lib/types/neuron';

function codexConfig(overrides: Partial<NeuronConfig> = {}): NeuronConfig {
  return {
    id: 'codex-gpt-6-sol',
    name: 'Codex GPT-6 Sol',
    provider: 'codex-cli',
    endpoint: 'codex-cli://worker',
    model: 'gpt-6-sol',
    role: 'worker',
    tier: 1,
    ...overrides,
  };
}

function codexDoc(over: Record<string, unknown> = {}) {
  return new Neuron({
    neuronId: 'codex-gpt-6-sol',
    userId: 'u-test',
    isDefault: false,
    name: 'Codex GPT-6 Sol',
    provider: 'codex-cli',
    endpoint: 'codex-cli://worker',
    model: 'gpt-6-sol',
    temperature: 0,
    role: 'worker',
    tier: 1,
    ...over,
  });
}

describe('Neuron model - codex-cli provider enum', () => {
  it('accepts provider "codex-cli"', () => {
    const err = codexDoc().validateSync();
    expect(err?.errors?.provider).toBeUndefined();
    expect(err).toBeUndefined();
  });

  it('accepts Codex reasoning effort levels', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
      expect(NEURON_EFFORT_LEVELS).toContain(effort);
      expect(codexDoc({ parameters: { effort } }).validateSync()).toBeUndefined();
    }
  });

  it('still rejects unknown providers', () => {
    const doc = codexDoc({ provider: 'openai-codex' });
    expect(doc.validateSync()?.errors?.provider).toBeDefined();
  });
});

describe('capability-matrix - codex-cli', () => {
  it('resolves to "none" for any model, even when capabilities.tools is true', () => {
    for (const model of ['gpt-6-sol', 'gpt-6.3-astra', 'any-future-model']) {
      expect(resolveToolStrategy('codex-cli', model)).toBe('none');
      expect(resolveToolStrategy('codex-cli', model, 'auto', { tools: true })).toBe('none');
    }
  });

  it('exposes no hosted tool specs', () => {
    for (const capability of ['web_search', 'code_execution', 'url_context'] as const) {
      expect(resolveHostedToolSpec('codex-cli', 'gpt-6-sol', capability)).toBeNull();
    }
  });
});

describe('vision-matrix - codex-cli', () => {
  it('is not vision-capable by default and honors an explicit override', () => {
    expect(resolveVisionCapability('codex-cli', 'gpt-6-sol')).toBe(false);
    expect(resolveVisionCapability('codex-cli', 'gpt-6.3-astra', 'auto')).toBe(false);
    expect(resolveVisionCapability('codex-cli', 'gpt-6-sol', true)).toBe(true);
  });
});

describe('NeuronRegistry.createModel - codex-cli', () => {
  const registry = new NeuronRegistry({
    databaseUrl: 'mongodb://localhost:27017/test-noop',
  });

  it('throws a NeuronProviderError naming codexCliExecutor and never builds a metered OpenAI model', () => {
    expect(() => registry.createModel(codexConfig({ apiKey: 'sk-must-not-use-metered' }))).toThrowError(
      /codexCliExecutor/,
    );
    try {
      registry.createModel(codexConfig());
      throw new Error('expected createModel to throw');
    } catch (err) {
      expect((err as Error).name).toBe('NeuronProviderError');
      expect((err as Error).message).not.toMatch(/Unknown provider/);
    }
  });
});
