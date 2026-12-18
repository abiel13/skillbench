import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

describe('Codex plugin distribution', () => {
  it('points the repo marketplace to the versioned plugin and its skill', () => {
    const catalog = json('.agents/plugins/marketplace.json') as {
      plugins: Array<{ name: string; source: { source: string; path: string } }>;
    };
    const entry = catalog.plugins.find(plugin => plugin.name === 'skillbench');
    expect(entry?.source).toEqual({ source: 'local', path: './plugins/skillbench' });
    const root = entry!.source.path;
    const manifest = json(join(root, 'plugin.json')) as {
      name: string; version: string;
      extensions: { 'com.openai': { interface: { logo: string; composerIcon: string } } };
    };
    expect(manifest.name).toBe(entry!.name);
    expect(manifest.version).toBe(json('package.json').version);
    const ui = manifest.extensions['com.openai'].interface;
    for (const asset of [ui.logo, ui.composerIcon]) expect(existsSync(join(root, asset))).toBe(true);
    expect(read(join(root, 'skills/skillbench/SKILL.md'))).toMatch(/^---\r?\nname: skillbench\r?\ndescription: .+\r?\n---/);
  });
});
