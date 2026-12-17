import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const CONFIG_NAME_RE = /^(?:onebot(?:11)?|config)[_-]?.*\.json$/i;
const SELF_ID_RE = /(?:onebot(?:11)?|config)[_-](\d{5,12})\.json$/i;
const BOT_DIR_RE = /^(?:snowluma|napcat)/i;

function normalizeHost(raw, fallback = '127.0.0.1') {
  const s = String(raw ?? '').trim();
  if (!s || s === '0.0.0.0' || s === '::' || s === '[::]') return fallback;
  return s;
}

function normalizePath(raw, fallback = '/') {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  return s.startsWith('/') ? s : `/${s}`;
}

function isEnabledItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.enable === false || item.enabled === false) return false;
  return true;
}

function parseUrlParts(rawUrl, defaultPort) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const host = normalizeHost(u.hostname, '127.0.0.1');
    const port = Number(u.port) || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : u.protocol === 'http:' || u.protocol === 'ws:' ? 80 : defaultPort);
    const p = normalizePath(u.pathname || '/', '/');
    return { ok: true, host, port: port || defaultPort, path: p };
  } catch {
    return { ok: false, host: '127.0.0.1', port: defaultPort, path: '/' };
  }
}

/**
 * 解析单个 SnowLuma / NapCat OneBot v11 配置 JSON 对象。
 * 未匹配到 OneBot 网络结构时返回 null。
 */
export function parseOneBotConfigObject(raw, filePath = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const netObj = raw.networks && typeof raw.networks === 'object'
    ? raw.networks
    : (raw.network && typeof raw.network === 'object' ? raw.network : null);
  if (!netObj) return null;

  const rawHttpServers = Array.isArray(netObj.httpServers) ? netObj.httpServers : [];
  const rawWsClients = Array.isArray(netObj.wsClients)
    ? netObj.wsClients
    : (Array.isArray(netObj.websocketClients) ? netObj.websocketClients : []);
  const rawHttpClients = Array.isArray(netObj.httpClients) ? netObj.httpClients : [];
  const rawWsServers = Array.isArray(netObj.wsServers)
    ? netObj.wsServers
    : (Array.isArray(netObj.websocketServers) ? netObj.websocketServers : []);

  if (!rawHttpServers.length && !rawWsClients.length && !rawHttpClients.length && !rawWsServers.length) {
    return null;
  }

  let framework = 'OneBot v11';
  if (raw.networks || /snowluma/i.test(filePath)) framework = 'SnowLuma';
  else if (raw.network || /napcat|onebot11/i.test(filePath)) framework = 'NapCat';

  const baseName = filePath ? path.basename(filePath) : '';
  const idMatch = baseName.match(SELF_ID_RE);
  const selfId = idMatch ? idMatch[1] : '';

  const httpServers = rawHttpServers.filter(isEnabledItem).map((item) => {
    const host = normalizeHost(item.host, '127.0.0.1');
    const port = Number(item.port) || 3000;
    const p = normalizePath(item.path, '/');
    const pathSuffix = p === '/' ? '' : p.replace(/\/+$/, '');
    return {
      name: String(item.name || `http-${port}`),
      host,
      port,
      path: p,
      baseUrl: `http://${host}:${port}${pathSuffix}`,
      accessToken: String(item.accessToken ?? item.token ?? ''),
      messageFormat: String(item.messageFormat || ''),
    };
  });

  const wsClients = rawWsClients.filter(isEnabledItem).map((item) => {
    const url = String(item.url || '').trim();
    const parts = parseUrlParts(url, 3002);
    return {
      name: String(item.name || 'ws-client'),
      url,
      host: parts.host,
      port: parts.port,
      path: parts.path,
      accessToken: String(item.accessToken ?? item.token ?? ''),
      messageFormat: String(item.messageFormat || ''),
    };
  }).filter((w) => !!w.url);

  const httpClients = rawHttpClients.filter(isEnabledItem).map((item) => {
    const url = String(item.url || '').trim();
    const parts = parseUrlParts(url, 3003);
    return {
      name: String(item.name || 'http-client'),
      url,
      host: parts.host,
      port: parts.port,
      path: parts.path,
      accessToken: String(item.accessToken ?? item.token ?? item.secret ?? ''),
      messageFormat: String(item.messageFormat || ''),
    };
  }).filter((h) => !!h.url);

  const wsServers = rawWsServers.filter(isEnabledItem).map((item) => {
    const host = normalizeHost(item.host, '127.0.0.1');
    const port = Number(item.port) || 3001;
    const p = normalizePath(item.path, '/');
    return {
      name: String(item.name || `ws-${port}`),
      host,
      port,
      path: p,
      hasToken: Boolean(item.accessToken || item.token),
    };
  });

  if (!httpServers.length && !wsClients.length && !httpClients.length && !wsServers.length) {
    return null;
  }

  return { framework, selfId, httpServers, wsClients, httpClients, wsServers };
}

export function parseOneBotConfigFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const parsed = parseOneBotConfigObject(raw, filePath);
    if (!parsed) return null;
    return {
      ...parsed,
      filePath,
      fileName: path.basename(filePath),
      mtimeMs: stat.mtimeMs || 0,
    };
  } catch {
    return null;
  }
}

export function isLocalPortOpen(host, port, timeoutMs = 250) {
  const targetPort = Number(port) || 0;
  if (!targetPort) return Promise.resolve(false);
  const targetHost = normalizeHost(host, '127.0.0.1');
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: targetHost, port: targetPort });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* noop */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
}

export function detectRunningProcessRoots() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Select-Object -ExpandProperty CommandLine'],
      { windowsHide: true, timeout: 2500 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const roots = [];
        const seen = new Set();
        for (const line of String(stdout).split(/\r?\n/)) {
          const matches = line.match(/[A-Za-z]:\\[^"'\r\n]*?(?:SnowLuma|NapCat)[^"'\r\n]*/gi) || [];
          for (const rawMatch of matches) {
            let dir = rawMatch.trim();
            if (/\.(?:mjs|cjs|js|exe)$/i.test(dir)) dir = path.dirname(dir);
            try {
              const abs = path.resolve(dir);
              const key = abs.toLowerCase();
              if (!seen.has(key) && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
                seen.add(key);
                roots.push(abs);
              }
            } catch { /* noop */ }
          }
        }
        resolve(roots);
      },
    );
  });
}

export function collectCandidateFiles(customPath = '', extraRoots = []) {
  const files = [];
  const seen = new Set();
  const isWin = process.platform === 'win32';

  const pushFile = (filePath, fromRunningRoot = false) => {
    try {
      const abs = path.resolve(filePath);
      const key = isWin ? abs.toLowerCase() : abs;
      if (seen.has(key)) return;
      const st = fs.statSync(abs);
      if (!st.isFile()) return;
      seen.add(key);
      files.push({ filePath: abs, fromRunningRoot, mtimeMs: st.mtimeMs || 0 });
    } catch { /* noop */ }
  };

  const scanDirConfigs = (dir, fromRunningRoot = false) => {
    try {
      const abs = path.resolve(dir);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return;
      const subDirs = [
        path.join(abs, 'config'),
        path.join(abs, 'napcat', 'config'),
        abs,
      ];
      for (const d of subDirs) {
        try {
          if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
          for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            if (entry.isFile() && CONFIG_NAME_RE.test(entry.name)) {
              pushFile(path.join(d, entry.name), fromRunningRoot);
            }
          }
        } catch { /* noop */ }
      }
    } catch { /* noop */ }
  };

  const trimmed = String(customPath || '').trim().replace(/^["']|["']$/g, '');
  if (trimmed) {
    pushFile(trimmed, true);
    scanDirConfigs(trimmed, true);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files;
  }

  for (const r of (extraRoots || [])) {
    scanDirConfigs(r, true);
  }

  const home = os.homedir();
  const commonRoots = [
    path.join(home, 'SnowLuma'),
    path.join(home, 'Desktop', 'SnowLuma'),
    path.join(home, 'NapCat'),
    path.join(home, 'Desktop', 'NapCat'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'SnowLuma') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SnowLuma') : '',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'SnowLuma') : '',
  ].filter(Boolean);

  if (isWin) {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      commonRoots.push(
        `${drive}\\SnowLuma`,
        `${drive}\\Programs\\SnowLuma`,
        `${drive}\\Program Files\\SnowLuma`,
        `${drive}\\Program Files (x86)\\SnowLuma`,
        `${drive}\\NapCat`,
        `${drive}\\Programs\\NapCat`,
        `${drive}\\Program Files\\NapCat`,
      );
      for (const parent of [`${drive}\\`, `${drive}\\Program Files`, `${drive}\\Programs`]) {
        try {
          if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) continue;
          for (const sub of fs.readdirSync(parent, { withFileTypes: true })) {
            if (sub.isDirectory() && BOT_DIR_RE.test(sub.name)) {
              commonRoots.push(path.join(parent, sub.name));
            }
          }
        } catch { /* noop */ }
      }
    }
  }

  for (const r of commonRoots) {
    scanDirConfigs(r, false);
  }

  files.sort((a, b) => {
    if (a.fromRunningRoot !== b.fromRunningRoot) return a.fromRunningRoot ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });
  return files;
}

export async function discoverLocalOneBotConfigs(customPath = '') {
  const trimmed = String(customPath || '').trim();
  const extraRoots = trimmed ? [] : await detectRunningProcessRoots();
  const candidates = collectCandidateFiles(trimmed, extraRoots);

  const items = [];
  for (const c of candidates) {
    const parsed = parseOneBotConfigFile(c.filePath);
    if (!parsed) continue;
    const enrichedHttp = await Promise.all(parsed.httpServers.map(async (h) => ({
      ...h,
      listening: await isLocalPortOpen(h.host, h.port),
    })));
    const hasListeningHttp = enrichedHttp.some((h) => h.listening);
    items.push({
      ...parsed,
      httpServers: enrichedHttp,
      fromRunningRoot: !!c.fromRunningRoot,
      hasListeningHttp,
    });
  }

  items.sort((a, b) => {
    if (a.hasListeningHttp !== b.hasListeningHttp) return a.hasListeningHttp ? -1 : 1;
    if (a.fromRunningRoot !== b.fromRunningRoot) return a.fromRunningRoot ? -1 : 1;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });

  return {
    ok: items.length > 0,
    items: items.map(({ mtimeMs, ...rest }) => rest),
    error: items.length
      ? ''
      : (trimmed
        ? '指定路径未找到有效的 OneBot (SnowLuma / NapCat) 配置文件'
        : '未在本机自动找到 SnowLuma / NapCat 的 onebot_*.json 配置文件，请点击「手动选择」指定文件'),
  };
}
