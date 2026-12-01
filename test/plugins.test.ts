import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getPlugins, getSkills } from '../src/session/claudeEnvironment';

let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function put(rel: string, data: unknown): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

function install(key: string, rel: string, version = '1.0.0') {
  return { [key]: [{ scope: 'user', installPath: path.join(dir, rel), version }] };
}

describe('getPlugins', () => {
  it('lists plugins with no skills, and reports their parts', () => {
    put('cache/m/mcp-only/1/.mcp.json', { github: { type: 'http' } });
    put('cache/m/hooks-only/1/hooks/hooks.json', {});
    put('cache/m/skilled/1/skills/one/SKILL.md', '---\nname: one\n---');
    put('cache/m/skilled/1/skills/not-a-skill/readme.txt', '');
    put('cache/m/skilled/1/commands/a.md', '');
    put('cache/m/skilled/1/commands/b.md', '');
    put('cache/m/skilled/1/README.md', '# x');
    put('cache/m/skilled/1/.claude-plugin/plugin.json', { description: 'From manifest', mcpServers: { inline: {} } });
    put('installed_plugins.json', { version: 2, plugins: {
      ...install('mcp-only@m', 'cache/m/mcp-only/1'),
      ...install('hooks-only@m', 'cache/m/hooks-only/1'),
      ...install('skilled@m', 'cache/m/skilled/1', '2.0.0'),
    } });
    put('settings.json', { enabledPlugins: { 'mcp-only@m': true, 'skilled@m': false } });

    const plugins = getPlugins(undefined, dir, [path.join(dir, 'settings.json')]);
    expect(plugins.map(p => p.name)).toEqual(['hooks-only', 'mcp-only', 'skilled']);

    const [hooksOnly, mcpOnly, skilled] = plugins;
    expect(hooksOnly).toMatchObject({ scope: 'user', hooks: true, enabled: false, skills: [], mcpServers: [] });
    expect(mcpOnly).toMatchObject({ mcpServers: ['github'], enabled: true, hooks: false, readmePath: undefined });
    expect(skilled).toMatchObject({
      key: 'skilled@m', marketplace: 'm', version: '2.0.0', description: 'From manifest',
      enabled: false, skills: ['one'], commands: 2, agents: 0, mcpServers: ['inline'],
      readmePath: path.join(dir, 'cache/m/skilled/1/README.md'),
    });
  });

  it('falls back to the marketplace description', () => {
    put('mkt/.claude-plugin/marketplace.json', { plugins: [{ name: 'p', description: 'From marketplace' }] });
    put('known_marketplaces.json', { m: { installLocation: path.join(dir, 'mkt') } });
    put('cache/m/p/1/x', '');
    put('installed_plugins.json', { plugins: install('p@m', 'cache/m/p/1') });
    expect(getPlugins(undefined, dir, [])[0].description).toBe('From marketplace');
  });

  it('returns nothing when installed_plugins.json is missing', () => {
    expect(getPlugins(undefined, dir, [])).toEqual([]);
  });

  it('uses a project install only in its own repo, and marks it repo', () => {
    const repo = path.join(dir, 'repo');
    put('cache/m/p/user/x', '');
    put('cache/m/p/proj/x', '');
    put('installed_plugins.json', { plugins: { 'p@m': [
      { scope: 'user', installPath: path.join(dir, 'cache/m/p/user'), version: 'u' },
      { scope: 'project', projectPath: repo, installPath: path.join(dir, 'cache/m/p/proj'), version: 'r' },
    ] } });
    expect(getPlugins(repo, dir, [])[0]).toMatchObject({ scope: 'repo', version: 'r' });
    expect(getPlugins(path.join(dir, 'other'), dir, [])[0]).toMatchObject({ scope: 'user', version: 'u' });
  });

  it('skips a project install outside its repo when there is no user install', () => {
    put('cache/m/p/proj/x', '');
    put('installed_plugins.json', { plugins: { 'p@m': [
      { scope: 'local', projectPath: path.join(dir, 'repo'), installPath: path.join(dir, 'cache/m/p/proj') },
    ] } });
    expect(getPlugins(path.join(dir, 'other'), dir, [])).toEqual([]);
  });
});

describe('getSkills', () => {
  it('lists user, repo and plugin skills and commands with their scope', () => {
    const claude = path.join(dir, 'home');
    const repo = path.join(dir, 'repo');
    put('home/skills/mine/SKILL.md', '---\ndescription: My skill\n---');
    put('home/skills/empty/notes.txt', '');
    put('home/commands/ss.md', '---\ndescription: Screenshot\n---');
    put('home/commands/notes.txt', '');
    put('repo/.claude/commands/release.md', '');
    put('repo/.claude/skills/deploy/SKILL.md', '');
    put('home/plugins/cache/m/hk/1/skills/rules/SKILL.md', '');
    put('home/plugins/cache/m/hk/1/commands/list.md', '');
    put('home/plugins/installed_plugins.json', { plugins: {
      'hk@m': [{ scope: 'user', installPath: path.join(claude, 'plugins/cache/m/hk/1') }],
    } });

    const skills = getSkills(repo, claude, []);
    expect(skills.map(s => [s.name, s.kind, s.source, s.scope])).toEqual([
      ['deploy', 'skill', 'project', 'repo'],
      ['hk:list', 'command', 'plugin', 'user'],
      ['hk:rules', 'skill', 'plugin', 'user'],
      ['mine', 'skill', 'user', 'user'],
      ['release', 'command', 'project', 'repo'],
      ['ss', 'command', 'user', 'user'],
    ]);
    expect(skills.find(s => s.name === 'ss')?.description).toBe('Screenshot');
    expect(skills.find(s => s.name === 'hk:rules')).toMatchObject({ pluginKey: 'hk@m', enabled: false });
  });

  it('does not list ~/.claude twice when the workspace is the home folder', () => {
    const claude = path.join(dir, '.claude');
    put('.claude/commands/ss.md', '');
    expect(getSkills(dir, claude, []).map(s => s.name)).toEqual(['ss']);
  });

  it('lists synced skills as anthropic-skills:<name> and applies skillOverrides', () => {
    const claude = path.join(dir, 'home');
    put('home/skills/synced/.bucket-abc', '');
    put('home/skills/synced/abc/pdf/SKILL.md', '---\ndescription: PDF\n---');
    put('home/skills/synced/abc/docx/SKILL.md', '');
    put('home/skills/synced/abc/.last-complete-round', 'x');
    put('home/skills/mine/SKILL.md', '');
    put('settings.json', { skillOverrides: { 'anthropic-skills:pdf': 'off', mine: 'off' } });

    const skills = getSkills(undefined, claude, [path.join(dir, 'settings.json')]);
    expect(skills.map(s => [s.name, s.scope, s.enabled])).toEqual([
      ['anthropic-skills:docx', 'synced', true],
      ['anthropic-skills:pdf', 'synced', false],
      ['mine', 'user', false],
    ]);
  });
});
