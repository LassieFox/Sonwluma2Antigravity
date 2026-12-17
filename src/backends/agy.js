import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getConfig, resolveDataPath, resolveSystemPrompt, resolveSessionModelConfig } from '../config.js';
import { info, warn } from '../logger.js';
import { safeJson, shortId, truncate } from '../util.js';

const DANGEROUS_TOOL = /run_command|write_to_file|replace_in_file|delete_file|edit_file|shell|bash|terminal|execute_command|apply_patch|code_execution/i;

function shQuote(s) {
  return `'${String(s ?? '').replace(/'/g, `'\\''`)}'`;
}

function gatherText(value, bucket) {
  if (!value) return;
  if (typeof value === 'string') { bucket.push(value); return; }
  if (Array.isArray(value)) { for (const v of value) gatherText(v, bucket); return; }
  if (typeof value !== 'object') return;
  if (value.type === 'text' && typeof value.text === 'string') bucket.push(value.text);
  if (typeof value.result === 'string') bucket.push(value.result);
  if (typeof value.output === 'string') bucket.push(value.output);
  if (typeof value.content === 'string') bucket.push(value.content);
  if (value.content && typeof value.content === 'object') gatherText(value.content, bucket);
  if (Array.isArray(value.parts)) gatherText(value.parts, bucket);
}

/** 解析 agy --output-format stream-json 的 NDJSON，只认终态 SUCCESS。 */
export function parseAgyStream(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const events = [];
  for (const line of lines) {
    const j = safeJson(line, null);
    if (j && typeof j === 'object') events.push(j);
  }
  if (!events.length) return { status: 'UNKNOWN', text: String(stdout || '').trim(), conversation: '', toolCalls: [] };

  let conversation = '';
  let status = '';
  let text = '';
  let errorMsg = '';
  const toolCalls = [];

  for (const ev of events) {
    const type = String(ev.type || ev.event || ev.event_type || '').toLowerCase();
    conversation = conversation || String(ev.conversation_id || ev.conversation || ev.session_id || ev.sessionId || ev.init?.session_id || '');
    if (type === 'result' || ev.status || ev.result !== undefined) {
      const r = ev.result && typeof ev.result === 'object' ? ev.result : ev;
      status = String(r.status || ev.status || status).toUpperCase();
      if (r.error) errorMsg = String(r.error);
      else if (ev.error) errorMsg = String(ev.error);
      else if (r.short_error) errorMsg = String(r.short_error);
      const bucket = [];
      gatherText(r.result ?? r.output ?? r.response ?? r.text ?? r.content, bucket);
      gatherText(ev.result, bucket);
      const candidate = [...new Set(bucket)].join('\n').trim();
      if (candidate) text = candidate;
      else if (typeof r.result === 'string' && r.result.trim()) text = r.result.trim();
    }
    if (type === 'init') {
      conversation = conversation || String(ev.session_id || ev.conversation_id || ev.id || '');
    }
    if (ev.error && !errorMsg) errorMsg = String(ev.error);
    if (ev.short_error && !errorMsg) errorMsg = String(ev.short_error);
    if (type === 'step_update' || type === 'assistant' || type === 'message' || type === 'tool_use') {
      const bucket = [];
      gatherText(ev.content ?? ev.message ?? ev.delta ?? ev.text, bucket);
      const candidate = bucket.join('').trim();
      if (candidate && !text) text = candidate;
      const name = String(ev.tool || ev.name || ev.tool_name || ev.content?.name || '');
      if (name) toolCalls.push(name);
      if (DANGEROUS_TOOL.test(name)) toolCalls.push(`__DANGEROUS__${name}`);
      if (typeof ev.content === 'string' && DANGEROUS_TOOL.test(ev.content)) toolCalls.push('__DANGEROUS__inline');
    }
  }
  return { status: status || 'UNKNOWN', text: text.trim(), conversation, toolCalls: [...new Set(toolCalls)], error: errorMsg };
}

/** 解析 `agy models` 的 stdout（每行 `model_id\tDisplay Name`）。 */
export function parseAgyModels(stdout) {
  const out = [];
  const seen = new Set();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line) || /^error:/i.test(line)) continue;
    const parts = line.split(/\t+/);
    const id = String(parts[0] || '').trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const displayName = String(parts[1] || id).trim();
    out.push({ id, displayName });
  }
  return out;
}

/** 从带档位后缀的模型 ID 推断思考强度（如 gemini-4-hydrogen-medium -> medium）。 */
export function inferEffortFromModelId(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  const m = s.match(/-(minimal|low|medium|high|xhigh|max)$/);
  if (m) return m[1];
  if (s.includes('thinking')) return 'thinking';
  return '';
}

const MAX_WARM_SESSIONS = 3;

export class AgyBackend {
  constructor() {
    this.name = 'agy';
    this.pool = new Map();
  }

  resolveLocalAgyBin(c = getConfig().backends.agy) {
    const raw = String(c.local?.agyPath || '').trim();
    if (raw) return raw;
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      const candidate = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'agy';
  }

  resolveLocalWorkspace(c = getConfig().backends.agy) {
    const raw = String(c.local?.workspace || '').trim();
    const dir = raw ? path.resolve(raw) : resolveDataPath('', 'agy-workspace');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  validate() {
    const c = getConfig().backends.agy;
    if (c.mode === 'local') {
      this.resolveLocalWorkspace(c);
      const customBin = String(c.local?.agyPath || '').trim();
      if (customBin && (customBin.includes('/') || customBin.includes('\\')) && !fs.existsSync(customBin)) {
        throw new Error(`未找到指定的本机 agy 可执行文件：${customBin}`);
      }
      return;
    }
    if (c.mode === 'http' && !c.http.url) throw new Error('未配置 backends.agy.http.url');
    if (c.mode === 'ssh' && !c.ssh.host) throw new Error('未配置 backends.agy.ssh.host');
    if (!c.workspace) throw new Error('未配置 backends.agy.workspace（建议使用独立空目录）');
  }

  buildPrompt(inbound, remoteImagePaths = []) {
    const cfg = getConfig();
    const where = inbound.scopeType === 'group' ? `群 ${inbound.scopeId}` : `私聊 ${inbound.scopeId}`;
    const when = inbound.time ? new Date(inbound.time * 1000).toLocaleString('zh-CN') : '';
    const user = `[QQ ${where}｜${inbound.senderName}(${inbound.senderId})${when ? `｜${when}` : ''}${inbound.isNotice ? '｜通知事件' : ''}]\n${inbound.text}`;

    // 图片提示段落
    let imageSection = '';
    if (remoteImagePaths.length > 0) {
      imageSection = `\n\n[用户发送了 ${remoteImagePaths.length} 张图片，请使用 view_file 工具依次查看以下路径并在回复中描述图片内容：\n`
        + remoteImagePaths.map((p, i) => `${i + 1}. ${p}`).join('\n')
        + '\n]';
    }

    // HTTP 模式无法传图时的降级说明
    const c = getConfig().backends.agy;
    const hasImages = (inbound.attachments || []).some(a => a.kind === 'image');
    let httpImageNote = '';
    if (hasImages && remoteImagePaths.length === 0 && c.mode === 'http') {
      const cnt = (inbound.attachments || []).filter(a => a.kind === 'image').length;
      httpImageNote = `\n\n[用户发送了 ${cnt} 张图片，但当前 HTTP 包装服务模式不支持图片传输，请告知用户切换至 SSH 模式以启用图片识别。]`;
    }

    const viewFileNote = remoteImagePaths.length > 0
      ? '，不要调用任何其他工具（view_file 除外，用于查看附图）'
      : '，不要调用任何工具';

    const systemPrompt = resolveSystemPrompt(inbound, cfg);
    return truncate(
      `${systemPrompt}\n\n---\n只输出要发给用户的自然回复，不要复述规则${viewFileNote}，不要读写文件或执行命令。\n\n用户消息：\n${user}${imageSection}${httpImageNote}`,
      (Number(cfg.chat.maxInputChars) || 8000) * 2,
    );
  }

  flags(conversation, modelConfig = null) {
    const c = getConfig().backends.agy;
    const mc = modelConfig || resolveSessionModelConfig(null, 'agy');
    const args = ['-p', '__PROMPT__', '--output-format', 'stream-json', '--print-timeout', String(c.printTimeout || '10m')];
    if (conversation) args.push('--conversation', String(conversation));
    if (mc.model) args.push('--model', String(mc.model));
    if (!mc.omitEffortFlag && mc.effort && mc.effort !== 'auto') args.push('--effort', String(mc.effort).toLowerCase());
    for (const a of (c.extraArgs || [])) args.push(String(a));
    return args;
  }

  flagsStream(conversation, modelConfig = null) {
    const c = getConfig().backends.agy;
    const mc = modelConfig || resolveSessionModelConfig(null, 'agy');
    const args = ['-p', '', '--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (conversation) args.push('--conversation', String(conversation));
    if (mc.model) args.push('--model', String(mc.model));
    if (!mc.omitEffortFlag && mc.effort && mc.effort !== 'auto') args.push('--effort', String(mc.effort).toLowerCase());
    for (const a of (c.extraArgs || [])) args.push(String(a));
    return args;
  }

  buildStreamRemoteCommand(conversation, modelConfig = null) {
    const c = getConfig().backends.agy;
    const args = this.flagsStream(conversation, modelConfig);
    const rendered = args.map((a) => shQuote(a)).join(' ');
    const agyBin = c.ssh.agyPath ? shQuote(c.ssh.agyPath) : 'agy';
    return `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH" && cd ${shQuote(c.workspace)} && ${agyBin} ${rendered}`;
  }

  sessionFingerprint(conversation, modelConfig, c) {
    const mc = modelConfig || {};
    const eff = (!mc.omitEffortFlag && mc.effort && mc.effort !== 'auto') ? String(mc.effort).toLowerCase() : '';
    const mode = String(c.mode || 'ssh');
    if (mode === 'local') {
      return JSON.stringify([
        mode,
        String(conversation || ''),
        String(mc.model || ''),
        eff,
        this.resolveLocalWorkspace(c),
        this.resolveLocalAgyBin(c),
        (c.extraArgs || []).map(String),
      ]);
    }
    return JSON.stringify([
      mode,
      String(conversation || ''),
      String(mc.model || ''),
      eff,
      String(c.workspace || ''),
      String(c.ssh?.host || ''),
      Number(c.ssh?.port || 22),
      String(c.ssh?.agyPath || 'agy'),
      (c.extraArgs || []).map(String),
    ]);
  }

  disposeSession(sessionKey, reason = 'manual') {
    const entry = this.pool.get(sessionKey);
    if (!entry) return false;
    this.pool.delete(sessionKey);
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (entry.activeTurn) {
      const turn = entry.activeTurn;
      entry.activeTurn = null;
      turn.reject(new Error(reason === 'abort_or_timeout' ? '任务已取消或超时' : `常驻会话已关闭（${reason}）`));
    }
    try { entry.child.stdin?.end(); } catch { /* noop */ }
    try { entry.child.kill('SIGKILL'); } catch { /* noop */ }
    info('[agy] 已回收常驻会话进程', { key: sessionKey, reason, turns: entry.turnCount });
    return true;
  }

  disposeAll(reason = 'shutdown') {
    let n = 0;
    for (const key of [...this.pool.keys()]) {
      if (this.disposeSession(key, reason)) n++;
    }
    return n;
  }

  evictIdleIfNeeded(excludeKey) {
    if (this.pool.size < MAX_WARM_SESSIONS) return;
    let oldestKey = '';
    let oldestTime = Infinity;
    for (const [k, e] of this.pool.entries()) {
      if (k === excludeKey || e.activeTurn) continue;
      if (e.lastUsed < oldestTime) { oldestTime = e.lastUsed; oldestKey = k; }
    }
    if (oldestKey) this.disposeSession(oldestKey, 'lru_evict');
  }

  onConfigChange(cfg) {
    const keepMin = Math.max(0, Number(cfg?.backends?.agy?.keepAliveMinutes) || 0);
    const mode = cfg?.backends?.agy?.mode;
    if (keepMin <= 0 || (mode !== 'ssh' && mode !== 'local')) {
      this.disposeAll('config_disabled');
      return;
    }
    for (const [k, e] of [...this.pool.entries()]) {
      if (e.mode !== mode) this.disposeSession(k, 'mode_changed');
    }
  }

  warmSnapshot() {
    const now = Date.now();
    const keepAliveMinutes = Math.max(0, Number(getConfig().backends.agy?.keepAliveMinutes) || 0);
    return [...this.pool.entries()].map(([key, e]) => ({
      key,
      conversation: e.conversation || '',
      model: e.modelConfig?.model || '',
      effort: e.modelConfig?.effort || '',
      busy: !!e.activeTurn,
      turns: e.turnCount,
      idleSeconds: e.activeTurn ? 0 : Math.max(0, Math.round((now - e.lastUsed) / 1000)),
      keepAliveMinutes,
    }));
  }

  chatSshWarm(sessionKey, prompt, conversation, signal, onHandle, modelConfig) {
    return this.chatWarm('ssh', sessionKey, prompt, conversation, signal, onHandle, modelConfig);
  }

  chatWarm(mode, sessionKey, prompt, conversation, signal, onHandle, modelConfig) {
    const c = getConfig().backends.agy;
    const isLocal = mode === 'local';
    const ssh = c.ssh;
    const keepAliveMinutes = Math.max(0, Number(c.keepAliveMinutes) || 0);
    const idleMs = keepAliveMinutes * 60 * 1000;
    const fp = this.sessionFingerprint(conversation, modelConfig, c);
    const timeoutMs = isLocal ? (Number(c.local?.timeoutMs) || 300000) : (Number(ssh.timeoutMs) || 300000);
    const handleMode = isLocal ? 'local-warm' : 'ssh-warm';
    const label = isLocal ? '本机 agy' : 'ssh';

    const existing = this.pool.get(sessionKey);
    if (existing && (existing.closed || existing.fingerprint !== fp || existing.activeTurn)) {
      this.disposeSession(sessionKey, existing.fingerprint !== fp ? 'config_changed' : 'stale');
    }

    let entry = this.pool.get(sessionKey);
    if (!entry) {
      this.evictIdleIfNeeded(sessionKey);
      let child;
      if (isLocal) {
        const agyBin = this.resolveLocalAgyBin(c);
        const cwd = this.resolveLocalWorkspace(c);
        child = spawn(agyBin, this.flagsStream(conversation, modelConfig), { cwd, windowsHide: true });
      } else {
        const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-p', String(ssh.port || 22)];
        if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
        args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, this.buildStreamRemoteCommand(conversation, modelConfig));
        child = spawn('ssh', args, { windowsHide: true });
      }
      entry = {
        key: sessionKey,
        mode,
        child,
        conversation: String(conversation || ''),
        modelConfig,
        fingerprint: fp,
        stdoutBuf: '',
        stderrBuf: '',
        lastUsed: Date.now(),
        turnCount: 0,
        idleTimer: null,
        activeTurn: null,
        closed: false,
      };
      this.pool.set(sessionKey, entry);
      info(`[agy] 启动常驻 ${label} 会话进程`, { key: sessionKey, mode, keepAliveMinutes, model: modelConfig?.model || '(default)' });

      const finishTurnSuccess = () => {
        const turn = entry.activeTurn;
        if (!turn) return;
        entry.activeTurn = null;
        turn.cleanup();
        const parsed = parseAgyStream(turn.lines.join('\n'));
        const stderr = entry.stderrBuf;
        entry.stderrBuf = '';
        entry.lastUsed = Date.now();
        if (idleMs > 0 && !entry.closed) {
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
          entry.idleTimer = setTimeout(() => this.disposeSession(sessionKey, 'idle_timeout'), idleMs);
          entry.idleTimer.unref?.();
        }
        turn.resolve({ parsed, stderr, warm: entry.turnCount > 1 });
      };

      child.stdout?.on('data', (chunk) => {
        entry.stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = entry.stdoutBuf.indexOf('\n')) >= 0) {
          const line = entry.stdoutBuf.slice(0, idx).trim();
          entry.stdoutBuf = entry.stdoutBuf.slice(idx + 1);
          if (!line) continue;
          if (entry.activeTurn) entry.activeTurn.lines.push(line);
          const ev = safeJson(line, null);
          if (ev && typeof ev === 'object') {
            if (String(ev.event || ev.type || '').toLowerCase() === 'init' && ev.conversation_id) {
              entry.conversation = String(ev.conversation_id);
              entry.fingerprint = this.sessionFingerprint(entry.conversation, entry.modelConfig, getConfig().backends.agy);
            }
            if (String(ev.event || ev.type || '').toLowerCase() === 'result') {
              finishTurnSuccess();
            }
          }
        }
      });

      child.stderr?.on('data', (chunk) => {
        entry.stderrBuf += chunk.toString('utf8');
        if (entry.stderrBuf.length > 64 * 1024) entry.stderrBuf = entry.stderrBuf.slice(-64 * 1024);
      });

      const handleDead = (errMsg) => {
        entry.closed = true;
        if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
        if (this.pool.get(sessionKey) === entry) this.pool.delete(sessionKey);
        if (entry.activeTurn) {
          const turn = entry.activeTurn;
          entry.activeTurn = null;
          turn.cleanup();
          turn.reject(new Error(errMsg));
        }
      };

      child.on('error', (e) => handleDead(`无法启动 ${label}：${e.message}`));
      child.on('close', (code) => handleDead(`常驻 ${label} 进程已退出（退出码 ${code}）${entry.stderrBuf ? `：${truncate(entry.stderrBuf, 200)}` : ''}`));
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('任务已取消'));
      if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
      entry.lastUsed = Date.now();
      entry.turnCount++;

      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.disposeSession(sessionKey, 'abort_or_timeout');
      }, timeoutMs);
      const onAbort = () => {
        if (done) return;
        done = true;
        this.disposeSession(sessionKey, 'abort_or_timeout');
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      entry.activeTurn = {
        lines: [],
        resolve: (val) => { if (!done) { done = true; resolve(val); } },
        reject: (err) => { if (!done) { done = true; cleanup(); reject(err); } },
        cleanup,
      };

      if (typeof onHandle === 'function') {
        onHandle({ id: shortId('warm-'), mode: handleMode, sessionKey, child: entry.child });
      }

      const payload = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
      try {
        entry.child.stdin.write(payload, 'utf8', (err) => {
          if (err && entry.activeTurn) {
            this.disposeSession(sessionKey, `stdin_error: ${err.message}`);
          }
        });
      } catch (e) {
        this.disposeSession(sessionKey, `stdin_write_failed: ${e.message}`);
      }
    });
  }

  // ---------------------------------------------------------------- HTTP 包装服务
  async chatHttp(prompt, conversation, signal, onHandle, modelConfig = null) {
    const c = getConfig().backends.agy;
    const id = shortId('job-');
    if (typeof onHandle === 'function') onHandle({ id, mode: 'http' });
    const url = `${String(c.http.url).replace(/\/+$/, '')}/run`;
    const headers = { 'content-type': 'application/json' };
    if (c.http.token) headers.authorization = `Bearer ${c.http.token}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, prompt, conversation, workspace: c.workspace, args: this.flags(conversation, modelConfig), timeoutMs: Number(c.http.timeoutMs) || 300000 }),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw new Error('任务已取消');
      throw new Error(`连接远程包装服务失败：${e.message}`);
    }
    if (!res.ok) throw new Error(`包装服务 HTTP ${res.status}：${truncate(await res.text(), 200)}`);
    const j = await res.json();
    const parsed = j.parsed || parseAgyStream(j.stdout || '');
    if (j.exitCode && j.exitCode !== 0 && parsed.status !== 'SUCCESS') {
      throw new Error(`agy 退出码 ${j.exitCode}：${truncate(j.stderr || '', 200)}`);
    }
    return { parsed, stderr: j.stderr || '' };
  }

  async cancelHttp(handle) {
    const c = getConfig().backends.agy;
    if (!handle?.id || !c.http.url) return false;
    try {
      const headers = { 'content-type': 'application/json' };
      if (c.http.token) headers.authorization = `Bearer ${c.http.token}`;
      const res = await fetch(`${String(c.http.url).replace(/\/+$/, '')}/cancel`, {
        method: 'POST', headers, body: JSON.stringify({ id: handle.id }), signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch { return false; }
  }

  // ---------------------------------------------------------------- SSH 直跑
  buildRemoteCommand(prompt, conversation, modelConfig = null) {
    const c = getConfig().backends.agy;
    const b64 = Buffer.from(prompt, 'utf8').toString('base64');
    const args = this.flags(conversation, modelConfig);
    // 提示词用 base64 传，避免引号 / 换行 / 特殊字符造成远端命令注入
    const rendered = args.map((a) => (a === '__PROMPT__' ? '"$P"' : shQuote(a))).join(' ');
    const agyBin = c.ssh.agyPath ? shQuote(c.ssh.agyPath) : 'agy';
    return `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH" && cd ${shQuote(c.workspace)} && P=$(echo ${b64} | base64 -d) && ${agyBin} ${rendered}`;
  }

  chatSsh(prompt, conversation, signal, onHandle, modelConfig = null) {
    return new Promise((resolve, reject) => {
      const c = getConfig().backends.agy;
      const ssh = c.ssh;
      const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-p', String(ssh.port || 22)];
      if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
      args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, this.buildRemoteCommand(prompt, conversation, modelConfig));

      const child = spawn('ssh', args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let done = false;
      const timeoutMs = Number(ssh.timeoutMs) || 300000;
      const timer = setTimeout(() => finish(new Error('SSH 任务超时')), timeoutMs);
      const onAbort = () => finish(new Error('任务已取消'));
      if (signal) {
        if (signal.aborted) return finish(new Error('任务已取消'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof onHandle === 'function') onHandle({ id: shortId('ssh-'), child, mode: 'ssh' });

      function finish(err, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        if (err) reject(err); else resolve(value);
      }

      child.stdout.on('data', (b) => { stdout += b.toString('utf8'); if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
      child.stderr.on('data', (b) => { stderr += b.toString('utf8'); if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024); });
      child.on('error', (e) => finish(new Error(`无法启动 ssh：${e.message}`)));
      child.on('close', (code) => {
        if (done) return;
        const parsed = parseAgyStream(stdout);
        if (code !== 0 && parsed.status !== 'SUCCESS') return finish(new Error(`ssh 退出码 ${code}：${truncate(stderr, 200)}`));
        finish(null, { parsed, stderr });
      });
    });
  }

  // ---------------------------------------------------------------- 本机 CLI 直跑
  chatLocal(prompt, conversation, signal, onHandle, modelConfig = null) {
    return new Promise((resolve, reject) => {
      const c = getConfig().backends.agy;
      const agyBin = this.resolveLocalAgyBin(c);
      const cwd = this.resolveLocalWorkspace(c);
      const args = this.flags(conversation, modelConfig).map((a) => (a === '__PROMPT__' ? prompt : a));

      const child = spawn(agyBin, args, { cwd, windowsHide: true });
      try { child.stdin?.end(); } catch { /* noop */ }
      let stdout = '';
      let stderr = '';
      let done = false;
      const timeoutMs = Number(c.local?.timeoutMs) || 300000;
      const timer = setTimeout(() => finish(new Error('本机 agy 任务超时')), timeoutMs);
      const onAbort = () => finish(new Error('任务已取消'));
      if (signal) {
        if (signal.aborted) return finish(new Error('任务已取消'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof onHandle === 'function') onHandle({ id: shortId('local-'), child, mode: 'local' });

      function finish(err, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        if (err) reject(err); else resolve(value);
      }

      child.stdout.on('data', (b) => { stdout += b.toString('utf8'); if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
      child.stderr.on('data', (b) => { stderr += b.toString('utf8'); if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024); });
      child.on('error', (e) => finish(new Error(`无法启动本机 agy：${e.message}`)));
      child.on('close', (code) => {
        if (done) return;
        const parsed = parseAgyStream(stdout);
        if (code !== 0 && parsed.status !== 'SUCCESS') return finish(new Error(`本机 agy 退出码 ${code}：${truncate(stderr, 200)}`));
        finish(null, { parsed, stderr });
      });
    });
  }

  /**
   * 通过 SCP 将本地图片附件上传到远程服务器临时目录。
   * @param {Array<{path:string,mime:string}>} images  本地图片列表（来自 inbound.attachments）
   * @param {object} ssh  backends.agy.ssh 配置
   * @param {AbortSignal} [signal]  任务取消信号
   * @returns {Promise<{remotePaths:string[], cleanup:()=>Promise<void>}>}
   */
  async scpUploadImages(images, ssh, signal) {
    const remotePaths = [];
    const id = shortId('qi-');

    for (let i = 0; i < images.length; i++) {
      if (signal?.aborted) break;
      const img = images[i];
      const ext = (img.mime || 'image/png').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      const remotePath = `/tmp/qqimg_${id}_${i}.${ext}`;

      await new Promise((resolve) => {
        const args = [
          '-P', String(ssh.port || 22),
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=10',
          '-o', 'StrictHostKeyChecking=accept-new',
        ];
        if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
        // 本地文件路径
        args.push(String(img.path));
        // 远端目标
        args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}:${remotePath}`);

        let child;
        try {
          child = spawn('scp', args, { windowsHide: true });
        } catch (e) {
          warn(`[agy] 无法启动 scp：${e.message}`);
          return resolve();
        }

        let settled = false;
        let stderr = '';

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          warn(`[agy] 图片 ${i + 1} SCP 上传超时 (20s)，已跳过`);
          try { child.kill('SIGKILL'); } catch { /* noop */ }
          resolve();
        }, 20000);
        timer.unref?.();

        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { child.kill('SIGKILL'); } catch { /* noop */ }
          resolve();
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }

        child.stderr?.on('data', b => { stderr += b.toString('utf8'); });
        child.on('error', e => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          warn(`[agy] SCP 启动异常：${e.message}`);
          resolve();
        });
        child.on('close', code => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (code === 0) {
            remotePaths.push(remotePath);
          } else {
            warn(`[agy] 图片 ${i + 1} SCP 上传失败（退出码 ${code}）`, stderr.trim());
          }
          resolve();
        });
      });
    }

    // cleanup：通过 SSH rm 删除所有已上传的临时文件，带 10 秒超时
    const cleanup = async () => {
      if (!remotePaths.length) return;
      const rmCmd = `rm -f ${remotePaths.map(p => shQuote(p)).join(' ')}`;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 10000);
        timer.unref?.();
        const args = [
          '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
          '-p', String(ssh.port || 22),
        ];
        if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
        args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, rmCmd);
        try {
          const child = spawn('ssh', args, { windowsHide: true });
          child.on('close', () => { clearTimeout(timer); resolve(); });
          child.on('error', () => { clearTimeout(timer); resolve(); });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    };

    return { remotePaths, cleanup };
  }

  async chat({ inbound, session, signal, onHandle, rawPrompt = false }) {
    this.validate();
    const c = getConfig().backends.agy;

    // 收集图片附件（本地已保存的路径）
    const imageAttachments = rawPrompt ? [] : (inbound.attachments || []).filter(a => a.kind === 'image' && a.path);
    let remoteImagePaths = [];
    let cleanupImages = async () => {};

    if (imageAttachments.length > 0 && c.mode === 'ssh') {
      try {
        const r = await this.scpUploadImages(imageAttachments, c.ssh, signal);
        remoteImagePaths = r.remotePaths;
        cleanupImages = r.cleanup;
        info(`[agy] 已上传 ${remoteImagePaths.length} 张图片至远程`, remoteImagePaths);
      } catch (e) {
        warn('[agy] 图片上传失败，将以文字模式处理', e.message);
      }
    } else if (imageAttachments.length > 0 && c.mode === 'local') {
      remoteImagePaths = imageAttachments.map((a) => path.resolve(a.path));
    }

    const prompt = rawPrompt ? String(inbound?.text || '') : this.buildPrompt(inbound, remoteImagePaths);
    const conversation = session?.conversation || '';
    const modelConfig = resolveSessionModelConfig(inbound, 'agy');
    const keepAliveMin = Math.max(0, Number(c.keepAliveMinutes) || 0);

    let parsed;
    let warm = false;
    try {
      let result;
      if ((c.mode === 'ssh' || c.mode === 'local') && keepAliveMin > 0 && inbound?.key) {
        result = await this.chatWarm(c.mode, inbound.key, prompt, conversation, signal, onHandle, modelConfig);
      } else if (c.mode === 'local') {
        result = await this.chatLocal(prompt, conversation, signal, onHandle, modelConfig);
      } else if (c.mode === 'ssh') {
        result = await this.chatSsh(prompt, conversation, signal, onHandle, modelConfig);
      } else {
        result = await this.chatHttp(prompt, conversation, signal, onHandle, modelConfig);
      }
      parsed = result.parsed;
      warm = !!result.warm;
    } finally {
      await cleanupImages().catch((e) => warn('[agy] 清理远程临时图片失败', e.message));
    }

    const dangerous = parsed.toolCalls.filter((t) => t.startsWith('__DANGEROUS__'));
    if (dangerous.length) {
      throw new Error(`agy 尝试调用被禁止的工具（${dangerous.join(', ')}），已拒绝转发结果`);
    }
    if (parsed.toolCalls.length) warn('[agy] 检测到非危险工具调用记录', parsed.toolCalls);
    // headless 下需审批的工具会被 soft-denied 且进程仍 exit 0，只看退出码会误判成功
    if (String(parsed.status).toUpperCase() !== 'SUCCESS') {
      if (parsed.text && parsed.text.trim()) {
        warn('[agy] 终态非 SUCCESS 但包含有效回复，予以采纳', { status: parsed.status, error: parsed.error });
      } else {
        const detail = parsed.error ? `（${parsed.error}）` : '';
        throw new Error(`agy 终态为 ${parsed.status || 'UNKNOWN'}${detail}，未转发结果`);
      }
    }
    if (!parsed.text) throw new Error('agy 未返回可转发的文本');
    info('[agy] 交互完成', {
      mode: c.mode,
      warm,
      conversation: parsed.conversation || conversation,
      model: modelConfig.model || '(default)',
      effort: modelConfig.effort,
      chars: parsed.text.length,
    });
    return {
      text: parsed.text,
      session: { conversation: parsed.conversation || conversation || '' },
      usage: null,
      status: parsed.status,
      warm,
    };
  }

  async cancel(handle) {
    if (handle?.mode === 'http') return this.cancelHttp(handle);
    if ((handle?.mode === 'ssh-warm' || handle?.mode === 'local-warm') && handle?.sessionKey) return this.disposeSession(handle.sessionKey, 'cancelled');
    if (handle?.child) { try { handle.child.kill('SIGKILL'); return true; } catch { return false; } }
    return false;
  }

  /** 执行 `agy models`（local 或 ssh）获取可用模型列表。 */
  async listModels() {
    const c = getConfig().backends.agy;
    if (c.mode !== 'ssh' && c.mode !== 'local') {
      throw new Error('当前为 HTTP 模式，暂不支持自动获取 agy 模型，请手动输入模型 ID 或切换至 local / ssh 模式');
    }
    const isLocal = c.mode === 'local';
    const ssh = c.ssh || {};
    if (!isLocal && !ssh.host) throw new Error('未配置 backends.agy.ssh.host');

    return new Promise((resolve, reject) => {
      let child;
      try {
        if (isLocal) {
          child = spawn(this.resolveLocalAgyBin(c), ['models'], { cwd: this.resolveLocalWorkspace(c), windowsHide: true });
        } else {
          const agyBin = ssh.agyPath ? shQuote(ssh.agyPath) : 'agy';
          const cmd = `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH" && ${agyBin} models`;
          const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', String(ssh.port || 22)];
          if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
          args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, cmd);
          child = spawn('ssh', args, { windowsHide: true });
        }
      } catch (e) {
        return reject(new Error(`无法启动 ${isLocal ? '本机 agy' : 'ssh'}：${e.message}`));
      }
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        if (err) reject(err); else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error(`获取${isLocal ? '本机' : '远程'}模型超时 (20s)`)), 20000);
      timer.unref?.();

      child.stdout?.on('data', (b) => { stdout += b.toString('utf8'); if (stdout.length > 512 * 1024) stdout = stdout.slice(-512 * 1024); });
      child.stderr?.on('data', (b) => { stderr += b.toString('utf8'); if (stderr.length > 128 * 1024) stderr = stderr.slice(-128 * 1024); });
      child.on('error', (e) => finish(new Error(`无法启动 ${isLocal ? '本机 agy' : 'ssh'}：${e.message}`)));
      child.on('close', (code) => {
        const models = parseAgyModels(stdout);
        if (code !== 0 && !models.length) {
          return finish(new Error(`${isLocal ? '本机 agy' : 'ssh'} 退出码 ${code}：${truncate(stderr || stdout, 200)}`));
        }
        finish(null, models);
      });
    });
  }

  /**
   * 只读查询本机或远端 SQLite 会话数据库与 CLI 全局设置，
   * 返回各 conversationId 最近一次实际使用的模型及默认设置（零模型调用开销）。
   */
  async inspectConversations(conversationIds = []) {
    const c = getConfig().backends.agy;
    if (c.mode !== 'ssh' && c.mode !== 'local') {
      throw new Error('当前为 HTTP 模式，暂不支持查询 SQLite 会话记录（需 local 或 ssh 模式）');
    }
    const isLocal = c.mode === 'local';
    const ssh = c.ssh || {};
    if (!isLocal && !ssh.host) throw new Error('未配置 backends.agy.ssh.host');

    const safeIds = [...new Set((conversationIds || []).map((x) => String(x || '').trim()).filter((x) => /^[a-zA-Z0-9._-]+$/.test(x)))];
    const pyScript = `
import sqlite3, json, os, re

base = os.path.expanduser("~/.gemini/antigravity-cli")
settings_path = os.path.join(base, "settings.json")
remote_settings = {}
if os.path.exists(settings_path):
  try:
    with open(settings_path, "r", encoding="utf-8") as f:
      s = json.load(f)
    for k in ("default_effort", "default_model", "model", "effort"):
      if k in s:
        remote_settings[k] = s[k]
  except Exception as e:
    remote_settings["error"] = str(e)

def decode_varint(buf, i):
  res, shift = 0, 0
  while i < len(buf):
    b = buf[i]; i += 1
    res |= (b & 0x7f) << shift
    if not (b & 0x80): return res, i
    shift += 7
  return res, i

def walk_pb(buf, path="", depth=0):
  i, out = 0, []
  while i < len(buf):
    try:
      tag, i2 = decode_varint(buf, i)
    except Exception:
      break
    fn, wt = tag >> 3, tag & 7
    if fn == 0 or wt > 5: break
    i = i2
    p = f"{path}.{fn}" if path else str(fn)
    if wt == 0:
      _, i = decode_varint(buf, i)
    elif wt == 1:
      i += 8
    elif wt == 5:
      i += 4
    elif wt == 2:
      ln, i = decode_varint(buf, i)
      if ln < 0 or i + ln > len(buf): break
      chunk = buf[i:i+ln]; i += ln
      try:
        s = chunk.decode("utf-8")
        if all(32 <= ord(ch) < 127 for ch in s) and 3 <= len(s) <= 80:
          out.append((p, s))
      except Exception:
        pass
      if depth < 4 and len(chunk) > 2:
        out.extend(walk_pb(chunk, p, depth + 1))
    else:
      break
  return out

MODEL_RE = re.compile(r"^(gemini-|claude-|gpt-|antigravity-)[a-z0-9._-]+$", re.I)
ids = ${JSON.stringify(safeIds)}
conversations = {}
for cid in ids:
  db_path = os.path.join(base, "conversations", f"{cid}.db")
  if not os.path.exists(db_path):
    conversations[cid] = {"found": False}
    continue
  entry = {"found": True, "updatedAt": int(os.path.getmtime(db_path) * 1000)}
  try:
    sz = os.path.getsize(db_path)
    entry["sizeBytes"] = int(sz)
    entry["sizeMB"] = round(sz / (1024 * 1024), 2)
  except Exception:
    pass
  try:
    db_uri = "file:" + db_path.replace("\\\\", "/") + "?mode=ro"
    con = sqlite3.connect(db_uri, uri=True)
    cnt_row = con.execute("SELECT count(*) FROM executor_metadata").fetchone()
    entry["remoteTurns"] = int(cnt_row[0]) if cnt_row else 0
    row = con.execute("SELECT idx, data FROM executor_metadata ORDER BY idx DESC LIMIT 1").fetchone()
    con.close()
    if row and row[1]:
      fields = walk_pb(row[1])
      exact = [v for p, v in fields if p == "10.1.28"]
      if exact:
        entry["model"] = exact[0]
      else:
        fallback = [v for p, v in fields if p.startswith("10.1.") and MODEL_RE.match(v)]
        if fallback:
          entry["model"] = fallback[0]
  except Exception as e:
    entry["error"] = str(e)
  conversations[cid] = entry

print(json.dumps({"remoteSettings": remote_settings, "conversations": conversations}, ensure_ascii=False))
`.trim();

    return new Promise((resolve, reject) => {
      let child;
      try {
        if (isLocal) {
          const pyBin = process.platform === 'win32' ? 'python' : 'python3';
          child = spawn(pyBin, ['-'], { windowsHide: true });
          child.stdin?.write(pyScript, 'utf8');
          child.stdin?.end();
        } else {
          const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
          const cmd = `echo ${b64} | base64 -d | python3 -`;
          const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', String(ssh.port || 22)];
          if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
          args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, cmd);
          child = spawn('ssh', args, { windowsHide: true });
        }
      } catch (e) {
        return reject(new Error(`无法启动 ${isLocal ? 'python' : 'ssh'}：${e.message}`));
      }
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        if (err) reject(err); else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error(`查询${isLocal ? '本机' : '远端'}会话超时 (20s)`)), 20000);
      timer.unref?.();

      child.stdout?.on('data', (b) => { stdout += b.toString('utf8'); if (stdout.length > 512 * 1024) stdout = stdout.slice(-512 * 1024); });
      child.stderr?.on('data', (b) => { stderr += b.toString('utf8'); if (stderr.length > 128 * 1024) stderr = stderr.slice(-128 * 1024); });
      child.on('error', (e) => finish(new Error(`无法启动 ${isLocal ? 'python' : 'ssh'}：${e.message}`)));
      child.on('close', (code) => {
        const parsed = safeJson(stdout.trim(), null);
        if (!parsed || typeof parsed !== 'object') {
          return finish(new Error(`${isLocal ? '本机' : '远端'}解析失败（退出码 ${code}）：${truncate(stderr || stdout, 200)}`));
        }
        const conversations = {};
        for (const [cid, entry] of Object.entries(parsed.conversations || {})) {
          conversations[cid] = {
            ...entry,
            effort: inferEffortFromModelId(entry?.model),
          };
        }
        finish(null, { remoteSettings: parsed.remoteSettings || {}, conversations });
      });
    });
  }

  /** 快速查询单个 agy 会话 .db 的体积（MB），用于判断自动摘要瘦身阈值。 */
  async getConversationDbSizeMB(conversationId) {
    const c = getConfig().backends.agy;
    const cid = String(conversationId || '').trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(cid)) return 0;
    if (c.mode === 'local') {
      try {
        const dbPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', `${cid}.db`);
        const st = fs.statSync(dbPath);
        return st.size > 0 ? st.size / (1024 * 1024) : 0;
      } catch {
        return 0;
      }
    }
    if (c.mode !== 'ssh' || !c.ssh?.host) return 0;
    const ssh = c.ssh;
    const cmd = `stat -c%s "$HOME/.gemini/antigravity-cli/conversations/${cid}.db" 2>/dev/null || echo 0`;
    const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-p', String(ssh.port || 22)];
    if (ssh.keyPath) args.push('-i', String(ssh.keyPath));
    args.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, cmd);
    return new Promise((resolve) => {
      let child;
      try { child = spawn('ssh', args, { windowsHide: true }); }
      catch { return resolve(0); }
      let out = '';
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        resolve(val);
      };
      const timer = setTimeout(() => finish(0), 10000);
      timer.unref?.();
      child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
      child.on('error', () => finish(0));
      child.on('close', () => {
        const bytes = Number(out.trim().split(/\s+/)[0]) || 0;
        finish(bytes > 0 ? bytes / (1024 * 1024) : 0);
      });
    });
  }
}
