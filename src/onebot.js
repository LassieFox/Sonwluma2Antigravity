import http from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { getConfig } from './config.js';
import { info, warn, error } from './logger.js';

const MAX_SEEN = 2000;
const MAX_SELF_IDS = 500;
const MAX_BODY = 8 * 1024 * 1024;

function tokenOf(req, url) {
  const header = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  return url.searchParams.get('access_token') || header;
}

function reply(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${text}`);
  } catch { /* peer already gone */ }
  try { socket.destroy(); } catch { /* noop */ }
}

/** 从扩展动作响应里尽力取出消息数组，兼容不同后端字段名。 */
function pickMessages(payload) {
  const data = payload?.data ?? payload;
  const candidates = [data?.messages, data?.message_list, data?.list, data?.msglist, Array.isArray(data) ? data : null];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return [];
}

export class OneBotBridge extends EventEmitter {
  constructor() {
    super();
    this.wsServer = null;
    this.wsHttp = null;
    this.postServer = null;
    this.pollTimer = null;
    this.heartbeat = null;
    this.clients = new Set();
    this.seen = new Set();
    this.selfIds = new Set();
    this.watermark = new Map();
    this.connected = false;
    this.stopped = false;
  }

  start() {
    const c = getConfig().onebot;
    if (c.reverseWs?.enabled) this.startReverseWs();
    if (c.httpPost?.enabled) this.startHttpPost();
    if (c.pollFallback?.enabled) this.startPolling();
    info('[onebot] 接入层已启动', {
      reverseWs: !!c.reverseWs?.enabled,
      httpPost: !!c.httpPost?.enabled,
      pollFallback: !!c.pollFallback?.enabled,
    });
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const ws of this.clients) { try { ws.close(); } catch { /* noop */ } }
    for (const s of [this.wsServer, this.wsHttp, this.postServer]) {
      try { s?.close(); } catch { /* noop */ }
    }
    this.connected = false;
  }

  // ---------------------------------------------------------------- 反向 WebSocket

  startReverseWs() {
    const c = getConfig().onebot.reverseWs;
    this.wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
    this.wsServer.on('connection', (ws, req) => this.onWsConnection(ws, req));
    this.wsServer.on('error', (e) => error('[onebot] WS 服务端错误', e.message));

    this.wsHttp = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    this.wsHttp.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { return reply(socket, 400, 'bad request'); }
      const cfg = getConfig().onebot.reverseWs;
      const expectedPath = cfg.path || '/';
      const allowedPaths = new Set([expectedPath, '/ws', '/onebot/v11/ws', '/']);
      if (!allowedPaths.has(url.pathname)) {
        warn(`[onebot] 反向 WS 请求路径不匹配：收到 ${url.pathname}，期望 ${expectedPath}`);
        return reply(socket, 404, 'not found');
      }
      const expected = String(cfg.accessToken || '');
      if (expected && tokenOf(req, url) !== expected) {
        warn('[onebot] 反向 WS 鉴权失败：Token 不匹配');
        return reply(socket, 401, 'unauthorized');
      }
      const selfId = String(req.headers['x-self-id'] || '');
      const allow = (cfg.selfIds || []).map(String);
      if (allow.length && !allow.includes(selfId)) {
        warn(`[onebot] 反向 WS 机器人 QQ (${selfId}) 不在 selfIds 白名单中`);
        return reply(socket, 403, 'forbidden');
      }
      try {
        this.wsServer.handleUpgrade(req, socket, head, (client) => this.wsServer.emit('connection', client, req));
      } catch (e) {
        warn('[onebot] WS 握手失败', e.message);
        try { socket.destroy(); } catch { /* noop */ }
      }
    });
    this.wsHttp.on('error', (e) => error('[onebot] WS 监听错误', e.message));
    this.wsHttp.listen(Number(c.port) || 3002, c.host || '127.0.0.1', () => {
      info(`[onebot] 反向 WS 监听 ${c.host || '127.0.0.1'}:${c.port || 3002}${c.path || '/'}`);
    });

    this.heartbeat = setInterval(() => {
      for (const ws of this.clients) {
        if (ws.__alive === false) { try { ws.terminate(); } catch { /* noop */ } continue; }
        ws.__alive = false;
        try { ws.ping(); } catch { /* noop */ }
      }
    }, 30000);
    this.heartbeat.unref?.();
  }

  onWsConnection(ws, req) {
    ws.__alive = true;
    ws.on('pong', () => { ws.__alive = true; });
    this.clients.add(ws);
    this.connected = true;
    info('[onebot] SnowLuma 反向 WS 已连接', { selfId: req.headers['x-self-id'] || '' });
    this.emit('connected');

    ws.on('message', (buf) => {
      let packet;
      try { packet = JSON.parse(buf.toString('utf8')); } catch { return warn('[onebot] 忽略无法解析的 WS 帧'); }
      // 带 echo 的是动作响应，本框架的动作走 HTTP，这里不处理。
      if (packet && packet.echo !== undefined) return;
      this.dispatch(packet, 'ws');
    });
    ws.on('error', (e) => warn('[onebot] WS 连接错误', e.message));
    ws.on('close', () => {
      this.clients.delete(ws);
      if (this.clients.size === 0) {
        this.connected = false;
        warn('[onebot] 反向 WS 全部断开，轮询兜底接管');
        this.emit('disconnected');
      }
    });
  }

  // ---------------------------------------------------------------- HTTP POST 上报（备用）

  startHttpPost() {
    const c = getConfig().onebot.httpPost;
    this.postServer = http.createServer((req, res) => {
      const cfg = getConfig().onebot.httpPost;
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }
      if (url.pathname !== (cfg.path || '/') || req.method !== 'POST') { res.writeHead(404); return res.end(); }
      const expected = String(cfg.accessToken || '');
      if (expected && tokenOf(req, url) !== expected) { res.writeHead(401); return res.end(); }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY) { req.destroy(); }
      });
      req.on('end', () => {
        try { this.dispatch(JSON.parse(body || '{}'), 'http-post'); } catch { warn('[onebot] 忽略无法解析的上报体'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    this.postServer.on('error', (e) => error('[onebot] HTTP 上报监听错误', e.message));
    this.postServer.listen(Number(c.port) || 3003, '127.0.0.1', () => {
      info(`[onebot] HTTP 上报监听 127.0.0.1:${c.port || 3003}${c.path || '/'}`);
    });
  }

  // ---------------------------------------------------------------- 事件分发与去重

  dispatch(event, source) {
    if (!event || typeof event !== 'object') return;
    const postType = event.post_type;
    if (!postType) return;
    if (postType === 'message_sent') return;           // 自己发的，防回声
    if (postType === 'meta_event') return;             // 心跳/生命周期
    if (event.sub_type === 'input_status' || event.notice_type === 'input_status') return; // 对方正在输入状态，忽略
    if (event.message_id != null && this.selfIds.has(String(event.message_id))) return;

    const id = event.message_id != null ? String(event.message_id) : null;
    if (id) {
      if (this.seen.has(id)) return;
      this.seen.add(id);
      while (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
    }
    this.emit('event', event, source);
  }

  // ---------------------------------------------------------------- 动作调用

  async callAction(action, params = {}) {
    const c = getConfig().onebot;
    const base = String(c.httpBaseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('未配置 onebot.httpBaseUrl，无法调用 OneBot 动作');
    const headers = { 'content-type': 'application/json' };
    const token = String(c.accessToken || '');
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${base}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(Number(c.actionTimeoutMs) || 60000),
    });
    if (!res.ok) throw new Error(`OneBot ${action} HTTP ${res.status}`);
    return res.json();
  }

  async sendPrivate(userId, segments) {
    const j = await this.callAction('send_private_msg', { user_id: Number(userId), message: segments });
    this.rememberSent(j);
    return this.ok(j);
  }

  async sendGroup(groupId, segments) {
    const j = await this.callAction('send_group_msg', { group_id: Number(groupId), message: segments });
    this.rememberSent(j);
    return this.ok(j);
  }

  async groupPoke(groupId, userId) {
    return this.callAction('group_poke', { group_id: Number(groupId), user_id: Number(userId) });
  }

  async friendPoke(userId) {
    return this.callAction('friend_poke', { user_id: Number(userId) });
  }

  async getLoginInfo() {
    return this.callAction('get_login_info', {});
  }

  async getForwardMsg(id) {
    // OneBot v11 标准参数是 id，SnowLuma 扩展也可能用 message_id，两个都带上提高兼容。
    return this.callAction('get_forward_msg', { id: String(id), message_id: String(id) });
  }

  async getMsg(id) {
    if (id == null) return null;
    try {
      const res = await this.callAction('get_msg', { message_id: Number(id) || String(id) });
      return res?.data || null;
    } catch {
      return null;
    }
  }

  ok(payload) {
    return !!(payload && payload.status === 'ok' && payload.retcode === 0);
  }

  rememberSent(payload) {
    const id = payload?.data?.message_id ?? payload?.data?.messageId;
    if (id == null) return;
    this.selfIds.add(String(id));
    while (this.selfIds.size > MAX_SELF_IDS) this.selfIds.delete(this.selfIds.values().next().value);
  }

  // ---------------------------------------------------------------- 轮询补投兜底

  startPolling() {
    const c = getConfig().onebot.pollFallback;
    const every = Math.max(1000, Number(c.intervalMs) || 4000);
    this.pollTimer = setInterval(() => { this.pollOnce().catch((e) => warn('[onebot] 轮询补投失败', e.message)); }, every);
    this.pollTimer.unref?.();
    info(`[onebot] 轮询兜底已就绪，间隔 ${every}ms`);
  }

  bindings() {
    const s = getConfig().security;
    const out = [];
    for (const id of s.allowedUsers || []) out.push({ type: 'private', id: String(id) });
    for (const id of s.allowedGroups || []) out.push({ type: 'group', id: String(id) });
    return out;
  }

  async pollOnce() {
    const c = getConfig().onebot;
    if (!c.httpBaseUrl) return;
    if (c.pollFallback?.onlyWhenDisconnected && this.connected) return;
    const now = Math.floor(Date.now() / 1000);
    const catchup = Math.max(0, Number(c.pollFallback?.catchupMinutes) || 10) * 60;
    const count = Math.max(1, Math.min(100, Number(c.pollFallback?.count) || 30));

    for (const binding of this.bindings()) {
      const key = `${binding.type}:${binding.id}`;
      const action = binding.type === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
      const params = binding.type === 'group'
        ? { group_id: Number(binding.id), count }
        : { user_id: Number(binding.id), count };
      let payload;
      try { payload = await this.callAction(action, params); } catch (e) {
        warn(`[onebot] ${action} 调用失败`, e.message);
        continue;
      }
      if (!this.ok(payload)) { warn(`[onebot] ${action} 返回失败`, payload?.wording || payload?.message || ''); continue; }

      let last = this.watermark.get(key);
      if (last == null) {
        // 首次绑定从当前时刻开始，避免把历史消息当成新消息补投。
        this.watermark.set(key, now);
        continue;
      }
      const rows = pickMessages(payload)
        .filter((m) => m && Number(m.time || 0) > last && Number(m.time || 0) >= now - catchup)
        .sort((a, b) => Number(a.time || 0) - Number(b.time || 0));
      for (const row of rows) {
        const event = {
          post_type: 'message',
          message_type: binding.type === 'group' ? 'group' : 'private',
          sub_type: 'friend',
          message_id: row.message_id,
          user_id: row.user_id ?? row.sender?.user_id ?? row.uin,
          group_id: binding.type === 'group' ? Number(binding.id) : undefined,
          message: row.message ?? row.raw_message ?? '',
          raw_message: row.raw_message ?? '',
          time: Number(row.time || now),
          sender: row.sender || {},
          self_id: row.self_id,
          __fromPoll: true,
        };
        this.dispatch(event, 'poll');
        last = Math.max(last, Number(row.time || now));
      }
      if (rows.length) this.watermark.set(key, last);
    }
  }
}
