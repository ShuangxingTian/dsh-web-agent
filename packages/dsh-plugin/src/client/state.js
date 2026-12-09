/**
 * Pure panel state: dismissed-session memory (localStorage-backed, with a
 * storage-free parse/serialize core), platform/session label computation.
 * Concatenated into dist/client.js by scripts/build-client.mjs; also
 * directly unit-testable (see test/client-state.test.mjs).
 */

const DISMISS_KEY = 'dsh_web_agent_dismissed_sessions';

const PLATFORMS = [
  { id: 'gemini', name: 'Gemini' },
  { id: 'chatgpt', name: 'ChatGPT' },
  { id: 'deepseek', name: 'DeepSeek' },
];

function platformName(id) {
  if (!id) return '';
  const found = PLATFORMS.find((p) => p.id === id);
  if (found) return found.name;
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function seqOf(session) {
  return typeof session.seq === 'number' ? session.seq : 0;
}

/** Parse persisted dismissed-session map; {} for absent/corrupt/non-object. */
function parseDismissed(raw) {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function serializeDismissed(map) {
  return JSON.stringify(map);
}

function loadDismissed() {
  try {
    return parseDismissed(localStorage.getItem(DISMISS_KEY));
  } catch {
    return {};
  }
}

function saveDismissed(map) {
  try {
    localStorage.setItem(DISMISS_KEY, serializeDismissed(map));
  } catch {
    // storage unavailable
  }
}

/**
 * Undismiss sessions that became active again (status 'running' or seq grew
 * past the dismissed seq). Returns the next map plus whether it changed.
 */
function reconcileDismissed(prev, sessions) {
  const next = Object.assign({}, prev);
  let changed = false;
  const list = sessions || [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (next[s.sessionId] === undefined) continue;
    if (s.status === 'running' || seqOf(s) > next[s.sessionId]) {
      delete next[s.sessionId];
      changed = true;
    }
  }
  return { next: next, changed: changed };
}

/** New dismissed map with one session recorded at its current seq. */
function dismissSessionValue(prev, session) {
  const next = Object.assign({}, prev);
  next[session.sessionId] = seqOf(session);
  return next;
}

/** Sessions still visible (not currently dismissed). */
function visibleSessions(allSessions, dismissedMap) {
  const dismissed = dismissedMap || {};
  return (allSessions || []).filter((s) => dismissed[s.sessionId] === undefined);
}

function workspaceName(cwd) {
  if (!cwd) return '';
  const parts = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function sessionLabelFor(sessionById, sessionId) {
  const s = sessionById.get(sessionId);
  const title = (s && s.title) || sessionId || '(未绑定)';
  const ws = s ? workspaceName(s.cwd) : '';
  return ws ? title + '（' + ws + '）' : title;
}

const DshClientState = {
  DISMISS_KEY: DISMISS_KEY,
  PLATFORMS: PLATFORMS,
  platformName: platformName,
  parseDismissed: parseDismissed,
  serializeDismissed: serializeDismissed,
  loadDismissed: loadDismissed,
  saveDismissed: saveDismissed,
  reconcileDismissed: reconcileDismissed,
  dismissSessionValue: dismissSessionValue,
  visibleSessions: visibleSessions,
  workspaceName: workspaceName,
  sessionLabelFor: sessionLabelFor,
};
