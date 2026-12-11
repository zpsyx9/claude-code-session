// Webview entry point. Bundled by esbuild into out/webview/bundle.js.
// The outer panel.ts HTML template injects window.__ROBOT_URI__ before this script runs,
// and keeps script-src 'unsafe-inline' so inline onclick handlers can still call the
// functions we expose on window at the bottom of this file.

declare function acquireVsCodeApi(): {
  postMessage: (msg: unknown) => void;
  setState: (state: unknown) => void;
  getState: () => any;
};
import { getContextLimit } from '../session/types';

const vscodeApi = acquireVsCodeApi();

// ─── Activity labels ────────────────────────────────────────────────────────
const ACTIVITY_LABELS = {
  idle:       'Idle',
  thinking:   'Thinking',
  user_sent:  'Waiting',
  tooling:    'Working',
  responding: 'Responding',
  sleeping:   'Sleeping',
};

const ENTRYPOINT_LABELS = { 'claude-vscode': 'VS Code', 'cli': 'CLI', 'claude-desktop': 'Desktop' };

const ACTIVE_STATES = new Set(['tooling', 'user_sent', 'thinking', 'responding']);

// ─── Formatting helpers ─────────────────────────────────────────────────────
function fmtTokens(n) {
  if (!n || n <= 0) return '\u2014';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function ctxLevel(pct) {
  if (pct >= 90) return 'red';
  if (pct >= 75) return 'orange';
  if (pct >= 50) return 'yellow';
  if (pct >= 25) return 'yellow-green';
  return 'green';
}

const LEVEL_RANK = { 'green': 1, 'yellow-green': 2, 'yellow': 3, 'orange': 4, 'red': 5 };
function worseLevel(a, b) {
  return (LEVEL_RANK[a] || 0) >= (LEVEL_RANK[b] || 0) ? a : b;
}

function fmtTime(ts) {
  if (!ts) return '\u2014';
  const d = new Date(ts);
  const h = d.getHours();
  const m = d.getMinutes().toString().padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return h12 + ':' + m + ' ' + ampm;
}

function fmtDuration(startTs) {
  if (!startTs) return '\u2014';
  const elapsed = Date.now() - startTs;
  const totalSecs = Math.floor(elapsed / 1000);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  if (hrs > 0) return hrs + 'h ' + mins.toString().padStart(2, '0') + 'm ' + secs.toString().padStart(2, '0') + 's';
  if (mins > 0) return mins + 'm ' + secs.toString().padStart(2, '0') + 's';
  return secs + 's';
}

function fmtAgo(ts) {
  if (!ts) return '\u2014';
  const secs = Math.floor((Date.now() - ts) / 1000);
  if (secs < 60) return 'just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return mins + 'm ago';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  const days = Math.floor(hrs / 24);
  return days + 'd ago';
}

// "claude-sonnet-5-5-20260101" -> "Sonnet 5.5", "claude-fable-5" -> "Fable 5"
function modelLabel(model) {
  if (!model) return '\u2014';
  const m = model.replace(/^claude-/, '').replace(/-\d{8}$/, '').match(/^([a-z]+)(?:-(\d+)(?:-(\d+))?)?/i);
  if (!m) return model;
  const name = m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return m[2] ? name + ' ' + m[2] + (m[3] ? '.' + m[3] : '') : name;
}

// ─── Build session card ─────────────────────────────────────────────────────
// [short label for the card, full label for the tooltip]
const MODE_LABELS = {
  'default': ['Ask', 'Ask Before Edit'],
  'plan': ['Plan', 'Plan Mode'],
  'auto-edit': ['Auto edit', 'Auto Edit'],
  'full-auto': ['Full auto', 'Full Auto'],
  'bypassPermissions': ['YOLO', 'YOLO (bypass permissions)'],
  'none': ['None', 'None'],
};

// "2:10 PM · 1h 12m" for today (duration ticks live), "Sep 30, 2:10 PM" otherwise
function fmtStarted(ts) {
  if (!ts) return '\u2014';
  const d = new Date(ts);
  if (d.toDateString() === new Date().toDateString()) {
    return fmtTime(ts) + ' &middot; <span data-duration-start="' + ts + '">' + fmtDuration(ts) + '</span>';
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' + fmtTime(ts);
}

// Every session gets this same compact card; `focused` only adds the highlight ring.
function buildCard(s, focused) {
  const card = document.createElement('div');
  card.className = focused ? 'session-card focused' : 'session-card';
  card.dataset.sessionId = s.sessionId;
  card.dataset.activity = s.activity;
  card.tabIndex = 0;
  card.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'openSession', sessionId: s.sessionId });
  });
  card.addEventListener('keydown', e => {
    if (e.target === card && e.key === 'Enter') vscodeApi.postMessage({ type: 'openSession', sessionId: s.sessionId });
  });

  const pct = s.contextPct > 0 ? s.contextPct : 0;
  const name = esc(s.chatTitle || s.projectName || s.slug);
  const [modeShort, modeFull] = MODE_LABELS[s.permissionMode] || [s.permissionMode || '\u2014', s.permissionMode || '\u2014'];
  const label = ACTIVITY_LABELS[s.activity] || s.activity;

  const errors = s.toolErrorCount || 0;
  const errRate = s.toolUseCount ? Math.round(100 * errors / s.toolUseCount) : 0;

  card.innerHTML = `
    <div class="card-top">
      <span class="status-dot" data-status="${s.activity}" data-active="${ACTIVE_STATES.has(s.activity)}"></span>
      <span class="session-name">${name}</span>
      ${s.activity === 'idle'
        ? '<span class="your-turn-badge"><span class="your-turn-dot"></span>YOUR TURN</span>'
        : `<span class="activity-badge"><span class="activity-dot"></span>${label}</span>`
      }
    </div>
    <div class="card-meta">
      <span class="model-chip">${modelLabel(s.model)}</span>
      <span class="card-mode" title="${modeFull}">${modeShort}</span>
      ${errors > 0
        ? `<span class="card-errors" title="Tool errors: ${errors} of ${s.toolUseCount} calls (${errRate}%)">${errors} err</span>`
        : ''}
      <span class="card-started">${fmtStarted(s.startedAt)}</span>
    </div>
    <button class="card-dismiss" title="Remove from list" aria-label="Remove session from list">\u00d7</button>
    <div class="card-context">
      <div class="context-bar-track">
        <div class="context-bar-fill" data-level="${ctxLevel(pct)}" style="width:${pct}%"></div>
      </div>
      <span class="card-context-pct">${pct > 0 ? pct + '%' : '\u2014'}</span>
    </div>
  `;

  card.querySelector('.card-dismiss').addEventListener('click', e => {
    e.stopPropagation();
    vscodeApi.postMessage({ type: 'dismissSession', sessionId: s.sessionId });
  });

  return card;
}

// ─── Session hover: context usage (like /context) ───────────────────────────
// Category sizes are estimates from the logged request shape; Messages is the remainder of the
// last request's real input total, so the rows always add up to the measured context.
const AUTOCOMPACT_BUFFER_TOKENS = 33_000;
const CTX_TIP_DELAY_MS = 400;

function fmtCtxTokens(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'm';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(Math.max(0, Math.round(n)));
}

function fmtCtxPct(n, limit) {
  const p = 100 * n / limit;
  if (p > 0 && p < 0.1) return '<0.1%';
  return p.toFixed(1) + '%';
}

// Everything dropped from the card face also lives in this panel, under the context table.
function sessionStatLines(s) {
  return [
    s.currentFile && 'File: ' + s.currentFile,
    'Source: ' + (ENTRYPOINT_LABELS[s.entrypoint] || s.entrypoint || '\u2014'),
    'Turns: ' + (s.turnCount || '\u2014') + '  Tools: ' + (s.toolUseCount || '\u2014')
      + '  Errors: ' + (s.toolErrorCount || 0),
    'In: ' + fmtTokens(s.lastInputTokens) + ' / ' + fmtTokens(s.inputTokens),
    'Out: ' + fmtTokens(s.lastOutputTokens) + ' / ' + fmtTokens(s.outputTokens),
    s.lastInputTokens > 0 && 'Last req: ' + fmtTokens(s.lastCacheRead) + ' cache, '
      + fmtTokens(s.lastCacheCreate) + ' wrote, '
      + fmtTokens(s.lastInputTokens - s.lastCacheRead - s.lastCacheCreate) + ' new ('
      + Math.round(100 * s.lastCacheRead / s.lastInputTokens) + '% hit)',
  ].filter(Boolean);
}

function contextRows(s, limit) {
  const used = s.lastInputTokens || 0;
  const c = s.context;
  const rows = [];
  if (c) {
    rows.push(
      { key: 'system',   label: 'System prompt',           tokens: c.systemPrompt },
      { key: 'tools',    label: 'System tools',            tokens: c.systemTools },
      { key: 'mcp',      label: 'MCP tools',               tokens: c.mcpTools },
      { key: 'mcpinstr', label: 'MCP server instructions', tokens: c.mcpInstructions },
      { key: 'memory',   label: 'Memory files',            tokens: c.memoryFiles },
      { key: 'skills',   label: 'Skills',                  tokens: c.skills },
    );
    const fixed = rows.reduce((n, r) => n + r.tokens, 0);
    // Before the first response there is no measured total to subtract from.
    if (used > 0) rows.push({ key: 'messages', label: 'Messages', tokens: Math.max(0, used - fixed) });
  } else if (used > 0) {
    rows.push({ key: 'messages', label: 'Used', tokens: used });
  }
  const shown = rows.filter(r => r.tokens > 0);
  const total = used > 0 ? used : shown.reduce((n, r) => n + r.tokens, 0);
  const buffer = Math.min(AUTOCOMPACT_BUFFER_TOKENS, Math.max(0, limit - total));
  shown.push({ key: 'buffer', label: 'Autocompact buffer', tokens: buffer });
  shown.push({ key: 'free', label: 'Free space', tokens: Math.max(0, limit - total - buffer) });
  return { rows: shown, total };
}

function buildContextTip(s) {
  const limit = getContextLimit(s.model);
  const { rows, total } = contextRows(s, limit);
  const bar = rows.filter(r => r.key !== 'free')
    .map(r => `<span class="ctx-seg" data-cat="${r.key}" style="width:${(100 * r.tokens / limit).toFixed(2)}%"></span>`)
    .join('');
  const table = rows.map(r => `
      <span class="ctx-cat"><span class="ctx-swatch" data-cat="${r.key}"></span>${r.label}</span>
      <span class="ctx-num">${fmtCtxTokens(r.tokens)}</span>
      <span class="ctx-num">${fmtCtxPct(r.tokens, limit)}</span>`).join('');
  const memory = (s.context?.memory || []).map(m => `
      <span class="ctx-path" title="${escAttr(m.path)}">${esc(m.path)}</span>
      <span class="ctx-num">${fmtCtxTokens(m.tokens)}</span>`).join('');
  return `
    <div class="ctx-title">Context usage</div>
    <div class="ctx-model">${esc(s.model || '\u2014')}</div>
    <div class="ctx-total">${fmtCtxTokens(total)} / ${fmtCtxTokens(limit)} tokens (${Math.round(100 * total / limit)}%)</div>
    <div class="ctx-bar">${bar}</div>
    <div class="ctx-grid ctx-grid-3">
      <span class="ctx-head">Category</span><span class="ctx-head ctx-num">Tokens</span><span class="ctx-head ctx-num">%</span>${table}
    </div>
    ${memory ? `<div class="ctx-grid ctx-grid-2"><span class="ctx-head">Memory files</span><span></span>${memory}</div>` : ''}
    ${s.context ? '' : '<div class="ctx-note">No request shape in this log - categories not available.</div>'}
    <div class="ctx-stats">${sessionStatLines(s).map(esc).join('\n')}</div>
  `;
}

const ctxTip = document.createElement('div');
ctxTip.className = 'ctx-tooltip';
ctxTip.hidden = true;
document.body.appendChild(ctxTip);
let _ctxTipTimer = null;
let _ctxTipSessionId = null;

function hideCtxTip() {
  clearTimeout(_ctxTipTimer);
  _ctxTipSessionId = null;
  ctxTip.hidden = true;
}

function placeCtxTip(card) {
  const r = card.getBoundingClientRect();
  const tipH = ctxTip.offsetHeight;
  const below = r.bottom + 4;
  ctxTip.style.left = '4px';
  ctxTip.style.top = (below + tipH > window.innerHeight ? Math.max(4, r.top - tipH - 4) : below) + 'px';
}

function cardFor(sessionId) {
  return document.querySelector(`.session-card[data-session-id="${CSS.escape(sessionId)}"]`);
}

// Looks the card up by id: the one hovered may have been replaced by a re-render since.
function showCtxTip(sessionId) {
  const s = _lastSessions.find(x => x.sessionId === sessionId);
  const card = cardFor(sessionId);
  if (!s || !card) return hideCtxTip();
  _ctxTipSessionId = s.sessionId;
  ctxTip.innerHTML = buildContextTip(s);
  ctxTip.hidden = false;
  placeCtxTip(card);
}

// Cards are rebuilt on every update; keep an open panel live on the new card.
function refreshCtxTip() {
  if (_ctxTipSessionId) showCtxTip(_ctxTipSessionId);
}

{
  const list = document.getElementById('session-list');
  list?.addEventListener('mouseover', ev => {
    const card = ev.target.closest('.session-card');
    if (!card || card.contains(ev.relatedTarget)) return;
    if (card.dataset.sessionId === _ctxTipSessionId) return;
    hideCtxTip();
    const id = card.dataset.sessionId;
    _ctxTipTimer = setTimeout(() => showCtxTip(id), CTX_TIP_DELAY_MS);
  });
  list?.addEventListener('mouseout', ev => {
    const card = ev.target.closest('.session-card');
    const to = ev.relatedTarget && ev.relatedTarget.closest ? ev.relatedTarget.closest('.session-card') : null;
    if (card && to !== card) hideCtxTip();
  });
  window.addEventListener('scroll', hideCtxTip, true);
}

// ─── Render sessions ────────────────────────────────────────────────────────
// The session the user last switched to via an editor tab; null = follow most recent.
let _pinnedSessionId: string | null = null;
let _lastSessions: any[] = [];
let _renderedSessionId: string | null = null;

function renderSessions(sessions) {
  _lastSessions = sessions || [];
  const list = document.getElementById('session-list');

  // Sort by most recent first
  const sorted = _lastSessions
    .slice()
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));

  if (sorted.length === 0) {
    list.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'empty-state'; d.id = 'empty-msg';
    const icon = document.createElement('div');
    icon.className = 'empty-icon';
    icon.textContent = '○';
    d.appendChild(icon);
    d.appendChild(document.createTextNode('No active Claude session in this project'));
    list.appendChild(d);
    return;
  }

  // Show the session picked via its editor tab, else the most recent one
  const shown = sorted.find(s => s.sessionId === _pinnedSessionId) || sorted[0];
  const switched = _renderedSessionId !== null && _renderedSessionId !== shown.sessionId;
  _renderedSessionId = shown.sessionId;

  list.innerHTML = '';
  // Stable order (newest start first) so cards don't reshuffle as activity changes
  const ordered = sorted.slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  for (const s of ordered) {
    const card = buildCard(s, s === shown);
    if (switched && s === shown) card.classList.add('swap-in');
    list.appendChild(card);
  }

  // Re-apply cached usage data to the newly built card
  if (_lastUsage) updateUsageMeters(_lastUsage);
  refreshCtxTip();

  // Update per-card animations
  updateAllAnimations(sorted);

  _focusedForTokens = shown.sessionId;
  if (_tokenScope === 'session') renderTokenActivity();

  // Update robot status bar
  const txt = document.getElementById('robot-bar-text');
  const isWorking = ACTIVE_STATES.has(shown.activity);
  if (txt) {
    const showAction = isWorking && shown.activity !== 'thinking' && shown.lastAction;
    const raw = showAction ? shown.lastAction : (ACTIVITY_LABELS[shown.activity] || 'Idle');
    const spaceIdx = raw.indexOf(' ');
    if (spaceIdx > 0 && isWorking) {
      const verb = raw.slice(0, spaceIdx);
      const target = raw.slice(spaceIdx + 1);
      txt.innerHTML = verb + ' <span class="action-target">' + target.replace(/</g, '&lt;') + '</span>';
    } else {
      txt.textContent = raw;
    }
  }
  // Drive robot bar animation
  const newAnim = pickAnim(shown.activity, shown.lastAction);
  if (!_animStates['__bar'] || _animStates['__bar'].anim !== newAnim) {
    _animStates['__bar'] = { anim: newAnim, frame: 0 };
  }
}

// ─── Git activity ───────────────────────────────────────────────────────────
const ACTIVITY_VERBS = {
  pushed: 'Pushed', pulled: 'Pulled', merged: 'Merged',
  committed: 'Committed', fetched: 'Fetched', rebased: 'Rebased',
};
const ACTIVITY_LIVE_MS = 60_000;
let _gitActivity = [];

function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

function renderGitActivity(activity) {
  _gitActivity = activity;
  const box = document.getElementById('git-activity');
  const text = document.getElementById('git-activity-text');
  const ago = document.getElementById('git-activity-ago');
  const hist = document.getElementById('git-history');
  if (!box || !text || !ago) return;

  // Headline: the latest push or pull if there is one, otherwise the latest event.
  const last = activity.find(e => e.kind === 'pushed' || e.kind === 'pulled') || activity[0];
  if (last) {
    box.dataset.kind = last.kind;
    text.textContent = ACTIVITY_VERBS[last.kind] + (last.repo ? ' \u00b7 ' + last.repo : '');
    ago.dataset.agoTs = String(last.ts);
  } else {
    box.dataset.kind = 'none';
    text.textContent = 'No recent activity';
    delete ago.dataset.agoTs;
    ago.textContent = '';
  }
  tickAgo();

  if (hist) {
    hist.innerHTML = activity.length
      ? activity.map(e =>
          '<div class="git-history-row" data-kind="' + e.kind + '"><span class="git-activity-dot"></span>'
          + '<span class="git-history-verb">' + ACTIVITY_VERBS[e.kind] + '</span>'
          + '<span class="git-history-label" title="' + esc((e.repo || '') + ' ' + e.label) + '">'
          + (e.repo ? '<span class="git-history-repo">' + esc(e.repo) + '</span> ' : '') + esc(e.label) + '</span>'
          + '<span class="git-history-ago" data-ago-ts="' + e.ts + '">' + fmtAgo(e.ts) + '</span></div>'
        ).join('')
      : '<div class="cap-item" style="color:var(--text-muted);">No activity yet</div>';
  }
}

// Keep "3m ago" fresh and flag anything under a minute old as live.
function tickAgo() {
  document.querySelectorAll('[data-ago-ts]').forEach(el => {
    const ts = parseInt((el as HTMLElement).dataset.agoTs, 10);
    if (ts) el.textContent = fmtAgo(ts);
  });
  const box = document.getElementById('git-activity');
  const ts = parseInt(document.getElementById('git-activity-ago')?.dataset.agoTs || '', 10);
  if (box) box.classList.toggle('live', !!ts && Date.now() - ts < ACTIVITY_LIVE_MS);
}
setInterval(tickAgo, 5000);

document.getElementById('git-history-toggle')?.addEventListener('click', e => {
  const btn = e.currentTarget as HTMLElement;
  const hist = document.getElementById('git-history');
  const open = btn.getAttribute('aria-expanded') !== 'true';
  btn.setAttribute('aria-expanded', String(open));
  if (hist) hist.hidden = !open;
});

// ─── Message handling ───────────────────────────────────────────────────────
window.addEventListener('message', e => {
  const msg = e.data;

  if (msg.type === 'sessionsUpdate') {
    renderSessions(msg.sessions);
  }

  if (msg.type === 'focusSession') {
    _pinnedSessionId = msg.sessionId;
    renderSessions(_lastSessions);
  }

  if (msg.type === 'projectInfo') {
    const d = msg.data;
    const ws = document.getElementById('pi-workspace');
    const pp = document.getElementById('pi-path');
    if (ws) ws.textContent = d.workspace || '\u2014';
    if (pp) {
      pp.textContent = d.workspacePath || '';
      pp.title = d.workspacePath || '';
      pp.dataset.path = d.workspacePath || '';
    }

    // Git status section
    const gr = document.getElementById('git-repo');
    if (gr) {
      if (d.gitRemote) {
        const vis = d.isPrivate === true ? 'private' : d.isPrivate === false ? 'public' : '';
        gr.innerHTML = '<a class="link" title="Open on GitHub" onclick="vscodeApi.postMessage({type:\'openUrl\',url:\'https://github.com/' + d.gitRemote + '\'})">' + d.gitRemote + ' \u2197</a>'
          + (vis ? ' <span class="vis-chip">' + vis + '</span>' : '');
      } else {
        gr.textContent = d.repoName || '\u2014';
      }
    }
    const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    setEl('git-branch2', d.gitBranch || '\u2014');
    setEl('git-uncommitted', d.uncommittedCount > 0 ? d.uncommittedCount + ' uncommitted' : 'Clean');
    setEl('git-ahead-behind', (d.ahead || d.behind) ? '\u2191' + (d.ahead || 0) + ' \u2193' + (d.behind || 0) : '');
    const glc = document.getElementById('git-last-commit');
    if (glc) { glc.textContent = d.gitLastCommit || '\u2014'; glc.title = d.gitLastCommit || ''; }
    setEl('git-issues', d.openIssues != null ? String(d.openIssues) : '\u2014');
    setEl('git-prs', d.openPRs != null ? String(d.openPRs) : '\u2014');
    setEl('git-stashes', String(d.stashCount || 0));
    renderGitActivity(d.activity || []);
  }

  if (msg.type === 'envData') {
    const d = msg.data;

    // Recent files
    const rfList = document.getElementById('recent-files-list');
    if (rfList) {
      if (d.recentFiles && d.recentFiles.length > 0) {
        rfList.innerHTML = d.recentFiles.map(f =>
          '<div class="cap-item"><span class="cap-dot" data-status="detected"></span><a class="link" onclick="vscodeApi.postMessage({type:\'openFile\',file:\'' + f + '\'})">' + f + '</a></div>'
        ).join('');
      } else {
        rfList.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">No files yet</div>';
      }
    }

    // MCP servers
    const mcpList = document.getElementById('mcp-list');
    if (mcpList) {
      if (d.mcpServers && d.mcpServers.length > 0) {
        mcpList.innerHTML = d.mcpServers.map(s =>
          '<div class="cap-item"><span class="cap-dot" data-status="connected"></span><span>' + s + '</span></div>'
        ).join('');
      } else {
        mcpList.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">None configured</div>';
      }
    }

    // Skills
    _allSkills = d.skills || [];
    _allPlugins = d.plugins || [];
    renderSkills();

    // CLIs
    renderClis(d.clis || []);

    // Session history
    const shList = document.getElementById('session-history-list');
    if (shList) {
      if (d.recentSessions && d.recentSessions.length > 0) {
        shList.innerHTML = d.recentSessions.map(s => {
          const ago = fmtAgo(s.lastSeen);
          const dot = ACTIVE_STATES.has(s.activity) ? 'connected' : (s.activity === 'sleeping' ? 'no' : 'detected');
          const title = s.title.length > 28 ? s.title.slice(0, 28) + '\u2026' : s.title;
          return '<div class="cap-item" style="justify-content:space-between;"><span style="display:flex;align-items:center;gap:6px;min-width:0;"><span class="cap-dot" data-status="' + dot + '"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + title + '</span></span><span style="color:var(--text-muted);font-size:var(--fs-xs);flex-shrink:0;">' + ago + '</span></div>';
        }).join('');
      } else {
        shList.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">No sessions</div>';
      }
    }
  }

  if (msg.type === 'usageUpdate') {
    updateUsageMeters(msg.usage);
  }

  if (msg.type === 'tokenActivity') {
    renderTokenActivity(msg.events || []);
  }

  if (msg.type === 'configSync') {
    _configSync = msg.state;
    renderConfigSync();
  }

});

// ─── claude-config sync button ─────────────────────────────────────────────
const CONFIG_SYNC_STALE_MS = 12 * 3600_000;
let _configSync = null;

function shortAgo(ts) {
  const secs = Math.floor((Date.now() - ts) / 1000);
  if (secs < 60) return 'now';
  if (secs < 3600) return Math.floor(secs / 60) + 'm';
  if (secs < 86400) return Math.floor(secs / 3600) + 'h';
  return Math.floor(secs / 86400) + 'd';
}

function renderConfigSync() {
  const btn = document.getElementById('config-sync');
  const text = document.getElementById('config-sync-text');
  const s = _configSync;
  if (!btn || !text || !s) return;
  btn.hidden = !s.available;
  if (!s.available) return;
  const when = (ts) => ts ? new Date(ts).toLocaleString() : 'never';
  let state, label;
  if (s.running) {
    state = 'running'; label = 'cfg ...';
  } else if (!s.okTs && !s.ts) {
    state = 'stale'; label = 'cfg never';
  } else if (!s.ok) {
    state = 'fail'; label = 'cfg FAIL';
  } else {
    state = Date.now() - s.okTs > CONFIG_SYNC_STALE_MS ? 'stale' : 'ok';
    label = 'cfg ' + shortAgo(s.okTs);
  }
  btn.dataset.state = state;
  text.textContent = label;
  btn.title = 'claude-config sync - click to sync now\n'
    + 'Last good: ' + when(s.okTs) + '\n'
    + 'Last run: ' + when(s.ts) + '\n'
    + 'Result: ' + (s.msg || '-');
}
setInterval(renderConfigSync, 15_000);

// ─── Duration ticker — updates elapsed time every 1s ───────────────────────
setInterval(() => {
  const els = document.querySelectorAll('[data-duration-start]');
  els.forEach(el => {
    const start = parseInt(el.dataset.durationStart, 10);
    if (start) el.textContent = fmtDuration(start);
  });
}, 1000);

// ─── Usage refresh ─────────────────────────────────────────────────────────
function refreshUsage() {
  // Reset bars and markers to 0, force reflow, then fetch — gives the "fill up" animation
  const sessBar = document.getElementById('usage-today-bar');
  const weekBar = document.getElementById('usage-week-bar');
  const sessMarker = document.getElementById('usage-today-marker');
  const weekMarker = document.getElementById('usage-week-marker');

  // Disable transitions, snap to 0
  [sessBar, weekBar].forEach(el => { if (el) { el.style.transition = 'none'; el.style.width = '0%'; } });
  [sessMarker, weekMarker].forEach(el => { if (el) { el.style.transition = 'none'; el.style.left = '0%'; } });

  // Force reflow so the browser registers 0% before we re-enable transitions
  if (sessBar) sessBar.offsetWidth;

  // Re-enable transitions
  requestAnimationFrame(() => {
    [sessBar, weekBar].forEach(el => { if (el) el.style.transition = ''; });
    [sessMarker, weekMarker].forEach(el => { if (el) el.style.transition = ''; });
    vscodeApi.postMessage({ type: 'refreshUsage' });
  });
}

// ─── Usage meters ──────────────────────────────────────────────────────────
function fmtResetIn(ms) {
  if (ms <= 0) return '';
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return 'resets in ' + mins + 'm';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return 'resets in ' + hrs + 'h ' + (mins % 60) + 'm';
  return 'resets in ' + Math.floor(hrs / 24) + 'd';
}

// Store usage data for time marker animation
let _lastUsage = null;

// Delta-based pace level: how far ahead or behind the timing marker the usage bar is.
// Negative delta = under-pacing (green territory); positive = outpacing (warming up).
function paceLevel(usagePct, timePct) {
  const delta = usagePct - timePct;
  if (delta <= -20) return 'green';         // deeply behind the line → dark green
  if (delta <= -5)  return 'yellow-green';  // slightly behind → lighter green
  if (delta <= 5)   return 'yellow';        // about on pace / just crossed
  if (delta <= 20)  return 'orange';        // moderately ahead
  return 'red';                              // way ahead / burning fast
}

function updateUsageMeters(usage) {
  if (!usage) return;
  _lastUsage = usage;
  _lastUsageTime = Date.now();

  const sessPct = Math.round(usage.sessionPct);
  const weekPct = Math.round(usage.weeklyPct);

  const sessReset = fmtResetIn(usage.sessionResetMs);
  const weekReset = fmtResetIn(usage.weeklyResetMs);

  const sessVal = document.getElementById('usage-today-value');
  const weekVal = document.getElementById('usage-week-value');

  const extraEl = document.getElementById('usage-extra');
  const sessChip = document.getElementById('usage-today-chip');
  const weekChip = document.getElementById('usage-week-chip');

  const isExtra = !!(usage.overageInUse) || sessPct >= 100 || weekPct >= 100;

  // The strip stays thin: just the percentage. Reset countdown and plan go in the tooltip.
  const plan = usage.planTier ? ' (Claude ' + usage.planTier + ')' : '';
  if (sessVal) sessVal.textContent = usage.live ? sessPct + '%' : '\u2014';
  if (weekVal) weekVal.textContent = usage.live ? weekPct + '%' : '\u2014';
  if (sessChip) sessChip.title = usage.live ? 'Session: ' + sessPct + '% used' + (sessReset ? ', ' + sessReset : '') + plan : 'No credentials found';
  if (weekChip) weekChip.title = usage.live ? 'This week: ' + weekPct + '% used' + (weekReset ? ', ' + weekReset : '') + plan : 'No credentials found';
  if (extraEl) extraEl.hidden = !(usage.live && isExtra);

  const sessBar = document.getElementById('usage-today-bar');
  const weekBar = document.getElementById('usage-week-bar');

  // Pace-based coloring: delta between usage% and time-elapsed% drives the color.
  // Behind the timing line → green; ahead → yellow/orange/red.
  const sessTimePct = usage.live ? Math.max(0, Math.min(100, ((usage.sessionWindowMs - usage.sessionResetMs) / usage.sessionWindowMs) * 100)) : sessPct;
  const weekTimePct = usage.live ? Math.max(0, Math.min(100, ((usage.weeklyWindowMs  - usage.weeklyResetMs)  / usage.weeklyWindowMs)  * 100)) : weekPct;
  const sessLevel = paceLevel(sessPct, sessTimePct);
  const weekLevel = paceLevel(weekPct, weekTimePct);

  if (sessBar) { sessBar.style.width = Math.min(100, sessPct) + '%'; sessBar.dataset.level = sessLevel; }
  if (weekBar) { weekBar.style.width = Math.min(100, weekPct) + '%'; weekBar.dataset.level = weekLevel; }

  updateTimeMarkers(usage);
}

let _lastUsageTime = Date.now();

function updateTimeMarkers(usage) {
  if (!usage || !usage.live) return;

  // Time elapsed = window - remaining. Position = elapsed / window.
  const sessElapsed = usage.sessionWindowMs - usage.sessionResetMs;
  const sessTimePct = Math.max(0, Math.min(100, (sessElapsed / usage.sessionWindowMs) * 100));

  const weekElapsed = usage.weeklyWindowMs - usage.weeklyResetMs;
  const weekTimePct = Math.max(0, Math.min(100, (weekElapsed / usage.weeklyWindowMs) * 100));

  const sessMarker = document.getElementById('usage-today-marker');
  const weekMarker = document.getElementById('usage-week-marker');

  if (sessMarker) sessMarker.style.left = sessTimePct + '%';
  if (weekMarker) weekMarker.style.left = weekTimePct + '%';

}

// ─── Token Activity line chart ──────────────────────────────────────────────
// Connected line + dots over real assistant-message token counts. Real data,
// no estimation. The canvas size stays 100px tall; the window toggle filters
// events client-side to the selected lookback.
let _lastTokenEvents = [];
const TOKEN_WINDOW_DEFAULT = 5;
let _tokenWindowHours = TOKEN_WINDOW_DEFAULT;
let _tokenScope: 'all' | 'session' = 'all';
let _focusedForTokens: string | null = null;

function fmtTokensShort(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1_000)     return Math.round(n / 1_000) + 'k';
  return String(n);
}

// Round up to the next 1/2/5 × 10^n so axis ticks land on nice numbers.
function niceCeil(n) {
  if (n <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(n)));
  const rel = n / pow;
  let mul;
  if      (rel <= 1) mul = 1;
  else if (rel <= 2) mul = 2;
  else if (rel <= 5) mul = 5;
  else               mul = 10;
  return mul * pow;
}

// Tick positions on the X axis for a given window in hours.
function xAxisTicks(windowHours) {
  if (windowHours < 0.1)  return [{ hoursAgo: 5/60,   label: '5m ago' },  { hoursAgo: 2.5/60,  label: '2m' },  { hoursAgo: 0, label: 'now' }];
  if (windowHours < 0.3)  return [{ hoursAgo: 15/60,  label: '15m ago' }, { hoursAgo: 10/60,   label: '10m' }, { hoursAgo: 5/60, label: '5m' }, { hoursAgo: 0, label: 'now' }];
  if (windowHours < 0.6)  return [{ hoursAgo: 30/60,  label: '30m ago' }, { hoursAgo: 20/60,   label: '20m' }, { hoursAgo: 10/60, label: '10m' }, { hoursAgo: 0, label: 'now' }];
  if (windowHours <= 1)   return [{ hoursAgo: 1,      label: '1h ago' },  { hoursAgo: 0.5,     label: '30m' }, { hoursAgo: 0, label: 'now' }];
  if (windowHours <= 5)   return [{ hoursAgo: 5,      label: '5h ago' },  { hoursAgo: 3,       label: '3h' },  { hoursAgo: 1, label: '1h' }, { hoursAgo: 0, label: 'now' }];
  if (windowHours <= 12)  return [{ hoursAgo: 12,     label: '12h ago' }, { hoursAgo: 8,       label: '8h' },  { hoursAgo: 4, label: '4h' }, { hoursAgo: 0, label: 'now' }];
  return                         [{ hoursAgo: 24,     label: '24h ago' }, { hoursAgo: 16,      label: '16h' }, { hoursAgo: 8, label: '8h' }, { hoursAgo: 0, label: 'now' }];
}

// Bucket count scales with the chosen window — finer slices for short views.
function bucketCountFor(windowHours) {
  if (windowHours < 0.1) return 10; // 5m  → ~30s bars
  if (windowHours < 0.3) return 15; // 15m → ~1m bars
  if (windowHours < 0.6) return 15; // 30m → ~2m bars
  if (windowHours <= 1)  return 12; // 1h  → 5m bars
  if (windowHours <= 5)  return 30; // 5h  → 10m bars
  if (windowHours <= 12) return 24; // 12h → 30m bars
  return 24;                        // 24h → 1h bars
}

// Label for the legend range ("last 30m" / "last 5h" / etc.).
function windowLabel(h) {
  if (h < 1) return Math.round(h * 60) + 'm';
  return h + 'h';
}

// Window comes from the user's chip toggle, not the incoming message — the
// extension always sends 24h of events; we filter client-side.
function renderTokenActivity(events) {
  if (events) _lastTokenEvents = events;

  const canvas  = document.getElementById('token-activity-canvas');
  const empty   = document.getElementById('token-activity-empty');
  const totalEl = document.getElementById('token-activity-total');
  const rangeEl = document.getElementById('token-activity-range');
  if (!canvas) return;

  if (rangeEl) rangeEl.textContent = 'last ' + windowLabel(_tokenWindowHours);

  const now  = Date.now();
  const tMin = now - _tokenWindowHours * 60 * 60 * 1000;
  const visible = _lastTokenEvents.filter(e =>
    e.ts >= tMin && (_tokenScope === 'all' || e.sessionId === _focusedForTokens));

  // Always draw the canvas so the baseline stays visible even during idle
  // stretches. The "no messages" message only shows as extra context below.
  canvas.style.display = 'block';
  if (empty) empty.style.display = visible.length === 0 ? '' : 'none';

  const dpr  = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 400;
  const cssH = 75;
  if (canvas.width  !== cssW * dpr) canvas.width  = cssW * dpr;
  if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // padL holds the Y tick labels — its visible empty gap before the labels
  // is only a few pixels, so padR matches that empty gap (not the whole
  // padL column) for symmetric whitespace on both sides of the chart.
  const padL = 26, padR = 4, padT = 6, padB = 12;
  const w = cssW - padL - padR;
  const h = cssH - padT - padB;

  const tSpan = Math.max(1, now - tMin);
  const xAt = (ts) => padL + ((ts - tMin) / tSpan) * w;

  // Bucketize: count how many bars we want for this window, then sum tokens
  // per bucket. Each bar = total tokens spent during that time slice.
  const numBuckets = bucketCountFor(_tokenWindowHours);
  const windowMs   = _tokenWindowHours * 60 * 60 * 1000;
  const bucketMs   = windowMs / numBuckets;

  const buckets = new Array(numBuckets).fill(0);
  let totalTokens = 0;
  for (const e of visible) {
    const idx = Math.min(numBuckets - 1, Math.max(0, Math.floor((e.ts - tMin) / bucketMs)));
    buckets[idx] += e.tokens;
    totalTokens += e.tokens;
  }

  let maxBucket = 0;
  for (const v of buckets) if (v > maxBucket) maxBucket = v;
  const niceMax = niceCeil(maxBucket) || 1;
  const yAt = (tok) => padT + (1 - Math.max(0, tok) / niceMax) * h;

  // VS Code puts vscode-dark / vscode-light / vscode-high-contrast on <body>.
  // Treat everything except vscode-light as "dark" (includes HC-dark).
  const isDark = !document.body.classList.contains('vscode-light')
              && !document.body.classList.contains('vscode-high-contrast-light');
  const gridColor  = isDark ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.18)';
  const labelColor = (getComputedStyle(document.body).getPropertyValue('--vscode-descriptionForeground') || '#6e7681').trim();

  // Horizontal grid + Y-axis labels (tokens)
  ctx.font = '9px ui-monospace, SFMono-Regular, monospace';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = labelColor;
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4;
    const tok  = niceMax * (1 - frac);  // top → max, bottom → 0
    const y    = padT + frac * h;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y + 0.5);
    ctx.lineTo(padL + w, y + 0.5);
    ctx.stroke();
    const label = fmtTokensShort(tok);
    const lw = ctx.measureText(label).width;
    ctx.fillText(label, padL - lw - 3, y);
  }

  // Vertical grid + X-axis labels (time)
  const ticks = xAxisTicks(_tokenWindowHours);
  ctx.textBaseline = 'alphabetic';
  for (const t of ticks) {
    const ts = now - t.hoursAgo * 60 * 60 * 1000;
    const x = xAt(ts);
    ctx.strokeStyle = gridColor;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, padT);
    ctx.lineTo(x + 0.5, padT + h);
    ctx.stroke();

    const tw = ctx.measureText(t.label).width;
    let lx = x - tw / 2;
    if (lx < padL)            lx = padL;
    if (lx + tw > padL + w)   lx = padL + w - tw;
    ctx.fillStyle = labelColor;
    ctx.fillText(t.label, lx, padT + h + 11);
  }

  // Chart-wide vertical gradient: green at baseline, yellow at ~75%, red only
  // at the very top. Each bar is filled with this single gradient, so short
  // bars stay green and only tall ones reach warm colors.
  const barGrad = ctx.createLinearGradient(0, padT + h, 0, padT);
  barGrad.addColorStop(0.00, '#047857'); // green at baseline
  barGrad.addColorStop(0.50, '#16a34a'); // still green at mid
  barGrad.addColorStop(0.75, '#eab308'); // yellow kicks in around 75%
  barGrad.addColorStop(0.92, '#f59e0b'); // orange nearer the top
  barGrad.addColorStop(1.00, '#ef4444'); // red right at the peak

  const slotW = w / numBuckets;
  const barGap = Math.max(1, slotW * 0.15);
  const barW = Math.max(1, slotW - barGap);
  for (let i = 0; i < numBuckets; i++) {
    const v = buckets[i];
    if (v <= 0) continue;
    const barH = (v / niceMax) * h;
    const x = padL + i * slotW + barGap / 2;
    ctx.fillStyle = barGrad;
    ctx.fillRect(x, padT + h - barH, barW, barH);
  }

  // Line connecting the top of each bar, dropping to baseline for empty
  // buckets. Anchored at both edges at baseline so it spans the full chart.
  const baselineY = padT + h;
  const barCenter = (i) => padL + i * slotW + slotW / 2;
  const yAtBucket = (i) => padT + h - (buckets[i] / niceMax) * h;
  const lineColor = (getComputedStyle(document.body).getPropertyValue('--vscode-foreground') || (isDark ? '#e6edf3' : '#111827')).trim();

  // Monotone cubic Hermite (Fritsch-Carlson): smooth, and guaranteed not to
  // dip below the baseline on 0 → peak → 0 transitions.
  const xs: number[] = [padL];
  const ys: number[] = [baselineY];
  for (let i = 0; i < numBuckets; i++) { xs.push(barCenter(i)); ys.push(yAtBucket(i)); }
  xs.push(padL + w); ys.push(baselineY);

  const n = xs.length;
  const dx: number[] = new Array(n - 1);
  const slope: number[] = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = xs[i + 1] - xs[i];
    slope[i] = (ys[i + 1] - ys[i]) / dx[i];
  }
  const m: number[] = new Array(n);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] * slope[i] <= 0) m[i] = 0; // extremum → flat tangent
    else m[i] = (slope[i - 1] + slope[i]) / 2;
  }
  // Fritsch-Carlson clamp: ensure |alpha|,|beta| stay within the monotone region.
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) { m[i] = 0; continue; }
    const a = m[i] / slope[i];
    const b = m[i + 1] / slope[i];
    const s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      m[i] = t * a * slope[i];
      m[i + 1] = t * b * slope[i];
    }
  }

  ctx.beginPath();
  ctx.moveTo(xs[0], ys[0]);
  for (let i = 0; i < n - 1; i++) {
    const cp1x = xs[i] + dx[i] / 3;
    const cp1y = ys[i] + m[i] * dx[i] / 3;
    const cp2x = xs[i + 1] - dx[i] / 3;
    const cp2y = ys[i + 1] - m[i + 1] * dx[i] / 3;
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, xs[i + 1], ys[i + 1]);
  }
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.25;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  // Small dots on top of the active bars so peaks read clearly where the
  // line bends. Empty buckets stay at baseline without a dot.
  ctx.fillStyle = lineColor;
  for (let i = 0; i < numBuckets; i++) {
    if (buckets[i] <= 0) continue;
    ctx.beginPath();
    ctx.arc(barCenter(i), yAtBucket(i), 1.6, 0, Math.PI * 2);
    ctx.fill();
  }


  if (totalEl) {
    totalEl.textContent = fmtTokensShort(totalTokens) + ' tokens \u00b7 ' + visible.length + ' msgs';
  }

  // Pace line: average burn over the window and the busiest slice.
  const statsEl = document.getElementById('token-activity-stats');
  if (statsEl) {
    if (totalTokens > 0) {
      const perMin = totalTokens / (_tokenWindowHours * 60);
      const peakIdx = buckets.indexOf(maxBucket);
      const peakAt = fmtTime(tMin + (peakIdx + 0.5) * bucketMs);
      statsEl.textContent = 'avg ' + fmtTokensShort(perMin) + '/min \u00b7 peak ' + fmtTokensShort(maxBucket) + ' at ' + peakAt;
    } else {
      statsEl.textContent = '';
    }
  }
}

document.querySelectorAll('.token-scope-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    _tokenScope = (btn as HTMLElement).dataset.scope === 'session' ? 'session' : 'all';
    document.querySelectorAll('.token-scope-btn').forEach(b =>
      b.setAttribute('aria-pressed', String(b === btn)));
    renderTokenActivity();
  });
});

window.addEventListener('resize', () => {
  if (_lastTokenEvents.length > 0) renderTokenActivity();
});

function refreshTokenActivity() {
  vscodeApi.postMessage({ type: 'refreshTokenActivity' });
}

// Window stepper: [<] [label] [>] with dropdown. Selection persists via setState.
(function initTokenWindowStepper() {
  const TOKEN_WINDOWS = [0.0833, 0.25, 0.5, 1, 5, 12, 24];
  const TOKEN_LABELS  = ['5m',   '15m', '30m', '1h', '5h', '12h', '24h'];

  const saved = vscodeApi.getState && vscodeApi.getState();
  if (saved && typeof saved.tokenActivityWindow === 'number') {
    _tokenWindowHours = saved.tokenActivityWindow;
  }

  const labelBtn  = document.getElementById('token-window-label-btn') as HTMLButtonElement | null;
  const prevBtn   = document.getElementById('token-window-prev') as HTMLButtonElement | null;
  const nextBtn   = document.getElementById('token-window-next') as HTMLButtonElement | null;
  const dropdown  = document.getElementById('token-window-dropdown') as HTMLElement | null;

  let dropdownOpen = false;

  function currentIndex() {
    const i = TOKEN_WINDOWS.indexOf(_tokenWindowHours);
    return i >= 0 ? i : 4;
  }

  function setWindow(hours: number) {
    _tokenWindowHours = hours;
    const prev = (vscodeApi.getState && vscodeApi.getState()) || {};
    vscodeApi.setState({ ...prev, tokenActivityWindow: hours });
    const idx = TOKEN_WINDOWS.indexOf(hours);
    if (labelBtn) labelBtn.textContent = TOKEN_LABELS[idx] ?? windowLabel(hours);
    if (dropdown) {
      dropdown.querySelectorAll('.token-window-option').forEach((btn: any) => {
        btn.dataset.active = String(parseFloat(btn.dataset.window) === hours);
      });
    }
    renderTokenActivity();
  }

  // Init label + active option
  setWindow(_tokenWindowHours);

  prevBtn?.addEventListener('click', () => {
    const i = currentIndex();
    if (i > 0) setWindow(TOKEN_WINDOWS[i - 1]);
  });

  nextBtn?.addEventListener('click', () => {
    const i = currentIndex();
    if (i < TOKEN_WINDOWS.length - 1) setWindow(TOKEN_WINDOWS[i + 1]);
  });

  labelBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    dropdownOpen = !dropdownOpen;
    if (dropdown) dropdown.style.display = dropdownOpen ? 'flex' : 'none';
  });

  dropdown?.querySelectorAll('.token-window-option').forEach((btn: any) => {
    btn.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      setWindow(parseFloat(btn.dataset.window));
      dropdownOpen = false;
      if (dropdown) dropdown.style.display = 'none';
    });
  });

  document.addEventListener('click', () => {
    if (dropdownOpen && dropdown) {
      dropdownOpen = false;
      dropdown.style.display = 'none';
    }
  });
})();

// ─── Theme change → re-render canvas ───────────────────────────────────────
// VS Code swaps classes on <body> (vscode-dark / vscode-light / vscode-high-contrast)
// when the theme changes. CSS vars update automatically, but the canvas is raster
// and needs an explicit redraw to pick up the new foreground color.
new MutationObserver(() => renderTokenActivity(undefined as any))
  .observe(document.body, { attributes: true, attributeFilter: ['class'] });


// new-session-btn click is handled inline via onclick

// ─── Robot Sprite Animation ────────────────────────────────────────────────
const ROBOT_URI = (window as unknown as { __ROBOT_URI__: string }).__ROBOT_URI__;
const FRAME_W = 48;
const FRAME_H = 48;

// Sprite sheet rows (alphabetical: Crouching 0-10, Standing 11-21)
// Frame counts verified against actual sprite sheet content
const ANIMS = {
  crouchAttack:      { row: 0,  frames: 5 },
  crouchHurt:        { row: 1,  frames: 5 },
  crouchIdle:        { row: 2,  frames: 5 },
  crouchIdleCarry:   { row: 3,  frames: 5 },
  crouchInteract:    { row: 4,  frames: 3 },
  crouchJump:        { row: 5,  frames: 3 },
  crouchLand:        { row: 6,  frames: 5 },
  crouchRun:         { row: 7,  frames: 5 },
  crouchRunCarry:    { row: 8,  frames: 5 },
  crouchWalk:        { row: 9,  frames: 4 },
  crouchWalkCarry:   { row: 10, frames: 4 },
  standAttack:       { row: 11, frames: 5 },
  standHurt:         { row: 12, frames: 5 },
  standIdle:         { row: 13, frames: 5 },
  standIdleCarry:    { row: 14, frames: 5 },
  standInteract:     { row: 15, frames: 3 },
  standJump:         { row: 16, frames: 3 },
  standLand:         { row: 17, frames: 5 },
  standRun:          { row: 18, frames: 5 },
  standRunCarry:     { row: 19, frames: 5 },
  standWalk:         { row: 20, frames: 4 },
  standWalkCarry:    { row: 21, frames: 4 },
};

// Map session state + lastAction to animation
function pickAnim(activity, lastAction) {
  const act = (lastAction || '').toLowerCase();

  // Non-tooling states
  if (activity === 'sleeping')  return 'crouchIdle';
  if (activity === 'thinking')  return 'standIdleCarry';
  if (activity === 'user_sent') return 'standIdleCarry';
  if (activity === 'idle')      return 'standIdle';
  if (activity === 'responding') return 'crouchInteract';

  // Tooling — each tool gets its own animation
  if (activity === 'tooling') {
    // Destructive → electrocution/hurt!
    if (/\b(rm |delet|remov|clean|drop|destroy|unlink)/.test(act)) return 'standHurt';
    // Edit → standing attack (striking changes)
    if (act.startsWith('editing'))   return 'standAttack';
    // Write → crouching attack (creating new)
    if (act.startsWith('writing'))   return 'crouchAttack';
    // Read → standing interact (inspecting)
    if (act.startsWith('reading'))   return 'standInteract';
    // Bash → standing run (running commands)
    if (act.startsWith('running'))   return 'standRun';
    // Grep → standing walk (searching)
    if (act.startsWith('searching')) return 'standWalk';
    // Glob → crouching walk (finding files low)
    if (act.startsWith('finding'))   return 'crouchWalk';
    // Agent → standing run carrying (delegating)
    if (act.startsWith('delegat') || act.includes('agent')) return 'standRunCarry';
    // TodoWrite → crouching idle carry (organizing)
    if (act.includes('todo'))        return 'crouchIdleCarry';
    // WebSearch → standing jump (leaping to web)
    if (act.includes('web search'))  return 'standJump';
    // WebFetch → crouching jump (fetching from web)
    if (act.includes('fetch'))       return 'crouchJump';
    // Commit/push → crouching run (rushing to commit)
    if (act.includes('commit') || act.includes('push')) return 'crouchRun';
    // Notebook → crouching walk carry
    if (act.includes('notebook'))    return 'crouchWalkCarry';
    // Install/build → crouching run carry (heavy lifting)
    if (act.includes('install') || act.includes('build') || act.includes('npm')) return 'crouchRunCarry';
    // Error/fail → crouching hurt
    if (act.includes('error') || act.includes('fail')) return 'crouchHurt';
    // Landing/done → standing land
    if (act.includes('complet') || act.includes('success')) return 'standLand';
    // Save/download → crouching land
    if (act.includes('save') || act.includes('download') || act.includes('export')) return 'crouchLand';
    // Default tooling → standing walk carry
    return 'standWalkCarry';
  }

  return 'standIdle';
}

// Per-session animation state: sessionId -> { anim, frame }
const _animStates = {};
let _robotImg = null;
let _robotReady = false;
let _lastSpriteTime = 0;
const SPRITE_INTERVAL = 143; // ~7 FPS sprite cycling

// Draw a specific session's robot frame on its canvas
function drawRobotForSession(canvas, sessionId) {
  if (!canvas || !_robotReady || !_robotImg) return;
  const state = _animStates[sessionId] || { anim: 'standIdle', frame: 0 };
  const ctx = canvas.getContext('2d');
  const anim = ANIMS[state.anim] || ANIMS.standIdle;
  const frame = state.frame % anim.frames;
  const sx = frame * FRAME_W;
  const sy = anim.row * FRAME_H;

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, FRAME_W, FRAME_H);
  ctx.drawImage(_robotImg, sx, sy, FRAME_W, FRAME_H, 0, 0, FRAME_W, FRAME_H);
}

// 30 FPS render loop; sprite frames advance at ~7 FPS
function renderLoop(ts) {
  if (_robotReady) {
    const advance = ts - _lastSpriteTime >= SPRITE_INTERVAL;
    if (advance) _lastSpriteTime = ts;

    const canvases = document.querySelectorAll('canvas.robot-canvas[data-session-id]');
    canvases.forEach(canvas => {
      const sid = canvas.dataset.sessionId;
      if (advance && _animStates[sid]) {
        _animStates[sid].frame++;
      }
      drawRobotForSession(canvas, sid);
    });

    // Robot status bar canvas
    const barCanvas = document.getElementById('robot-bar-canvas');
    if (barCanvas && _animStates['__bar']) {
      if (advance) _animStates['__bar'].frame++;
      drawRobotForSession(barCanvas, '__bar');
    }
  }
  requestAnimationFrame(renderLoop);
}

// Load sprite sheet — only start animation AFTER image is ready
(function loadRobotSprite() {
  _robotImg = new Image();
  _robotImg.onload = () => {
    _robotReady = true;
    requestAnimationFrame(renderLoop);
  };
  _robotImg.src = ROBOT_URI;
})();

// Update all per-card animations from session data
function updateAllAnimations(sessions) {
  for (const s of sessions) {
    const newAnim = pickAnim(s.activity, s.lastAction);
    const existing = _animStates[s.sessionId];
    if (!existing || existing.anim !== newAnim) {
      _animStates[s.sessionId] = { anim: newAnim, frame: 0 };
    }
  }
}

// ─── Skills & Plugins ───────────────────────────────────────────────────────
// Plugin skills are left out of the Skills section; the Plugins row tooltip lists them.
let _allSkills = [];
let _allPlugins = [];

/* Search & filter: disabled for now (re-enable together with the block in body.html).
// Fixed display order matches SKILL_CATEGORIES in src/session/categorize.ts.
const SKILL_CATEGORY_ORDER = [
  'Planning', 'Design', 'Review', 'Testing',
  'SEO & Content', 'Automation', 'Integrations', 'Dev Tools', 'Other',
];

let _skillFilter = 'all';
let _skillCategory = 'all';
let _categoryChipsReady = false;

function ensureCategoryChips() {
  if (_categoryChipsReady) return;
  const row = document.getElementById('skills-category-filter');
  if (!row) return;
  const presentCategories = new Set(_allSkills.map(s => s.category).filter(Boolean));
  const shown = SKILL_CATEGORY_ORDER.filter(c => presentCategories.has(c));
  if (shown.length === 0) return;
  const allBtn = '<button class="skills-category-btn" data-category="all" data-active="true">All</button>';
  row.innerHTML = allBtn + shown.map(c =>
    '<button class="skills-category-btn" data-category="' + c + '" data-active="false">' + c + '</button>'
  ).join('');
  row.querySelectorAll('.skills-category-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      row.querySelectorAll('.skills-category-btn').forEach(b => b.dataset.active = 'false');
      btn.dataset.active = 'true';
      _skillCategory = btn.dataset.category;
      renderSkills();
    });
  });
  _categoryChipsReady = true;
}

function matchesSkillFilters(s) {
  const q = ((document.getElementById('skills-search') || {}).value || '').toLowerCase();
  if (_skillFilter !== 'all' && s.source !== _skillFilter) return false;
  if (_skillCategory !== 'all' && s.category !== _skillCategory) return false;
  if (q && !s.name.toLowerCase().includes(q) && !(s.description || '').toLowerCase().includes(q)) return false;
  return true;
}

document.getElementById('skills-search').addEventListener('input', renderSkills);

document.querySelectorAll('.skills-filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.skills-filter-btn').forEach(b => b.dataset.active = 'false');
    btn.dataset.active = 'true';
    _skillFilter = btn.dataset.filter;
    renderSkills();
  });
});
*/

const ANTHROPIC_SKILL_PREFIX = 'anthropic-skills:';

function renderSkills() {
  const visible = _allSkills.filter(s => s.source !== 'plugin');
  const isAnthropic = s => s.name.startsWith(ANTHROPIC_SKILL_PREFIX);
  renderSkillList('skills-list', visible.filter(s => !isAnthropic(s)), 'No skills installed');
  renderSkillList('anthropic-skills-list', visible.filter(isAnthropic), 'No Anthropic skills synced');
  renderPluginList();
}

function pluginParts(p) {
  const parts = [];
  if (p.skills.length) parts.push(p.skills.length + (p.skills.length === 1 ? ' skill' : ' skills'));
  if (p.commands) parts.push(p.commands + (p.commands === 1 ? ' command' : ' commands'));
  if (p.agents) parts.push(p.agents + (p.agents === 1 ? ' agent' : ' agents'));
  if (p.hooks) parts.push('hooks');
  if (p.mcpServers.length) parts.push('MCP: ' + p.mcpServers.join(', '));
  return parts.join(' - ');
}

const SCOPE_TITLES = {
  user: 'Installed for your user (~/.claude/)',
  repo: 'Installed in this repo (.claude/)',
  synced: 'Synced by the Claude app (~/.claude/skills/synced/)',
};

function scopeBadge(scope) {
  const s = SCOPE_TITLES[scope] ? scope : 'user';
  return '<span class="skill-badge skill-badge-' + s + '" title="' + SCOPE_TITLES[s] + '">' + s + '</span>';
}

function toggleButton(key, enabled) {
  return '<button class="plugin-toggle" data-plugin-key="' + escAttr(key) + '" data-enabled="' + (enabled ? 'true' : 'false') + '"'
    + ' title="' + escAttr(key) + ' - ' + (enabled ? 'on' : 'off') + ' (enabledPlugins, ~/.claude/settings.json)">'
    + (enabled ? 'ON' : 'OFF') + '</button>';
}

function skillToggleButton(name, on) {
  return '<button class="plugin-toggle" data-skill-name="' + escAttr(name) + '" data-enabled="' + (on ? 'true' : 'false') + '"'
    + ' title="/' + escAttr(name) + ' - ' + (on ? 'on' : 'off') + ' (skillOverrides, ~/.claude/settings.json)">'
    + (on ? 'ON' : 'OFF') + '</button>';
}

function renderPluginList() {
  const list = document.getElementById('plugins-list');
  if (!list) return;
  if (_allPlugins.length === 0) {
    list.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">No plugins installed</div>';
    return;
  }
  list.innerHTML = _allPlugins.map(p => {
    const skillNames = _allSkills.filter(s => s.source === 'plugin' && s.pluginKey === p.key).map(s => '/' + s.name).join('\n');
    const tip = [p.description, pluginParts(p), skillNames].filter(Boolean).join('\n\n');
    return '<div class="skill-item plugin-item" data-enabled="' + (p.enabled ? 'true' : 'false') + '" data-path="' + escAttr(p.readmePath || '') + '" data-desc="' + escAttr(tip) + '">'
      + '<div class="skill-head"><span class="skill-name">' + esc(p.name) + '</span>'
      + scopeBadge(p.scope)
      + (p.version ? '<span class="plugin-version">' + esc(p.version) + '</span>' : '')
      + toggleButton(p.key, p.enabled) + '</div>'
      + (p.description ? '<div class="skill-desc">' + esc(p.description) + '</div>' : '')
      + '</div>';
  }).join('');
  bindToggles(list);
}

function bindToggles(list) {
  list.querySelectorAll('.plugin-toggle').forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      if (btn.dataset.skillName) {
        vscodeApi.postMessage({ type: 'toggleSkill', name: btn.dataset.skillName, enabled: btn.dataset.enabled !== 'true' });
        return;
      }
      vscodeApi.postMessage({
        type: 'togglePlugin',
        pluginKey: btn.dataset.pluginKey,
        enabled: btn.dataset.enabled !== 'true',
      });
    });
  });
}

function renderSkillList(listId, skills, emptyText) {
  const list = document.getElementById(listId);
  if (!list) return;

  if (skills.length === 0) {
    list.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">' + emptyText + '</div>';
    return;
  }

  list.innerHTML = skills.map(s => {
    const desc = s.description
      ? '<div class="skill-desc">' + esc(s.description) + '</div>'
      : '';
    const off = s.enabled === false;
    const offWhy = s.overrideOff ? 'OFF in skillOverrides' : 'Plugin is OFF';
    return '<div class="skill-item" data-source="' + s.source + '" data-off="' + (off ? 'true' : 'false') + '" data-name="' + escAttr(s.name) + '" data-path="' + escAttr(s.path || '') + '" data-desc="' + escAttr(s.description || '') + '"'
      + (off ? ' title="' + offWhy + '"' : '') + '><div class="skill-head"><span class="skill-name">/' + esc(s.name) + '</span>' + scopeBadge(s.scope) + skillToggleButton(s.name, !s.overrideOff) + '</div>' + desc + '</div>';
  }).join('');
  bindToggles(list);
}

function escAttr(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

// Single click waits out the double-click window so a double-click opens the file without also inserting the skill.
const SKILL_DBLCLICK_MS = 250;
const SKILL_TOOLTIP_DELAY_MS = 500;
let _skillClickTimer = null;
let _skillTipTimer = null;
const skillTip = document.createElement('div');
skillTip.className = 'skill-tooltip';
skillTip.hidden = true;
document.body.appendChild(skillTip);

function hideSkillTip() {
  clearTimeout(_skillTipTimer);
  skillTip.hidden = true;
}

['skills-list', 'anthropic-skills-list', 'plugins-list'].forEach(id => {
  const list = document.getElementById(id);
  if (!list) return;

  list.addEventListener('click', ev => {
    const item = ev.target.closest('.skill-item');
    if (!item || item.classList.contains('plugin-item') || ev.target.closest('.plugin-toggle')) return;
    clearTimeout(_skillClickTimer);
    _skillClickTimer = setTimeout(() => {
      vscodeApi.postMessage({ type: 'inputSkill', name: '/' + item.dataset.name });
    }, SKILL_DBLCLICK_MS);
  });

  list.addEventListener('dblclick', ev => {
    const item = ev.target.closest('.skill-item');
    if (!item || ev.target.closest('.plugin-toggle')) return;
    clearTimeout(_skillClickTimer);
    hideSkillTip();
    if (item.dataset.path) vscodeApi.postMessage({ type: 'openSkillFile', path: item.dataset.path });
  });

  list.addEventListener('mouseover', ev => {
    const item = ev.target.closest('.skill-item');
    if (!item || item.contains(ev.relatedTarget)) return;
    hideSkillTip();
    if (!item.dataset.desc) return;
    _skillTipTimer = setTimeout(() => {
      skillTip.textContent = item.dataset.desc;
      skillTip.hidden = false;
      const r = item.getBoundingClientRect();
      const tipH = skillTip.offsetHeight;
      const below = r.bottom + 4;
      skillTip.style.left = Math.max(4, r.left) + 'px';
      skillTip.style.top = (below + tipH > window.innerHeight ? Math.max(4, r.top - tipH - 4) : below) + 'px';
    }, SKILL_TOOLTIP_DELAY_MS);
  });

  list.addEventListener('mouseout', ev => {
    const item = ev.target.closest('.skill-item');
    if (item && !item.contains(ev.relatedTarget)) hideSkillTip();
  });
});
window.addEventListener('scroll', hideSkillTip, true);

// ─── CLI Tools ──────────────────────────────────────────────────────────────
function renderClis(clis) {
  const list = document.getElementById('cli-list');
  if (!list) return;
  if (!clis || clis.length === 0) {
    list.innerHTML = '<div class="cap-item" style="color:var(--text-muted);">No CLIs detected</div>';
    return;
  }

  const groups = {};
  const order = [];
  for (const c of clis) {
    if (!groups[c.group]) { groups[c.group] = []; order.push(c.group); }
    groups[c.group].push(c);
  }

  const html = order.map(group => {
    const items = groups[group].map(c => {
      const status = c.installed ? 'connected' : 'no';
      const color = c.installed ? '' : 'color:var(--text-muted);';
      if (c.installed) {
        return '<div class="cap-item" style="cursor:pointer;" onclick="vscodeApi.postMessage({type:\'inputSkill\',name:\'' + c.name + '\'})"><span class="cap-dot" data-status="' + status + '"></span><span>' + c.name + '</span></div>';
      }
      return '<div class="cap-item" style="' + color + '"><span class="cap-dot" data-status="' + status + '"></span><span>' + c.name + '</span></div>';
    }).join('');
    return '<div class="cli-group-label">' + group + '</div>' + items;
  }).join('');

  list.innerHTML = html;
}

// ─── Section collapse & drag-to-reorder ─────────────────────────────────────
function toggleSection(header) {
  const open = header.dataset.open !== 'false';
  header.dataset.open = open ? 'false' : 'true';
  saveLayoutState();
}

function togglePin(pinEl) {
  const section = pinEl.closest('.section');
  const root = document.getElementById('root');
  const pinned = pinEl.dataset.pinned !== 'true';
  pinEl.dataset.pinned = String(pinned);
  section.dataset.pinned = String(pinned);

  // Move section: after sticky-top + all pinned sections
  const allSections = [...root.querySelectorAll('.section[draggable]')];
  const lastPinned = allSections.filter(s => s.dataset.pinned === 'true' && s !== section).pop();
  const stickyTop = document.getElementById('sticky-top');
  const insertAfter = lastPinned || stickyTop;
  if (insertAfter && insertAfter.nextSibling) {
    root.insertBefore(section, insertAfter.nextSibling);
  }

  recalcPinOffsets();
  saveLayoutState();
}

function recalcPinOffsets() {
  const stickyTop = document.getElementById('sticky-top');
  let offset = stickyTop ? stickyTop.offsetHeight : 0;
  const sections = document.querySelectorAll('#root > .section[draggable]');
  sections.forEach(s => {
    if (s.dataset.pinned === 'true') {
      s.style.top = offset + 'px';
      offset += s.offsetHeight;
    } else {
      s.style.top = '';
    }
  });
}

function saveLayoutState() {
  const sections = document.querySelectorAll('#root > .section[draggable]');
  const order = [];
  const collapsed = {};
  const pinned = {};
  sections.forEach(s => {
    order.push(s.id);
    const h = s.querySelector('.section-header');
    if (h && h.dataset.open === 'false') collapsed[s.id] = true;
    if (s.dataset.pinned === 'true') pinned[s.id] = true;
  });
  vscodeApi.setState({ sectionOrder: order, sectionCollapsed: collapsed, sectionPinned: pinned });
}

// On first load (no saved state), collapse every section except Sessions and Token Activity.
const DEFAULT_OPEN = new Set(['sessions-section', 'token-activity-section']);

function applyDefaultCollapse() {
  document.querySelectorAll('#root > .section[draggable]').forEach(s => {
    if (!DEFAULT_OPEN.has(s.id)) {
      const h = s.querySelector('.section-header');
      if (h) h.dataset.open = 'false';
    }
  });
}

function restoreLayoutState() {
  const state = vscodeApi.getState();
  if (!state) { applyDefaultCollapse(); return; }
  const root = document.getElementById('root');
  if (state.sectionOrder) {
    const sections = {};
    root.querySelectorAll('.section[draggable]').forEach(s => { sections[s.id] = s; });
    for (const id of state.sectionOrder) {
      if (sections[id]) root.appendChild(sections[id]);
    }
    // Sections added after the order was saved go right after Skills (Anthropic Skills, then Plugins).
    const skills = sections['skills-section'];
    for (const id of ['plugins-section', 'anthropic-skills-section']) {
      if (skills && sections[id] && !state.sectionOrder.includes(id)) skills.after(sections[id]);
    }
  }
  if (state.sectionCollapsed) {
    for (const [id, val] of Object.entries(state.sectionCollapsed)) {
      if (!val) continue;
      const el = document.getElementById(id);
      if (el) {
        const h = el.querySelector('.section-header');
        if (h) h.dataset.open = 'false';
      }
    }
  }
  if (state.sectionPinned) {
    for (const [id, val] of Object.entries(state.sectionPinned)) {
      if (!val) continue;
      const el = document.getElementById(id);
      if (el) {
        el.dataset.pinned = 'true';
        const pin = el.querySelector('.section-pin');
        if (pin) pin.dataset.pinned = 'true';
      }
    }
    recalcPinOffsets();
  }
}

// Drag to reorder
let _draggedSection = null;
document.querySelectorAll('.section[draggable]').forEach(section => {
  section.addEventListener('dragstart', e => {
    _draggedSection = section;
    section.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  section.addEventListener('dragend', () => {
    section.classList.remove('dragging');
    document.querySelectorAll('.section.drag-over').forEach(s => s.classList.remove('drag-over'));
    _draggedSection = null;
    saveLayoutState();
  });
  section.addEventListener('dragover', e => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (section !== _draggedSection) {
      document.querySelectorAll('.section.drag-over').forEach(s => s.classList.remove('drag-over'));
      section.classList.add('drag-over');
    }
  });
  section.addEventListener('dragleave', () => {
    section.classList.remove('drag-over');
  });
  section.addEventListener('drop', e => {
    e.preventDefault();
    section.classList.remove('drag-over');
    if (_draggedSection && _draggedSection !== section) {
      const root = document.getElementById('root');
      const allSections = [...root.querySelectorAll('.section[draggable]')];
      const dragIdx = allSections.indexOf(_draggedSection);
      const dropIdx = allSections.indexOf(section);
      if (dragIdx < dropIdx) {
        section.after(_draggedSection);
      } else {
        section.before(_draggedSection);
      }
    }
  });
});

restoreLayoutState();

// ─── Boot ───────────────────────────────────────────────────────────────────
vscodeApi.postMessage({ type: 'ready' });

// Expose the things that inline HTML onclick handlers reference.
(window as any).vscodeApi             = vscodeApi;
(window as any).toggleSection         = toggleSection;
(window as any).togglePin             = togglePin;
(window as any).refreshUsage          = refreshUsage;
(window as any).refreshTokenActivity  = refreshTokenActivity;
