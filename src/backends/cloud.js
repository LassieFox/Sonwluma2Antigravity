import { getConfig, resolveSystemPrompt, resolveSessionModelConfig } from '../config.js';
import { info, warn } from '../logger.js';
import { sleep, truncate, safeJson } from '../util.js';

const SAFE_TOOLS = new Set(['google_search', 'url_context']);
const DANGEROUS_STEPS = /code_execution|write_to_file|replace_in_file|run_command|shell|bash|terminal|delete_file|edit_file|mcp_server|file_search|computer_use/i;
const TERMINAL = new Set(['completed', 'failed', 'incomplete', 'requires_action', 'canceled', 'cancelled', 'error']);

function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (typeof AbortSignal.any === 'function' && list.length > 1) return AbortSignal.any(list);
  return list[0] || undefined;
}

function unwrap(json) {
  return json?.interaction && typeof json.interaction === 'object' ? json.interaction : (json || {});
}

function collectText(value, bucket) {
  if (!value) return;
  if (typeof value === 'string') { bucket.push(value); return; }
  if (Array.isArray(value)) { for (const v of value) collectText(v, bucket); return; }
  if (typeof value !== 'object') return;
  if (typeof value.text === 'string') bucket.push(value.text);
  if (typeof value.output_text === 'string') bucket.push(value.output_text);
  for (const key of ['content', 'parts', 'outputs', 'output', 'messages', 'candidates']) {
    if (value[key] && key !== 'text') collectText(value[key], bucket);
  }
}

function extractText(obj) {
  if (typeof obj.output_text === 'string' && obj.output_text.trim()) return obj.output_text.trim();
  const bucket = [];
  for (const key of ['outputs', 'output', 'candidates', 'result']) collectText(obj[key], bucket);
  const joined = bucket.join('\n').trim();
  if (joined) return joined;

  if (Array.isArray(obj.steps)) {
    const modelOutputs = obj.steps.filter((s) => s && (s.type === 'model_output' || s.type === 'output' || s.type === 'message' || s.type === 'text'));
    for (const step of modelOutputs) {
      collectText(step.content ?? step.text ?? step.output ?? step, bucket);
    }
    const stepText = bucket.join('\n').trim();
    if (stepText) return stepText;
  }
  return '';
}

function assertToolSafety(tools) {
  const list = Array.isArray(tools) ? tools : [];
  for (const raw of list) {
    const t = typeof raw === 'string' ? raw : String(raw?.type || '');
    if (!SAFE_TOOLS.has(t)) {
      throw new Error(`cloud.tools 含有不允许的工具 "${t}"；纯聊天只允许 google_search / url_context，不允许 code_execution、filesystem、function、mcp_server`);
    }
  }
  return list.map((t) => (typeof t === 'string' ? { type: t } : t));
}

function assertNoToolSideEffects(obj) {
  const steps = Array.isArray(obj.steps) ? obj.steps : [];
  const bad = steps.filter((s) => s && (s.type === 'function_call' || s.type === 'tool_use') && DANGEROUS_STEPS.test(String(s.name || s.tool || '')));
  if (bad.length) {
    throw new Error(`检测到被禁止的工具调用（${[...new Set(bad.map((b) => String(b.name || b.tool)))].join(', ')}），已拒绝转发结果`);
  }
}

export class CloudBackend {
  constructor() { this.name = 'cloud'; }

  headers() {
    const c = getConfig().backends.cloud;
    return { 'content-type': 'application/json', 'x-goog-api-key': String(c.apiKey || '') };
  }

  baseUrl() {
    return String(getConfig().backends.cloud.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/interactions').replace(/\/+$/, '');
  }

  validate() {
    const c = getConfig().backends.cloud;
    if (!c.apiKey) throw new Error('未配置 backends.cloud.apiKey（GEMINI_API_KEY）');
    assertToolSafety(c.tools);
  }

  buildInput(inbound, inlineSystem) {
    const cfg = getConfig();
    const where = inbound.scopeType === 'group' ? `群 ${inbound.scopeId}` : `私聊 ${inbound.scopeId}`;
    const when = inbound.time ? new Date(inbound.time * 1000).toLocaleString('zh-CN') : '';
    const header = `[QQ ${where}｜${inbound.senderName}(${inbound.senderId})${when ? `｜${when}` : ''}${inbound.isNotice ? '｜通知事件' : ''}]`;
    const user = `${header}\n${inbound.text || (inbound.images.length ? '（随消息附了图片）' : '')}`;
    const systemPrompt = resolveSystemPrompt(inbound, cfg);
    const text = inlineSystem
      ? `${systemPrompt}\n\n---\n请严格扮演聊天助手，只输出要发给用户的自然回复，不要复述上面的规则。\n\n用户消息：\n${user}`
      : user;
    const parts = [{ type: 'text', text: truncate(text, Number(cfg.chat.maxInputChars) * 2 || 16000) }];
    if (cfg.backends.cloud.sendImages) {
      for (const img of inbound.images.slice(0, Math.max(0, Number(cfg.media.maxImagesPerMessage) || 4))) {
        parts.push({ type: 'image', data: img.data, mime_type: img.mime_type || 'image/png' });
      }
    }
    return parts;
  }

  buildBodies(inbound, session) {
    const cfg = getConfig();
    const c = cfg.backends.cloud;
    const tools = assertToolSafety(c.tools);
    const modelConfig = resolveSessionModelConfig(inbound, 'cloud', cfg);
    const target = modelConfig.model || 'antigravity-preview-09-2026';
    const common = {
      tools,                       // 必须显式传，否则默认含 code_execution
      store: c.store !== false,
    };
    if (target.startsWith('antigravity')) {
      common.agent = target;
    } else {
      common.model = target;
    }
    // Interactions API 必须提供 environment：新会话使用 "remote"，多轮对话优先复用已有 environmentId
    const mode = String(c.environmentMode || 'remote');
    if (session?.environmentId && mode !== 'new') {
      common.environment = session.environmentId;
    } else {
      common.environment = (mode === 'omit' || mode === 'reuse' || mode === 'remote') ? 'remote' : mode;
    }
    if (session?.id) common.previous_interaction_id = session.id;
    if (c.background) common.background = true;
    if (modelConfig.effort && modelConfig.effort !== 'auto') {
      common.generation_config = {
        thinking_level: String(modelConfig.effort).toLowerCase(),
      };
    }

    const rich = {
      ...common,
      input: this.buildInput(inbound, false),
      system_instruction: resolveSystemPrompt(inbound),
    };
    if (Number(c.maxTotalTokens) > 0) rich.agent_config = { type: 'antigravity', max_total_tokens: Number(c.maxTotalTokens) };

    const minimalInput = this.buildInput(inbound, true);
    const minimal = {
      ...common,
      input: (!inbound.images?.length && minimalInput.length === 1) ? minimalInput[0].text : minimalInput,
    };
    return [rich, minimal];
  }

  async request(url, { method = 'GET', body, signal, timeoutMs = 60000 } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: this.headers(),
          body: body ? JSON.stringify(body) : undefined,
          signal: anySignal([signal, AbortSignal.timeout(Number(timeoutMs) || 60000)]),
        });
        const raw = await res.text();
        const json = safeJson(raw, null);
        if (!res.ok) {
          const msg = json?.error?.message || json?.message || raw.slice(0, 300);
          const err = new Error(`Interactions API HTTP ${res.status}: ${msg}`);
          err.status = res.status;
          throw err;
        }
        return json || {};
      } catch (e) {
        lastErr = e;
        if (signal?.aborted || e.status || attempt >= 2) break;
        warn(`[cloud] 接口网络请求异常（${e.message}），1.5s 后重试第 ${attempt + 1} 次...`);
        await sleep(1500);
      }
    }
    throw lastErr;
  }

  async create(inbound, session, signal) {
    const variants = this.buildBodies(inbound, session);
    let lastErr;
    for (let i = 0; i < variants.length; i++) {
      try {
        return await this.request(this.baseUrl(), { method: 'POST', body: variants[i], signal, timeoutMs: 90000 });
      } catch (e) {
        lastErr = e;
        // 只有 400（字段不被接受）才降级重试；鉴权/配额/网络错误不做无谓重试。
        if (e.status !== 400 || i === variants.length - 1) break;
        warn('[cloud] 请求体含不被接受的字段，改用最小请求体重试', e.message);
      }
    }
    throw lastErr || new Error('Interactions API 调用失败');
  }

  async getInteraction(id, signal) {
    return this.request(`${this.baseUrl()}/${encodeURIComponent(id)}`, { signal, timeoutMs: 45000 });
  }

  /** 尽力取消云端后台任务；端点形态可能因预览版变化，失败只记日志。 */
  async cancelInteraction(id) {
    if (!id) return false;
    const candidates = [
      { url: `${this.baseUrl()}/${encodeURIComponent(id)}:cancel`, method: 'POST' },
      { url: `${this.baseUrl()}/${encodeURIComponent(id)}/cancel`, method: 'POST' },
      { url: `${this.baseUrl()}/${encodeURIComponent(id)}`, method: 'DELETE' },
    ];
    for (const c of candidates) {
      try { await this.request(c.url, { method: c.method, body: c.method === 'POST' ? {} : undefined, timeoutMs: 15000 }); return true; } catch { /* 试下一个 */ }
    }
    return false;
  }

  /** 供队列 / WebUI 的「取消」入口统一调用。 */
  async cancel(handle) {
    return this.cancelInteraction(handle?.id);
  }

  async chat({ inbound, session, signal, onHandle }) {
    this.validate();
    const c = getConfig().backends.cloud;
    const deadline = Date.now() + (Number(c.timeoutMs) || 240000);
    let json = await this.create(inbound, session, signal);
    let obj = unwrap(json);
    const id = obj.id || obj.interaction_id || null;
    if (id && typeof onHandle === 'function') onHandle({ id });

    if (c.background) {
      const interval = Math.max(1000, Number(c.pollIntervalMs) || 4000);
      while (!TERMINAL.has(String(obj.status || '').toLowerCase())) {
        if (signal?.aborted) {
          await this.cancelInteraction(id);
          throw new Error('任务已取消');
        }
        if (Date.now() > deadline) {
          await this.cancelInteraction(id);
          throw new Error('云端任务超时，已尝试取消');
        }
        await sleep(interval);
        json = await this.getInteraction(id, signal);
        obj = unwrap(json);
      }
    }

    const status = String(obj.status || 'completed').toLowerCase();
    if (status === 'failed' || status === 'error' || status === 'canceled' || status === 'cancelled') {
      throw new Error(`云端交互状态 ${status}：${truncate(obj.error?.message || obj.error || '', 300)}`);
    }
    if (status === 'requires_action') {
      await this.cancelInteraction(id);
      throw new Error('云端交互请求执行工具（requires_action），按纯聊天策略已拒绝并取消');
    }
    assertNoToolSideEffects(obj);
    const text = extractText(obj);
    if (!text) throw new Error(`云端交互未返回文本（status=${status}）`);
    info('[cloud] 交互完成', { id, status, tokens: obj.usage?.total_tokens ?? null, chars: text.length });
    return {
      text,
      session: { id: id || session?.id || '', environmentId: obj.environment_id || session?.environmentId || '' },
      usage: obj.usage || null,
      status,
    };
  }
}
