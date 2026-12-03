import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { categorizeSkill, SkillCategory } from './categorize';

export const CLAUDE_DIR            = path.join(os.homedir(), '.claude');
export const CLAUDE_PROJECTS_DIR   = path.join(CLAUDE_DIR, 'projects');
export const CLAUDE_SETTINGS_PATH  = path.join(CLAUDE_DIR, 'settings.json');
export const CLAUDE_CONFIG_PATH    = path.join(os.homedir(), '.claude.json');

/**
 * Claude Code names each folder under ~/.claude/projects after the project's
 * absolute path with every non-alphanumeric character replaced by '-'
 * (e.g. "/Users/niko/My App" → "-Users-niko-My-App").
 */
export function encodeProjectPath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * True when a project-log folder belongs to one of the workspace prefixes - an
 * exact match or a subdirectory of one. No prefixes (empty window) matches all.
 * Windows paths are case-insensitive: VS Code gives `c:\...` while Claude Code
 * may have made the folder as `C--...`.
 */
export function slugInScope(slug: string, prefixes: string[], ignoreCase = process.platform === 'win32'): boolean {
  if (prefixes.length === 0) { return true; }
  const s = ignoreCase ? slug.toLowerCase() : slug;
  return prefixes.some(raw => {
    const p = ignoreCase ? raw.toLowerCase() : raw;
    return s === p || s.startsWith(p + '-');
  });
}

export type InstallScope = 'user' | 'repo';

/** `synced` = Anthropic skills the Claude app syncs into ~/.claude/skills/synced/<bucket>/. */
export type SkillScope = InstallScope | 'synced';

export interface SkillInfo {
  name:        string;
  source:      'user' | 'project' | 'plugin' | 'synced';
  scope:       SkillScope;
  kind:        'skill' | 'command';
  description: string;
  category:    SkillCategory;
  pluginKey?:  string;
  enabled?:    boolean;
  /** `skillOverrides[name]` is "off" in the merged settings. */
  overrideOff: boolean;
  path:        string;
  sourceUrl?:  string;
}

const PLUGIN_KEY_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/;

export function isValidPluginKey(key: string): boolean {
  return PLUGIN_KEY_RE.test(key);
}

export function pluginSettingsFiles(workspaceRoot?: string): string[] {
  const files = [CLAUDE_SETTINGS_PATH];
  if (workspaceRoot) {
    files.push(
      path.join(workspaceRoot, '.claude', 'settings.json'),
      path.join(workspaceRoot, '.claude', 'settings.local.json'),
    );
  }
  return files;
}

/** Later files override earlier ones, matching Claude Code's user < project < local cascade. */
export function mergeEnabledPlugins(files: string[]): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) { continue; }
      const enabled = JSON.parse(fs.readFileSync(file, 'utf-8')).enabledPlugins;
      if (!enabled || typeof enabled !== 'object') { continue; }
      for (const [key, value] of Object.entries(enabled)) {
        if (typeof value === 'boolean') { merged[key] = value; }
      }
    } catch { /* unparseable settings are ignored by Claude Code too */ }
  }
  return merged;
}

/** `skillOverrides` (skill name -> "off" | other) merged the same way as enabledPlugins. */
export function mergeSkillOverrides(files: string[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const file of files) {
    const overrides = readJson(file)?.skillOverrides;
    if (!overrides || typeof overrides !== 'object') { continue; }
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === 'string') { merged[key] = value; }
    }
  }
  return merged;
}

/** Claude Code names synced skills `anthropic-skills:<name>`. */
export const SYNCED_SKILL_PREFIX = 'anthropic-skills:';

/**
 * Sets enabledPlugins[key] in one settings file, keeping every other key.
 * Throws rather than overwriting a file that does not parse.
 */
export function writeEnabledPlugin(file: string, key: string, enabled: boolean): void {
  if (!isValidPluginKey(key)) { throw new Error(`Invalid plugin key: ${key}`); }
  let data: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${file} is not a JSON object`);
    }
    data = parsed;
  }
  const current = data.enabledPlugins;
  const plugins = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...(current as Record<string, unknown>) }
    : {};
  plugins[key] = enabled;
  data.enabledPlugins = plugins;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

/**
 * Sets skillOverrides[name] = "off" in one settings file, or removes the key to turn the
 * skill back on. Keeps every other key. Throws rather than overwriting a file that does not parse.
 */
export function writeSkillOverride(file: string, name: string, enabled: boolean): void {
  if (!name) { throw new Error('Empty skill name'); }
  let data: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${file} is not a JSON object`);
    }
    data = parsed;
  }
  const current = data.skillOverrides;
  const overrides = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...(current as Record<string, unknown>) }
    : {};
  if (enabled) { delete overrides[name]; } else { overrides[name] = 'off'; }
  if (Object.keys(overrides).length) { data.skillOverrides = overrides; } else { delete data.skillOverrides; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function parseSkillDescription(filePath: string): string {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const match = content.match(/description:\s*>?\s*\n?\s*(.+?)(?:\n\S|\n---)/s);
    if (match) {
      return match[1].replace(/\n\s*/g, ' ').trim();
    }
    const singleLine = content.match(/description:\s*["']?(.+?)["']?\s*$/m);
    if (singleLine) {
      return singleLine[1].trim();
    }
  } catch { /* ignore */ }
  return '';
}

type PluginSource = string | { source?: string; repo?: string; url?: string; path?: string; ref?: string; sha?: string };

function repoWebUrl(source: PluginSource | undefined): string | undefined {
  if (!source || typeof source === 'string') { return undefined; }
  if (source.source === 'github' && source.repo) { return `https://github.com/${source.repo}`; }
  if (source.url && /^https:\/\//.test(source.url)) { return source.url.replace(/\.git$/, '').replace(/\/$/, ''); }
  return undefined;
}

/**
 * Web URL of a downloaded plugin file. `relPath` is the file's path inside the
 * plugin install folder. Returns the repo root when the host has no known blob URL form.
 */
export function pluginFileUrl(
  pluginSource: PluginSource | undefined,
  marketplaceSource: PluginSource | undefined,
  installedSha: string | undefined,
  relPath: string,
): string | undefined {
  let base: string | undefined;
  let subdir = '';
  let ref = installedSha;
  if (typeof pluginSource === 'string') {
    base = repoWebUrl(marketplaceSource);
    subdir = pluginSource;
  } else if (pluginSource) {
    base = repoWebUrl(pluginSource);
    subdir = pluginSource.path ?? '';
    ref = ref || pluginSource.sha || pluginSource.ref;
  }
  if (!base) { return undefined; }
  if (!/^https:\/\/github\.com\//.test(base)) { return base; }
  const parts = [subdir, relPath]
    .join('/')
    .split(/[\\/]+/)
    .filter(p => p && p !== '.');
  return `${base}/blob/${ref || 'HEAD'}/${parts.join('/')}`;
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return undefined; }
}

interface PluginOrigin { installPath: string; sha?: string; pluginSource?: PluginSource; marketplaceSource?: PluginSource }

function loadPluginOrigins(): Map<string, PluginOrigin> {
  const origins = new Map<string, PluginOrigin>();
  const pluginsDir = path.join(CLAUDE_DIR, 'plugins');
  const installed = readJson(path.join(pluginsDir, 'installed_plugins.json'))?.plugins ?? {};
  const marketplaces = readJson(path.join(pluginsDir, 'known_marketplaces.json')) ?? {};
  for (const [key, entries] of Object.entries<any>(installed)) {
    const [plugin, vendor] = key.split('@');
    const mkt = marketplaces[vendor];
    const mktFile = mkt?.installLocation ? readJson(path.join(mkt.installLocation, '.claude-plugin', 'marketplace.json')) : undefined;
    const pluginSource = (mktFile?.plugins ?? []).find((p: any) => p?.name === plugin)?.source;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e?.installPath) { continue; }
      origins.set(normPath(e.installPath), {
        installPath: e.installPath, sha: e.gitCommitSha, pluginSource, marketplaceSource: mkt?.source,
      });
    }
  }
  return origins;
}

export function normPath(p: string): string {
  const n = path.resolve(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function sourceUrlFor(file: string, origins: Map<string, PluginOrigin>): string | undefined {
  const target = normPath(file);
  for (const [root, o] of origins) {
    if (target.startsWith(root + path.sep)) {
      return pluginFileUrl(o.pluginSource, o.marketplaceSource, o.sha, path.relative(o.installPath, file));
    }
  }
  return undefined;
}

export interface PluginInfo {
  key:         string;
  name:        string;
  scope:       InstallScope;
  marketplace: string;
  version:     string;
  description: string;
  enabled:     boolean;
  skills:      string[];
  commands:    number;
  agents:      number;
  hooks:       boolean;
  mcpServers:  string[];
  readmePath?: string;
}

function listDir(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function countMarkdown(dir: string): number {
  return listDir(dir).filter(f => f.toLowerCase().endsWith('.md')).length;
}

/** `.mcp.json` comes in two shapes: `{ mcpServers: {...} }` and a bare name -> config map. */
function mcpServerNames(installPath: string, manifest: any): string[] {
  const names = new Set<string>();
  const add = (obj: any) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { return; }
    const servers = obj.mcpServers && typeof obj.mcpServers === 'object' ? obj.mcpServers : obj;
    for (const name of Object.keys(servers)) { names.add(name); }
  };
  add(readJson(path.join(installPath, '.mcp.json')));
  if (manifest?.mcpServers && typeof manifest.mcpServers === 'object') { add({ mcpServers: manifest.mcpServers }); }
  return Array.from(names);
}

interface ActiveInstall { key: string; installPath: string; version: string; scope: InstallScope }

/**
 * The install of each plugin that applies to this workspace. A `project` or `local`
 * install applies only in its own `projectPath`, and wins over a `user` install there.
 */
export function activePluginInstalls(pluginsDir: string, workspaceRoot?: string): ActiveInstall[] {
  const installed = readJson(path.join(pluginsDir, 'installed_plugins.json'))?.plugins ?? {};
  const root = workspaceRoot ? normPath(workspaceRoot) : undefined;
  const result: ActiveInstall[] = [];
  for (const [key, entries] of Object.entries<any>(installed)) {
    if (!isValidPluginKey(key)) { continue; }
    const list = (Array.isArray(entries) ? entries : []).filter((e: any) => e?.installPath);
    const repo = list.filter((e: any) => e.scope !== 'user' && e.projectPath && root && normPath(e.projectPath) === root);
    const user = list.filter((e: any) => (e.scope ?? 'user') === 'user');
    const entry = repo[repo.length - 1] ?? user[user.length - 1];
    if (!entry) { continue; }
    result.push({ key, installPath: entry.installPath, version: String(entry.version ?? ''), scope: repo.length ? 'repo' : 'user' });
  }
  return result;
}

/** One entry per installed plugin, including plugins that ship no skills (MCP-only, hooks-only). */
export function getPlugins(workspaceRoot?: string, pluginsDir = path.join(CLAUDE_DIR, 'plugins'), settingsFiles = pluginSettingsFiles(workspaceRoot)): PluginInfo[] {
  const enabledPlugins = mergeEnabledPlugins(settingsFiles);
  const marketplaces = readJson(path.join(pluginsDir, 'known_marketplaces.json')) ?? {};
  const plugins: PluginInfo[] = [];

  for (const { key, installPath, version, scope } of activePluginInstalls(pluginsDir, workspaceRoot)) {
    const [name, marketplace] = key.split('@');
    const manifest = readJson(path.join(installPath, '.claude-plugin', 'plugin.json'));
    const mkt = marketplaces[marketplace];
    const mktEntry = mkt?.installLocation
      ? (readJson(path.join(mkt.installLocation, '.claude-plugin', 'marketplace.json'))?.plugins ?? []).find((p: any) => p?.name === name)
      : undefined;
    const skillsDir = path.join(installPath, 'skills');
    const readme = path.join(installPath, 'README.md');
    plugins.push({
      key,
      name,
      scope,
      marketplace,
      version:     version || String(manifest?.version ?? ''),
      description: String(manifest?.description ?? mktEntry?.description ?? ''),
      enabled:     enabledPlugins[key] === true,
      skills:      listDir(skillsDir).filter(s => fs.existsSync(path.join(skillsDir, s, 'SKILL.md'))),
      commands:    countMarkdown(path.join(installPath, 'commands')),
      agents:      countMarkdown(path.join(installPath, 'agents')),
      hooks:       fs.existsSync(path.join(installPath, 'hooks', 'hooks.json')) || !!manifest?.hooks,
      mcpServers:  mcpServerNames(installPath, manifest),
      readmePath:  fs.existsSync(readme) ? readme : undefined,
    });
  }
  return plugins.sort((a, b) => a.name.localeCompare(b.name));
}

export function getMcpServers(): string[] {
  const servers = new Set<string>();
  // Legacy location (~/.claude/mcp.json) and the current one (~/.claude.json).
  for (const file of [path.join(CLAUDE_DIR, 'mcp.json'), CLAUDE_CONFIG_PATH]) {
    try {
      if (!fs.existsSync(file)) { continue; }
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      for (const name of Object.keys(data.mcpServers ?? {})) {
        servers.add(name);
      }
    } catch { /* ignore */ }
  }
  return Array.from(servers);
}

type SkillBase = Pick<SkillInfo, 'source' | 'scope'> & Partial<Pick<SkillInfo, 'pluginKey' | 'enabled'>>;

/** `<dir>/skills/<name>/SKILL.md` and `<dir>/commands/<name>.md`, named with `prefix` (`plugin:` for plugins). */
function collectSkills(dir: string, prefix: string, base: SkillBase, origins: Map<string, PluginOrigin>): SkillInfo[] {
  const out: SkillInfo[] = [];
  const add = (name: string, kind: SkillInfo['kind'], file: string) => {
    const description = parseSkillDescription(file);
    const sourceUrl = base.source === 'plugin' ? sourceUrlFor(file, origins) : undefined;
    out.push({ ...base, name: prefix + name, kind, overrideOff: false, description, category: categorizeSkill(name, description), path: file, sourceUrl });
  };
  const skillsDir = path.join(dir, 'skills');
  for (const name of listDir(skillsDir)) {
    const file = path.join(skillsDir, name, 'SKILL.md');
    if (fs.existsSync(file)) { add(name, 'skill', file); }
  }
  const commandsDir = path.join(dir, 'commands');
  for (const entry of listDir(commandsDir)) {
    const file = path.join(commandsDir, entry);
    if (!entry.toLowerCase().endsWith('.md')) { continue; }
    try { if (!fs.statSync(file).isFile()) { continue; } } catch { continue; }
    add(entry.slice(0, -3), 'command', file);
  }
  return out;
}

/**
 * Every skill and command Claude Code loads here: user (~/.claude), repo (<root>/.claude),
 * and each active plugin's (named `plugin:name`, as Claude Code invokes them).
 */
export function getSkills(workspaceRoot?: string, claudeDir = CLAUDE_DIR, settingsFiles = pluginSettingsFiles(workspaceRoot)): SkillInfo[] {
  const enabledPlugins = mergeEnabledPlugins(settingsFiles);
  const overrides = mergeSkillOverrides(settingsFiles);
  const origins = loadPluginOrigins();
  const skills: SkillInfo[] = [];

  skills.push(...collectSkills(claudeDir, '', { source: 'user', scope: 'user' }, origins));
  const syncedDir = path.join(claudeDir, 'skills', 'synced');
  for (const bucket of listDir(syncedDir)) {
    const bucketDir = path.join(syncedDir, bucket);
    try { if (!fs.statSync(bucketDir).isDirectory()) { continue; } } catch { continue; }
    for (const name of listDir(bucketDir)) {
      const file = path.join(bucketDir, name, 'SKILL.md');
      if (!fs.existsSync(file)) { continue; }
      const description = parseSkillDescription(file);
      skills.push({
        name: SYNCED_SKILL_PREFIX + name, source: 'synced', scope: 'synced', kind: 'skill', overrideOff: false,
        description, category: categorizeSkill(name, description), path: file,
      });
    }
  }
  if (workspaceRoot && normPath(path.join(workspaceRoot, '.claude')) !== normPath(claudeDir)) {
    skills.push(...collectSkills(path.join(workspaceRoot, '.claude'), '', { source: 'project', scope: 'repo' }, origins));
  }
  for (const p of activePluginInstalls(path.join(claudeDir, 'plugins'), workspaceRoot)) {
    const name = p.key.split('@')[0];
    skills.push(...collectSkills(p.installPath, name + ':', {
      source: 'plugin', scope: p.scope, pluginKey: p.key, enabled: enabledPlugins[p.key] === true,
    }, origins));
  }

  for (const s of skills) {
    s.overrideOff = overrides[s.name] === 'off';
    if (s.overrideOff) { s.enabled = false; }
    else if (s.source !== 'plugin') { s.enabled = true; }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}
