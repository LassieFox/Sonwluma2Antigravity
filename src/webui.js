import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { getConfig, updateConfig, configIssues, resolveSystemPrompt, resolveSessionModelConfig, ROOT_DIR, resolveDataPath } from './config.js';
import { recentLogs, info, warn, error as logError, audit } from './logger.js';
import { listSessions, clearSession, resetSessions } from './sessions.js';
import { listBackends, getBackend } from './backends/index.js';
import { discoverLocalOneBotConfigs } from './onebot-discover.js';

const WEBUI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'webui');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
};
const SECRET_PATHS = [
  ['onebot', 'accessToken'],
  ['onebot', 'reverseWs', 'accessToken'],
  ['onebot', 'httpPost', 'accessToken'],
  ['backends', 'cloud', 'apiKey'],
  ['backends', 'agy', 'http', 'token'],
  ['webui', 'token'],
];
const MASK = '********';

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function setPath(obj, keys, value) {
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!cur[keys[i]] || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

function getPath(obj, keys) {
  let cur = obj;
  for (const k of keys) { if (cur == null) return undefined; cur = cur[k]; }
  return cur;
}

function maskConfig(cfg) {
  const out = clone(cfg);
  for (const p of SECRET_PATHS) if (getPath(out, p)) setPath(out, p, MASK);
  return out;
}

/** 前端把未修改的密钥回传成掩码，这里把它从补丁里剔除，避免覆盖真实值。 */
function stripMasks(patch, prefix = []) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    const keys = [...prefix, k];
    if (v === MASK && SECRET_PATHS.some((p) => p.length === keys.length && p.every((x, i) => x === keys[i]))) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const child = stripMasks(v, keys);
      if (child && Object.keys(child).length) out[k] = child;
    } else out[k] = v;
  }
  return out;
}

function validatePatch(patch) {
  const tools = patch?.backends?.cloud?.tools;
  if (Array.isArray(tools)) {
    const bad = tools.filter((t) => !['google_search', 'url_context'].includes(typeof t === 'string' ? t : String(t?.type || '')));
    if (bad.length) return `cloud.tools 不允许包含 ${bad.join(', ')}（纯聊天只允许 google_search / url_context）`;
  }
  const mode = patch?.backends?.cloud?.environmentMode;
  if (mode && !['omit', 'remote', 'reuse'].includes(mode)) return 'cloud.environmentMode 只能是 omit / remote / reuse';
  const active = patch?.backends?.active;
  if (active && !['cloud', 'agy'].includes(active)) return 'backends.active 只能是 cloud / agy';
  const sp = patch?.chat?.sessionPrompts;
  if (sp !== undefined) {
    if (!Array.isArray(sp)) return 'chat.sessionPrompts 必须是数组';
    const allowedEfforts = new Set(['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    for (const item of sp) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return 'chat.sessionPrompts 元素必须是对象';
      if (item.scope && !['private', 'group'].includes(item.scope)) return 'chat.sessionPrompts.scope 只能是 private / group';
      if (item.effort !== undefined && String(item.effort).trim() !== '' && !allowedEfforts.has(String(item.effort).trim().toLowerCase())) {
        return 'chat.sessionPrompts.effort 只能是留空或 auto / minimal / low / medium / high / xhigh / max';
      }
    }
  }
  return null;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

function listAuditDates() {
  const dir = path.dirname(resolveDataPath('', 'runtime.log'));
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .map((f) => f.match(/^audit-(\d{4}-\d{2}-\d{2})\.log$/)?.[1])
      .filter(Boolean)
      .sort()
      .reverse();
  } catch { return []; }
}

function tailAudit(limit = 200, date = '') {
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : new Date().toISOString().slice(0, 10);
  const file = path.join(path.dirname(resolveDataPath('', 'runtime.log')), `audit-${targetDate}.log`);
  const dates = listAuditDates();
  try {
    if (!fs.existsSync(file)) return { logs: [], date: targetDate, dates };
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const logs = lines.slice(-Math.max(1, Math.min(1000, limit))).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
    return { logs, date: targetDate, dates };
  } catch (e) { warn('[webui] 读取审计日志失败', e.message); return { logs: [], date: targetDate, dates }; }
}

function sessionPromptMeta(key, cfg) {
  const [scopeType, ...rest] = String(key || '').split(':');
  const scopeId = rest.join(':');
  const list = Array.isArray(cfg?.chat?.sessionPrompts) ? cfg.chat.sessionPrompts : [];
  let matchedNote = '';
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (String(item.scope || '').trim() === scopeType && String(item.id ?? '').trim() === scopeId) {
      matchedNote = String(item.note || '').trim();
    }
  }
  const effective = resolveSystemPrompt({ key }, cfg);
  const promptSource = effective !== String(cfg?.chat?.systemPrompt ?? '') ? 'custom' : 'global';
  const mc = resolveSessionModelConfig({ key }, cfg?.backends?.active || 'agy', cfg);
  return {
    promptSource,
    promptNote: matchedNote,
    model: mc.model,
    modelSource: mc.modelSource,
    effort: mc.effort,
    effortSource: mc.effortSource,
    effortEmbedded: !!mc.effortEmbedded,
  };
}

const SETUP = {
  title: '部署与配置指引',
  steps: [
    '基础配置与热更新：首次启动会自动生成 config/config.json；日常建议直接在「配置」页修改并点击保存（支持 Ctrl+S），绝大多数改动立即热更新，仅监听端口与地址变更需重启服务。',
    'SnowLuma 前置配置与各接口作用（使用一键填入前先在 SnowLuma 配好）：\n① HTTP 服务端（HTTP API / httpServers，必填）—— 负责出站动作（发群/私聊消息、查引用原消息、解合并转发、戳一戳及断线轮询兜底）。在 SnowLuma 中确认已有或新建 HTTP 服务端（如 127.0.0.1:3000 或 3004，消息格式推荐 array，建议设置 accessToken）。\n② 反向 WebSocket 客户端（WS 客户端 / wsClients，推荐必填）—— 负责实时入站收消息（低延迟接收群聊/私聊/戳一戳事件）。在 SnowLuma 中新建 WS 客户端，URL 指向本桥反向 WS（如 ws://127.0.0.1:3002/ws 或 /onebot/v11/ws），消息格式选 array 并填写 accessToken。\n③ HTTP 客户端（HTTP POST 上报 / httpClients，可选备用）—— 负责通过 HTTP 方式入站收消息，可作为反向 WS 的备份通道或纯 HTTP 入站（同时开启会自动按 message_id 去重不会重复回复）；如需使用请在 SnowLuma 新建 HTTP 客户端指向 http://127.0.0.1:3003/onebot/http-post。\n④ 正向 WebSocket 服务端（WS 服务端 / wsServers，如默认 3001）—— 本桥暂不使用，在 SnowLuma 中保持默认即可。',
    '一键自动探测并填入 QQ 配置：在 SnowLuma 保存上述网络配置后，进入本桥「配置 → OneBot」顶部点击「🔍 自动探测 SnowLuma / NapCat 并一键填入」（若放在自定义目录可点「📂 手动选择 onebot_*.json」指定 SnowLuma\\config\\onebot_<QQ号>.json）；在弹窗中选好要使用的 HTTP 服务端、反向 WS 客户端（及可选 HTTP 上报），点击「一键填入表单」后保存配置即可（如改动了反向 WS / HTTP 上报开关或端口，需重启桥生效）。',
    '后端一 · 本机 agy CLI (local，推荐 Windows 本机直跑)：先在本机安装并登录 agy CLI（PowerShell 执行 irm https://antigravity.google/cli/install.ps1 | iex，重开终端运行 agy models 确认可用）。在「当前生效后端」选 agy、运行方式选 local；本机 agy 路径留空可自动探测 %LOCALAPPDATA%\\agy\\bin\\agy.exe，本机工作目录留空默认自动创建隔离空目录 data/agy-workspace。',
    '后端二 · 远程 agy CLI (ssh / http)：适合把 agy 跑在独立 Linux 服务器上。运行方式选 ssh 时填写主机、端口、用户名、私钥路径及远端工作目录（如 /opt/sonwluma-agy/workspace），支持一键浏览/探测本机私钥；选 http 时需配合远端包装服务与 SSH 隧道使用。',
    '后端三 · 官方云端接口 (cloud / Gemini)：在「当前生效后端」选 cloud，填入 GEMINI_API_KEY，下拉选择或点击刷新拉取可用模型，「环境模式」保持 remote（云端隔离沙箱）。',
    '性能加速与会话瘦身 (agy 模式)：在 agy 配置中设置「常驻保活时长」(keepAliveMinutes，填 0 关闭) 可让 local/ssh 进程在多轮消息间保持常驻、免去冷启动等待；设置「会话自动瘦身阈值」(compactMaxDbMB) 或在「会话」页点「🧹 瘦身」，可将过长对话总结为 800 字以内长期记忆并无缝切换新会话 ID；点「🔍 查模型」可零开销只读核对 SQLite 实际使用的模型、强度与 .db 体积。',
    '单独会话专属配置：在「配置 → 对话」的「单独会话专属配置」中，可直接从下拉列表选择群号/QQ 号，为指定群或私聊单独覆盖人设提示词、模型与思考强度（带强度后缀的模型如 -low/-medium 会自动隐藏多余思考强度项）。',
    '触发控制、多模态与开机自启：首次上线建议先开「试运行」并在「审计日志」观察效果，再配置私聊/群白名单与点名规则（支持 @、关键词、引用机器人消息、戳一戳、按发送者隔离的接听窗口与空@缓冲询问）。收图在 cloud/local/ssh 下均原生直看，语音可按需配置 ASR 命令。在「状态」页可直接拨动「总开关 / 试运行 / 开机自启」实时生效，无需额外点应用按钮。',
  ],
  notes: [
    '本机与远端会话不互通：agy 的会话数据库保存在各自机器的 ~/.gemini/antigravity-cli/conversations/*.db 中；在 local 与 ssh 模式间切换时，原有会话会自动按新环境重新开启对话。',
    '多客户端与额度共享：同一 Google 账号可同时登录桌面客户端（GUI）与本机/远端 agy CLI 互不冲突，但共享账号配额与频率限制；触发限流时会自动回复提示词并按「限流静默时长」暂停该会话防刷屏，可在「状态」页一键解除冷却。',
    '网络隔离与安全：本地管理页与反向 WS 默认仅监听 127.0.0.1；若配置了管理页令牌（webui.token），访问控制台需凭口令登录。连接远程服务器请使用 SSH 密钥鉴权，切勿把未加密端口暴露在公网。',
    '工具拦截与工作目录隔离：agy 模式下请始终使用独立空目录作为工作空间；模型若尝试调用文件写入、终端命令等危险工具，桥接层会直接拦截并拒绝转发结果，确保纯聊天安全。',
  ],
};

export class WebUI {
  constructor({ bridge, engine }) {
    this.bridge = bridge;
    this.engine = engine;
    this.server = null;
  }

  start() {
    const cfg = getConfig().webui;
    this.server = http.createServer((req, res) => { this.route(req, res).catch((e) => { logError('[webui] 路由异常', e.message); send(res, 500, { error: e.message }); }); });
    this.server.on('error', (e) => logError('[webui] 监听失败', e.message));
    this.server.listen(Number(cfg.port) || 7800, cfg.host || '127.0.0.1', () => {
      info(`[webui] 管理页 http://${cfg.host || '127.0.0.1'}:${cfg.port || 7800}/`);
    });
  }

  stop() { try { this.server?.close(); } catch { /* noop */ } }

  authorized(req, url) {
    const expected = String(getConfig().webui?.token || '');
    if (!expected) return true;
    const header = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    return header === expected || url.searchParams.get('token') === expected;
  }

  async route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (STATIC_FILES[p]) {
      const { file, type } = STATIC_FILES[p];
      try { return send(res, 200, fs.readFileSync(path.join(WEBUI_DIR, file)), type); }
      catch { return send(res, 500, file === 'index.html' ? '<h1>管理页文件缺失</h1>' : '/* static file missing */', type); }
    }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (!this.authorized(req, url)) return send(res, 401, { error: 'WebUI token 不正确' });

    const cfg = getConfig();
    if (p === '/api/state' && req.method === 'GET') {
      return send(res, 200, {
        ok: true,
        configIssues: configIssues(),
        flags: { masterSwitch: !!cfg.security.masterSwitch, dryRun: !!cfg.security.dryRun, activeBackend: cfg.backends.active, autostart: !!cfg.autostart.enabled },
        engine: this.engine.snapshot(),
        warmSessions: getBackend('agy').warmSnapshot?.() || [],
        onebot: { connected: this.bridge.connected, clients: this.bridge.clients.size, httpBaseUrl: cfg.onebot.httpBaseUrl || '(未配置)', reverseWsPort: cfg.onebot.reverseWs.port, httpPostPort: cfg.onebot.httpPost.port, pollFallback: !!cfg.onebot.pollFallback.enabled },
        sessions: listSessions().length,
        backends: listBackends(),
        time: new Date().toISOString(),
      });
    }

    if (p === '/api/config') {
      if (req.method === 'GET') return send(res, 200, { config: maskConfig(getConfig()), setup: SETUP });
      if (req.method === 'POST') {
        const patch = await readBody(req);
        const problem = validatePatch(patch);
        if (problem) return send(res, 400, { error: problem });
        const clean = stripMasks(patch);
        const next = updateConfig(clean);
        info('[webui] 配置已更新', { keys: Object.keys(clean) });
        audit({ stage: 'config', action: 'update', keys: Object.keys(clean) });
        return send(res, 200, { ok: true, config: maskConfig(next), configIssues: configIssues() });
      }
    }

    if (p === '/api/toggle' && req.method === 'POST') {
      const b = await readBody(req);
      const patch = {};
      if (typeof b.masterSwitch === 'boolean') patch.security = { masterSwitch: b.masterSwitch };
      if (typeof b.dryRun === 'boolean') patch.security = { ...(patch.security || {}), dryRun: b.dryRun };
      if (typeof b.active === 'string') patch.backends = { active: b.active };
      const next = updateConfig(patch);
      audit({ stage: 'config', action: 'toggle', patch });
      return send(res, 200, { ok: true, flags: { masterSwitch: next.security.masterSwitch, dryRun: next.security.dryRun, activeBackend: next.backends.active } });
    }

    if (p === '/api/models' && req.method === 'GET') {
      const apiKey = url.searchParams.get('apiKey') || getConfig().backends.cloud.apiKey;
      if (!apiKey) return send(res, 400, { error: '未配置 apiKey' });
      try {
        const remoteRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
          signal: AbortSignal.timeout(15000),
        });
        if (!remoteRes.ok) {
          const errText = await remoteRes.text();
          return send(res, remoteRes.status, { error: `获取模型列表失败: ${errText.slice(0, 200)}` });
        }
        const data = await remoteRes.json();
        const models = (data.models || []).map((m) => ({
          id: m.name.replace(/^models\//, ''),
          displayName: m.displayName || m.name.replace(/^models\//, ''),
          description: m.description || '',
        }));
        const featured = [
          { id: 'antigravity-preview-09-2026', displayName: 'Antigravity Agent (preview-09-2026)', description: '官方 Antigravity 托管代理（具备深度联网搜索与环境管理）' },
        ];
        const allIds = new Set(models.map((m) => m.id));
        const combined = [...featured.filter((f) => !allIds.has(f.id)), ...models];
        return send(res, 200, { ok: true, models: combined });
      } catch (e) {
        return send(res, 500, { error: `网络请求失败: ${e.message}` });
      }
    }

    if (p === '/api/agy-models' && req.method === 'GET') {
      try {
        const models = await getBackend('agy').listModels();
        return send(res, 200, { ok: true, models });
      } catch (e) {
        return send(res, 500, { error: `获取 agy 模型失败: ${e.message}` });
      }
    }

    if (p === '/api/detect-keys' && req.method === 'GET') {
      try {
        const sshDir = path.join(os.homedir(), '.ssh');
        const found = [];
        if (fs.existsSync(sshDir)) {
          const files = fs.readdirSync(sshDir);
          for (const file of files) {
            if (file.endsWith('.pub') || file.startsWith('known_hosts') || file === 'config' || file === 'authorized_keys') continue;
            const fullPath = path.join(sshDir, file);
            try {
              const stat = fs.statSync(fullPath);
              if (stat.isFile()) {
                found.push({ name: file, path: fullPath });
              }
            } catch { /* ignore */ }
          }
        }
        return send(res, 200, { ok: true, keys: found, defaultKey: found[0]?.path || '' });
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }

    if (p === '/api/onebot/discover' && req.method === 'GET') {
      try {
        const customPath = String(url.searchParams.get('path') || '').trim();
        const result = await discoverLocalOneBotConfigs(customPath);
        return send(res, 200, result);
      } catch (e) {
        return send(res, 500, { ok: false, error: e.message });
      }
    }

    if (p === '/api/onebot/pick-config' && req.method === 'POST') {
      if (process.platform !== 'win32') {
        return send(res, 400, { error: '文件选择对话框仅支持 Windows' });
      }
      return new Promise((resolve) => {
        try {
          const script = `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.Filter = 'OneBot 配置文件 (onebot*.json;*.json)|onebot*.json;*.json|所有文件 (*.*)|*.*'
$f.Title = '选择 SnowLuma / NapCat 配置文件 (onebot_*.json)'
if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  Write-Output $f.FileName
}
`;
          const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-Command', script], { windowsHide: false });
          let out = '';
          child.stdout.on('data', (d) => { out += d.toString(); });
          child.on('close', () => {
            const selected = out.trim().split(/\r?\n/).pop() || '';
            resolve(send(res, 200, { ok: true, path: selected, canceled: !selected }));
          });
          child.on('error', (e) => resolve(send(res, 500, { error: e.message })));
        } catch (e) {
          resolve(send(res, 500, { error: e.message }));
        }
      });
    }

    if (p === '/api/pick-key' && req.method === 'POST') {
      if (process.platform !== 'win32') {
        return send(res, 400, { error: '文件选择对话框仅支持 Windows' });
      }
      return new Promise((resolve) => {
        try {
          const script = `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.InitialDirectory = [Environment]::GetFolderPath('UserProfile') + '\\.ssh'
$f.Filter = '所有文件 (*.*)|*.*|私钥文件 (*.pem;*.key;id_*)|*.pem;*.key;id_*'
$f.Title = '选择 SSH 私钥文件'
if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  Write-Output $f.FileName
}
`;
          const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-Command', script], { windowsHide: false });
          let out = '';
          child.stdout.on('data', (d) => { out += d.toString(); });
          child.on('close', () => {
            const selected = out.trim().split(/\r?\n/).pop() || '';
            resolve(send(res, 200, { ok: true, path: selected, canceled: !selected }));
          });
          child.on('error', (e) => resolve(send(res, 500, { error: e.message })));
        } catch (e) {
          resolve(send(res, 500, { error: e.message }));
        }
      });
    }

    if (p === '/api/logs' && req.method === 'GET') return send(res, 200, { logs: recentLogs(Number(url.searchParams.get('limit')) || 200) });
    if (p === '/api/audit' && req.method === 'GET') return send(res, 200, tailAudit(Number(url.searchParams.get('limit')) || 200, url.searchParams.get('date') || ''));
    if (p === '/api/setup' && req.method === 'GET') return send(res, 200, SETUP);

    if (p === '/api/sessions') {
      if (req.method === 'GET') {
        const sessions = listSessions().map((s) => ({ ...s, ...sessionPromptMeta(s.key, cfg) }));
        return send(res, 200, { sessions });
      }
      if (req.method === 'POST' && (await readBody(req)).reset === true) {
        getBackend('agy').disposeAll?.('sessions_reset');
        const n = resetSessions();
        audit({ stage: 'session', action: 'reset', count: n });
        return send(res, 200, { ok: true, cleared: n });
      }
    }
    if (p === '/api/sessions/compact' && req.method === 'POST') {
      const b = await readBody(req);
      const key = String(b.key || '').trim();
      if (!key) return send(res, 400, { error: '缺少会话 key' });
      try {
        const outcome = await this.engine.compactSession(key, { reason: 'manual' });
        return send(res, 200, outcome);
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }
    if (p === '/api/sessions/inspect' && req.method === 'GET') {
      const targetKey = String(url.searchParams.get('key') || '').trim();
      const activeBackend = cfg.backends.active || 'agy';
      const allSessions = listSessions();
      const targets = targetKey ? allSessions.filter((s) => s.key === targetKey) : allSessions;
      const convIds = [...new Set(targets.map((s) => s.backends?.agy?.id).filter(Boolean))];

      let remoteData = { remoteSettings: {}, conversations: {} };
      let remoteError = '';
      if (convIds.length && (cfg.backends.agy?.mode === 'ssh' || cfg.backends.agy?.mode === 'local')) {
        try {
          remoteData = await getBackend('agy').inspectConversations(convIds);
        } catch (e) {
          remoteError = e.message;
        }
      } else if (cfg.backends.agy?.mode !== 'ssh' && cfg.backends.agy?.mode !== 'local') {
        remoteError = '当前 agy 为 HTTP 模式，无法只读查询 SQLite 会话（需 local 或 ssh 模式）';
      }

      const items = targets.map((s) => {
        const cid = s.backends?.agy?.id || '';
        const mc = resolveSessionModelConfig({ key: s.key }, activeBackend, cfg);
        const meta = sessionPromptMeta(s.key, cfg);
        const remote = cid ? (remoteData.conversations[cid] || { found: false }) : { found: false };
        let mismatch = false;
        if (remote.found) {
          if (mc.model && remote.model && remote.model !== mc.model) mismatch = true;
          if (mc.effort && mc.effort !== 'auto' && remote.effort && remote.effort !== mc.effort) mismatch = true;
        }
        return {
          key: s.key,
          label: s.label,
          conversationId: cid,
          local: {
            backend: activeBackend,
            model: mc.model,
            modelSource: mc.modelSource,
            effort: mc.effort,
            effortSource: mc.effortSource,
            effortEmbedded: !!mc.effortEmbedded,
            omitEffortFlag: !!mc.omitEffortFlag,
            promptSource: meta.promptSource,
          },
          remote,
          mismatch,
        };
      });

      return send(res, 200, {
        ok: true,
        activeBackend,
        globalAgy: { model: cfg.backends.agy?.model || '', effort: cfg.backends.agy?.effort || 'auto' },
        remoteSettings: remoteData.remoteSettings || {},
        remoteError,
        items,
      });
    }
    if (p.startsWith('/api/sessions/') && req.method === 'DELETE') {
      const key = decodeURIComponent(p.slice('/api/sessions/'.length));
      getBackend('agy').disposeSession?.(key, 'session_cleared');
      const ok = clearSession(key);
      audit({ stage: 'session', action: 'clear', key, ok });
      return send(res, 200, { ok, key });
    }

    if (p === '/api/cooldown/clear' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.all === true) this.engine.trigger.cooldowns.clear();
      else if (b.key) this.engine.trigger.clearRateLimitCooldown(String(b.key));
      audit({ stage: 'cooldown', action: 'clear', key: b.all ? '*' : String(b.key || '') });
      return send(res, 200, { ok: true, cooldowns: this.engine.trigger.cooldownSnapshot() });
    }

    if (p === '/api/followup/clear' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.all === true) this.engine.trigger.followup.clear();
      else if (b.key) {
        const k = String(b.key);
        const deleted = this.engine.trigger.followup.delete(k);
        if (!deleted) this.engine.trigger.clearFollowup(k);
      }
      audit({ stage: 'followup', action: 'clear', key: b.all ? '*' : String(b.key || '') });
      return send(res, 200, { ok: true, followups: this.engine.trigger.snapshot() });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      const b = await readBody(req);
      const n = b.key ? this.engine.queue.cancel(b.key) : this.engine.queue.cancelAll();
      audit({ stage: 'cancel', action: 'webui', key: b.key || '*', count: n });
      return send(res, 200, { ok: true, cancelled: n });
    }

    if (p === '/api/test' && req.method === 'POST') {
      const b = await readBody(req);
      const result = await this.engine.preview(b);
      audit({ stage: 'test', action: 'preview', text: String(b.text || '').slice(0, 200), decision: result.decision.action });
      return send(res, 200, result);
    }

    if (p === '/api/send' && req.method === 'POST') {
      const b = await readBody(req);
      const scope = b.scope === 'group' ? 'group' : 'private';
      const id = String(b.id || '').trim();
      const text = String(b.text || '').trim();
      if (!id || !text) return send(res, 400, { error: '需要 id 和 text' });
      try {
        const parts = [{ type: 'text', data: { text } }];
        const ok = scope === 'group' ? await this.bridge.sendGroup(id, parts) : await this.bridge.sendPrivate(id, parts);
        audit({ stage: 'send', action: 'manual', scope, id, text: text.slice(0, 200), ok });
        return send(res, 200, { ok, note: ok ? '已发送' : 'SnowLuma 返回失败，请检查日志' });
      } catch (e) { return send(res, 200, { ok: false, error: e.message }); }
    }

    if (p === '/api/autostart' && req.method === 'POST') {
      const b = await readBody(req);
      if (process.platform !== 'win32') return send(res, 400, { error: '开机自启脚本目前只支持 Windows' });
      const enabled = !!b.enabled;
      const script = path.join(ROOT_DIR, 'scripts', 'autostart.ps1');
      if (!fs.existsSync(script)) return send(res, 400, { error: '缺少 scripts/autostart.ps1' });
      const outcome = await new Promise((resolve) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, enabled ? '-Enable' : '-Disable', '-ProjectRoot', ROOT_DIR], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { out += d.toString(); });
        child.on('close', (code) => resolve({ code, out: out.trim().slice(0, 1000) }));
        child.on('error', (e) => resolve({ code: -1, out: e.message }));
      });
      updateConfig({ autostart: { enabled } });
      audit({ stage: 'config', action: 'autostart', enabled, ...outcome });
      return send(res, 200, { ok: outcome.code === 0, ...outcome });
    }

    return send(res, 404, { error: 'not found' });
  }
}
