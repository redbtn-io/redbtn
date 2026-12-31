import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DATA_TOOL_RULES } from '../../src/lib/permissions/tool-map';
import type { NativeToolRegistry } from '../../src/lib/tools/native-registry';
import { toolEffect } from '../../src/lib/tools/all/effect';

// The registry loads built-in packs via CommonJS require('./native/*.js').
// Exercise the same compiled modules as production. CI always builds first.
const nodeRequire = createRequire(import.meta.url);
const registryPath = join(__dirname, '../../dist/lib/tools/native-registry.js');

describe.skipIf(!existsSync(registryPath) && !process.env.CI)('registered native tool kinds', () => {
  let registry: NativeToolRegistry;

  beforeAll(() => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error');
    try {
      registry = nodeRequire(registryPath).getNativeRegistry();
      expect(errors.mock.calls.filter(([message]) => String(message).includes('Failed to register'))).toEqual([]);
    } finally {
      log.mockRestore();
      errors.mockRestore();
    }
  });

  it('lists the complete, consistent hints from every definition, including exposed tools', () => {
    const tools = registry.listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const { name, annotations } of tools) {
      expect(annotations, name).toEqual({
        readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean), openWorldHint: expect.any(Boolean),
      });
      expect(annotations, name).toEqual(registry.get(name)?.annotations);
      if (annotations.readOnlyHint) {
        expect(annotations.destructiveHint, name).toBe(false);
        expect(annotations.idempotentHint, name).toBe(true);
      }
    }
    expect(registry.listTools({ mcpExposedOnly: true })).toEqual(tools.filter(t => t.mcpExposed));
  });

  it('matches the checked-in table (regenerate with npm run generate:tool-kinds)', () => {
    const { renderToolKinds } = nodeRequire('../../scripts/generate-tool-kinds.cjs');
    expect(readFileSync(join(__dirname, '../../docs/tool-kinds.md'), 'utf8')).toBe(renderToolKinds());
  });

  it('accounts for every difference between the mapped action and read-only behavior', () => {
    const differences: Record<string, string> = {};
    for (const { name, annotations } of registry.listTools()) {
      const rule = DATA_TOOL_RULES[name];
      if (!rule) continue;
      const effect = toolEffect(annotations);
      if ((rule.action === 'read') !== (effect === 'read')) differences[name] = rule.action + ' -> ' + effect;
    }
    expect(differences).toEqual({
      browser_network: 'read -> destroy', // Can clear the buffer or reload the page.
      browser_record_start: 'read -> change', // Starts capture.
      browser_record_stop: 'read -> destroy', // Can discard the recording.
      browser_wait_for: 'control -> read', // Only polls for a matching condition.
      desktop_find_image: 'read -> change', // May foreground the target window.
      desktop_find_text: 'read -> change', // May foreground the target window.
      desktop_read_text: 'read -> change', // May foreground the target window.
      desktop_screen_info: 'control -> read', // Only returns display geometry.
      desktop_wait_for: 'read -> change', // May foreground the target window.
      device_describe: 'read -> destroy', // Device contact can confirm pending firmware.
      elements_events: 'execute -> read', // Polls by cursor without draining events.
      elements_find: 'execute -> read', // Searches the catalog and caches descriptors.
      elements_read: 'execute -> read', // Resolves a source or inspects an item.
      fetch_url: 'read -> destroy', // Supports mutating HTTP methods including DELETE.
      glob: 'execute -> read', // Fixed file pattern lookup.
      list_dir: 'execute -> read', // SFTP directory listing.
      read_file: 'execute -> read', // SFTP file read.
      ssh_jobs: 'execute -> read', // Lists job metadata and probes liveness.
      ssh_tail: 'execute -> read', // Probes liveness and caches the observed exit status.
    });
  });

  it('keeps argument-specific read grants distinct from whole-tool effects', () => {
    const probes = {
      browser_input_script: { events: [{ evaluate: true }] }, // Both control and execute can drive the tab.
      browser_reload: { checkOnly: true }, // Also restarts the extension.
      browser_tabs: { action: 'list' }, // Also closes tabs.
      desktop_settings: { op: 'get' }, // Also changes computer control and exec settings.
    };
    const conditional = Object.keys(DATA_TOOL_RULES).filter(name => DATA_TOOL_RULES[name].actionFor);
    expect(conditional.sort()).toEqual(Object.keys(probes).sort());
    for (const [name, args] of Object.entries(probes)) {
      const action = DATA_TOOL_RULES[name].actionFor!(args);
      expect(action, name).toBe(name === 'browser_input_script' ? 'execute' : 'read');
      expect(toolEffect(registry.get(name)!.annotations), name).toBe('destroy');
    }
  });
});
