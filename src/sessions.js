import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, getConfig } from './config.js';
import { info, warn } from './logger.js';

const FILE = path.join(ROOT_DIR, 'data', 'sessions.json');
let store = { version: 1, sessions: {} };
let timer = null;

function load() {
  try {
    if (fs.existsSync(FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      if (parsed && typeof parsed.sessions === 'object' && parsed.sessions) store = parsed;
    }
  } catch (e) {
    warn('[sessions] 会话文件损坏，已重置', e.message);
    store = { version: 1, sessions: {} };
  }
}

function flush() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    warn('[sessions] 持久化失败', e.message);
  }
}

function schedule() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; flush(); }, 400);
  timer.unref?.();
}

export function initSessions() {
  load();
  prune();
  info(`[sessions] 已载入 ${Object.keys(store.sessions).length} 个会话`);
}

export function sessionKey(type, id) {
  return `${type}:${id}`;
}

export function getSession(key, backend) {
  const row = store.sessions[key];
  if (!row) return null;
  return row[backend] || null;
}

export function saveSession(key, backend, state, meta = {}) {
  const now = Date.now();
  const row = store.sessions[key] || { createdAt: now, turns: 0, label: '' };
  row[backend] = { ...(row[backend] || {}), ...state, updatedAt: now };
  row.turns = (row.turns || 0) + 1;
  row.lastActive = now;
  if (meta.label) row.label = meta.label;
  store.sessions[key] = row;
  schedule();
  return row[backend];
}

export function clearSession(key) {
  const existed = !!store.sessions[key];
  delete store.sessions[key];
  if (existed) schedule();
  return existed;
}

export function resetSessions() {
  const n = Object.keys(store.sessions).length;
  store = { version: 1, sessions: {} };
  flush();
  return n;
}

export function listSessions() {
  return Object.entries(store.sessions).map(([key, row]) => ({
    key,
    label: row.label || '',
    turns: row.turns || 0,
    createdAt: row.createdAt || 0,
    lastActive: row.lastActive || 0,
    backends: Object.fromEntries(Object.entries(row).filter(([k]) => k === 'cloud' || k === 'agy').map(([k, v]) => [k, { id: v.id || v.interactionId || v.conversation || '', updatedAt: v.updatedAt || 0 }])),
  })).sort((a, b) => b.lastActive - a.lastActive);
}

/** sessionTtlDays = 0 表示永不清理（用户要求「保留时间尽可能久」）。 */
export function prune() {
  const days = Number(getConfig().chat?.sessionTtlDays) || 0;
  if (days <= 0) return 0;
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  for (const [key, row] of Object.entries(store.sessions)) {
    if ((row.lastActive || row.createdAt || 0) < cutoff) { delete store.sessions[key]; n++; }
  }
  if (n) { schedule(); info(`[sessions] 清理过期会话 ${n} 个`); }
  return n;
}

export function shutdownSessions() {
  if (timer) { clearTimeout(timer); timer = null; }
  flush();
}
