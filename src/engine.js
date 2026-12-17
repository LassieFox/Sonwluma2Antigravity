import { getConfig, configIssues, resolveSystemPrompt, resolveSessionModelConfig } from './config.js';
import { info, warn, error as logError, audit } from './logger.js';
import { normalizeEvent, fakeEvent } from './normalize.js';
import { Trigger } from './trigger.js';
import { TaskQueue } from './queue.js';
import { splitReply } from './split.js';
import { getSession, saveSession } from './sessions.js';
import { getBackend, activeBackendName } from './backends/index.js';
import { shortId, sleep, truncate, isRateLimitError } from './util.js';

export class Engine {
  constructor(bridge) {
    this.bridge = bridge;
    this.trigger = new Trigger();
    this.queue = new TaskQueue();
    this.selfId = '';
    this.handles = new Map();
    this.pendingEmptyMentions = new Map();
    this.compactingKeys = new Set();
    this.startedAt = Date.now();
    this.stats = { received: 0, skipped: 0, replied: 0, errors: 0, cancelled: 0 };
    this.recent = [];
  }

  async refreshSelf() {
    try {
      const j = await this.bridge.getLoginInfo();
      const id = j?.data?.user_id ?? j?.data?.uin ?? j?.user_id;
      if (id) { this.selfId = String(id); info('[engine] 已获取机器人 QQ', { selfId: this.selfId }); }
    } catch (e) {
      warn('[engine] 获取登录信息失败，@判定将退化为宽松模式', e.message);
    }
  }

  remember(entry) {
    this.recent.push({ t: Date.now(), ...entry });
    while (this.recent.length > 100) this.recent.shift();
  }

  /** 主入口：一条 OneBot 事件 -> 归一化 -> 触发判定 -> 排队 -> 后端 -> 分段回传。 */
  async handle(event, source = 'ws') {
    this.stats.received++;
    const trace = shortId('tr-');
    let inbound;
    try {
      inbound = await normalizeEvent(event, this.bridge, { selfId: this.selfId });
    } catch (e) {
      this.stats.errors++;
      logError('[engine] 消息归一化失败', e.message);
      audit({ stage: 'error', trace, phase: 'normalize', error: e.message });
      return;
    }

    const decision = this.trigger.decide(inbound, { selfId: this.selfId });
    audit({ stage: 'inbound', trace, source, key: inbound.key, scopeType: inbound.scopeType, scopeId: inbound.scopeId, senderId: inbound.senderId, messageId: inbound.messageId, postType: inbound.postType, isNotice: inbound.isNotice, text: truncate(inbound.text, 1000), images: inbound.images.length, attachments: inbound.attachments.length, decision: decision.action, reason: decision.reason, fromPoll: inbound.fromPoll });
    this.remember({ trace, key: inbound.key, senderId: inbound.senderId, text: truncate(inbound.text, 120), decision: decision.action, reason: decision.reason });

    const followupKey = this.trigger.followupKey(inbound);
    // 用户在等待缓冲期内发来了任何非空@消息，立即解除超时问询定时器
    if (this.pendingEmptyMentions.has(followupKey) && decision.action !== 'wait_empty_mention') {
      const pending = this.pendingEmptyMentions.get(followupKey);
      clearTimeout(pending.timer);
      this.pendingEmptyMentions.delete(followupKey);
      info('[engine] 用户在等待期内发送了新消息，已取消空@问询倒计时', { key: followupKey });
    }

    if (decision.action === 'wait_empty_mention') {
      if (this.pendingEmptyMentions.has(followupKey)) {
        clearTimeout(this.pendingEmptyMentions.get(followupKey).timer);
      }
      const waitSeconds = Math.max(5, Number(getConfig().chat?.emptyMentionWaitSeconds) || 30);
      const timer = setTimeout(async () => {
        this.pendingEmptyMentions.delete(followupKey);
        try {
          await this.respondEmptyMention(inbound);
        } catch (e) {
          warn('[engine] 空@超时问询发送失败', e.message);
        }
      }, waitSeconds * 1000);
      timer.unref?.();
      this.pendingEmptyMentions.set(followupKey, { timer, inbound, at: Date.now() });
      info(`[engine] 收到群内仅@机器人，启动 ${waitSeconds}s 缓冲等待倒计时`, { key: followupKey, senderId: inbound.senderId });
      return;
    }

    if (decision.action === 'skip') { this.stats.skipped++; return; }

    if (decision.action === 'cancel') {
      this.stats.cancelled++;
      const n = this.queue.cancel(inbound.key);
      const handle = this.handles.get(inbound.key);
      let remoteCancelled = false;
      if (handle) {
        try { remoteCancelled = !!(await getBackend(activeBackendName()).cancel(handle)); }
        catch (e) { warn('[engine] 远端取消失败', e.message); }
        this.handles.delete(inbound.key);
      }
      this.trigger.clearFollowup(inbound.key);
      this.trigger.clearRateLimitCooldown(inbound.key);
      const note = n ? `已取消当前任务${n > 1 ? `及排队任务（共 ${n} 个）` : ''}。` : '当前没有正在进行的任务。';
      const dry = !!getConfig().security.dryRun;
      audit({ stage: 'cancel', trace, key: inbound.key, cancelledTasks: n, remoteCancelled, dryRun: dry });
      if (!dry) {
        try { await this.sendText(inbound, note); }
        catch (e) { warn('[engine] 取消回执发送失败', e.message); }
      }
      this.remember({ trace, key: inbound.key, text: truncate(inbound.text, 120), decision: 'cancel', reason: note });
      return;
    }

    await this.queue.enqueue(inbound.key, (signal) => this.process(inbound, trace, signal, decision), truncate(inbound.text, 60))
      .then((r) => { if (r?.error) this.stats.errors++; })
      .catch((e) => {
        this.stats.errors++;
        logError('[engine] 任务异常', { key: inbound.key, error: e.message });
        audit({ stage: 'error', trace, key: inbound.key, phase: 'queue', error: e.message });
      });
  }

  async process(inbound, trace, signal, decision = {}) {
    const cfg = getConfig();
    const backendName = activeBackendName();
    const backend = getBackend(backendName);
    const started = Date.now();
    let handle = null;

    try {
      // 试运行：完整走归一化 / 触发 / 拆段，但不调后端、不发 QQ，零成本零副作用。
      if (cfg.security.dryRun) {
        const preview = [
          '【试运行 · 不会调用模型，也不会发送到 QQ】',
          `会话：${inbound.key}｜后端：${backendName}｜消息类型：${inbound.postType}`,
          `归一化文本：${truncate(inbound.text, 500)}`,
          `图片：${inbound.images.length} 张｜附件：${inbound.attachments.length} 个`,
          `配置检查：${configIssues().length ? configIssues().join('；') : '无'}`,
        ].join('\n');
        const segments = splitReply(preview, cfg.chat);
        audit({ stage: 'dry-run', trace, key: inbound.key, backend: backendName, wouldSendSegments: segments });
        this.remember({ trace, key: inbound.key, text: truncate(inbound.text, 120), decision: 'dry-run', reason: `${segments.length} 段预览已记录到审计日志` });
        return { dryRun: true, segments };
      }

      backend.validate?.();
      const before = getSession(inbound.key, backendName);
      const result = await backend.chat({
        inbound,
        session: before,
        signal,
        onHandle: (h) => { handle = h; this.handles.set(inbound.key, h); },
      });
      if (signal.aborted) throw new Error('任务已取消');

      const after = saveSession(inbound.key, backendName, result.session || {}, { label: `${inbound.scopeType === 'group' ? '群' : '私聊'} ${inbound.scopeId}` });
      const segments = splitReply(result.text, cfg.chat);
      audit({ stage: 'backend', trace, key: inbound.key, backend: backendName, status: result.status, usage: result.usage, sessionBefore: before?.id || before?.conversation || '', sessionAfter: after?.id || after?.conversation || '', replyChars: result.text.length, segments: segments.length, durationMs: Date.now() - started });

      await this.sendSegments(inbound, segments, decision);
      this.stats.replied++;
      this.remember({ trace, key: inbound.key, text: truncate(inbound.text, 120), decision: 'replied', reason: `${segments.length} 段 / ${result.text.length} 字` });
      audit({ stage: 'outbound', trace, key: inbound.key, segments: segments.length, texts: segments.map((s) => truncate(s, 200)), durationMs: Date.now() - started });

      if (backendName === 'agy' && (cfg.backends.agy?.mode === 'ssh' || cfg.backends.agy?.mode === 'local') && after?.conversation && !this.compactingKeys.has(inbound.key)) {
        const maxMB = Math.max(0, Number(cfg.backends.agy?.compactMaxDbMB) || 0);
        if (maxMB > 0) {
          this.maybeAutoCompact(inbound.key, after.conversation, maxMB).catch((e) => {
            warn('[engine] 检查自动瘦身失败', e.message);
          });
        }
      }
      return { segments };
    } catch (e) {
      audit({ stage: 'error', trace, key: inbound.key, backend: backendName, phase: 'process', error: e.message, durationMs: Date.now() - started });
      this.remember({ trace, key: inbound.key, text: truncate(inbound.text, 120), decision: 'error', reason: e.message });
      if (!signal.aborted) {
        const isLimit = isRateLimitError(e);
        const customLimitMsg = String(cfg.chat?.rateLimitReply || '').trim();
        const replyMsg = isLimit
          ? (customLimitMsg || '赶紧换模型！！')
          : `抱歉，处理失败：${truncate(e.message, 120)}`;
        try { await this.sendText(inbound, replyMsg); } catch (sendErr) { logError('[engine] 失败提示发送失败', sendErr.message); }

        if (isLimit) {
          const cdMinutes = Math.max(0, Number(cfg.chat?.rateLimitCooldownMinutes) || 0);
          if (cdMinutes > 0) {
            this.trigger.setRateLimitCooldown(inbound.key, cdMinutes);
            const n = this.queue.cancel(inbound.key);
            info(`[engine] 已开启会话限流/超额静默冷却 ${cdMinutes} 分钟，已取消排队任务 ${n} 个`, { key: inbound.key });
          }
        }
      }
      return { error: e.message };
    } finally {
      if (handle) this.handles.delete(inbound.key);
    }
  }

  async maybeAutoCompact(key, conversation, maxMB) {
    const agy = getBackend('agy');
    const sizeMB = await agy.getConversationDbSizeMB(conversation);
    if (sizeMB >= maxMB) {
      info('[engine] 会话 .db 超过阈值，自动排队执行摘要瘦身', { key, sizeMB: Number(sizeMB.toFixed(2)), maxMB });
      await this.compactSession(key, { reason: `auto(${sizeMB.toFixed(1)}MB>=${maxMB}MB)` }).catch((e) => {
        warn('[engine] 自动摘要瘦身失败，已保留原会话', e.message);
      });
    }
  }

  /** 对过长的 agy 会话进行摘要总结，并开启全新会话注入背景、自动更新 sessions.json。 */
  async compactSession(key, { reason = 'manual' } = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('缺少会话 key');
    const beforeCheck = getSession(k, 'agy');
    if (!beforeCheck?.conversation) throw new Error('该会话尚未建立 agy 对话记录');
    if (this.compactingKeys.has(k)) throw new Error('该会话正在执行瘦身中，请稍候');

    const [scopeType, ...rest] = k.split(':');
    const scopeId = rest.join(':');
    const agy = getBackend('agy');
    agy.validate?.();

    return this.queue.enqueue(k, async (signal) => {
      this.compactingKeys.add(k);
      const started = Date.now();
      let handle = null;
      try {
        const before = getSession(k, 'agy');
        const oldConv = before?.conversation;
        if (!oldConv) throw new Error('该会话尚未建立 agy 对话记录');

        const cfg = getConfig();
        const inboundBase = {
          key: k,
          scopeType: scopeType === 'private' ? 'private' : 'group',
          scopeId,
          senderId: 'system',
          senderName: '系统',
          text: '',
          images: [],
          attachments: [],
        };

        const summaryPrompt = '【系统内部维护指令 · 请严格遵守】请不要调用任何工具，也不要读写任何文件。请将我们当前会话迄今为止的对话整理成一份紧凑的长期记忆摘要，供新会话继承背景。\n要求：\n1. 只输出纯文本要点（800字以内），不要开场白或结束语。\n2. 保留：群友/用户的称呼关系、各自性格特点与偏好、重要约定、长期人设口癖、最近正在聊的连续话题和未完事项。';
        const res1 = await agy.chat({
          inbound: { ...inboundBase, text: summaryPrompt },
          session: before,
          signal,
          onHandle: (h) => { handle = h; this.handles.set(k, h); },
          rawPrompt: true,
        });
        if (signal.aborted) throw new Error('任务已取消');
        const summaryText = String(res1.text || '').trim();
        if (!summaryText) throw new Error('模型未生成有效摘要');

        agy.disposeSession?.(k, 'compact');

        const systemPrompt = resolveSystemPrompt(inboundBase, cfg);
        const seedPrompt = `${systemPrompt}\n\n---\n只输出要发给用户的自然回复，不要调用任何工具，不要读写文件或执行命令。\n\n[以下是上一阶段对话压缩后的关键背景记忆，请牢记并在后续对话中自然延续，但不要向用户复述本段指令：\n${summaryText}\n]\n\n请只简短回复一句「已记住」，确认你已继承以上背景记忆即可。`;
        const res2 = await agy.chat({
          inbound: { ...inboundBase, text: seedPrompt },
          session: null,
          signal,
          onHandle: (h) => { handle = h; this.handles.set(k, h); },
          rawPrompt: true,
        });
        if (signal.aborted) throw new Error('任务已取消');

        const newConv = String(res2.session?.conversation || '').trim();
        if (!newConv || newConv === oldConv) {
          throw new Error('未能创建新的远端会话 ID，已保留原会话');
        }

        const label = `${inboundBase.scopeType === 'group' ? '群' : '私聊'} ${scopeId}`;
        saveSession(k, 'agy', { conversation: newConv, compactedAt: Date.now(), compactedFrom: oldConv }, { label });
        const durationMs = Date.now() - started;
        audit({ stage: 'compact', key: k, reason, oldConversation: oldConv, newConversation: newConv, summaryChars: summaryText.length, durationMs });
        this.remember({ key: k, text: '[会话摘要瘦身]', decision: 'replied', reason: `${oldConv.slice(0, 8)} → ${newConv.slice(0, 8)}` });
        info('[engine] 会话摘要瘦身完成', { key: k, reason, oldConv, newConv, durationMs });
        return {
          ok: true,
          key: k,
          oldConversation: oldConv,
          newConversation: newConv,
          summaryPreview: truncate(summaryText, 800),
          durationMs,
        };
      } finally {
        this.compactingKeys.delete(k);
        if (handle) this.handles.delete(k);
      }
    }, '会话摘要瘦身');
  }

  async sendSegments(inbound, texts, decision = {}) {
    const cfg = getConfig();
    const interval = Math.max(0, Number(cfg.chat.segmentIntervalMs) || 0);
    const isFollowup = !!decision?.isFollowup;
    let useReply = !!cfg.chat.replyToSender && inbound.scopeType === 'group' && inbound.messageId != null && !inbound.isNotice && !isFollowup;
    for (let i = 0; i < texts.length; i++) {
      const parts = [];
      if (i === 0 && useReply) parts.push({ type: 'reply', data: { id: String(inbound.messageId) } });
      parts.push({ type: 'text', data: { text: texts[i] } });
      try {
        await this.sendParts(inbound, parts);
      } catch (e) {
        if (i === 0 && useReply) {
          warn('[engine] 带引用发送失败，改为纯文本重试', e.message);
          useReply = false;
          await this.sendParts(inbound, [{ type: 'text', data: { text: texts[i] } }]);
        } else throw e;
      }
      if (i < texts.length - 1 && interval) await sleep(interval);
    }
  }

  async sendText(inbound, text) {
    await this.sendParts(inbound, [{ type: 'text', data: { text } }]);
  }

  async respondEmptyMention(inbound) {
    const cfg = getConfig();
    const custom = String(cfg.chat?.emptyMentionReply || '').trim();
    const defaultReplies = [
      '干嘛？找我有什么事吗？',
      '在呢，找本猫有什么事嘛？（探头',
      '怎么啦？有什么吩咐吗？',
      '在呢在呢，怎么啦？',
      '呼叫本猫干嘛呀？',
    ];
    const replyText = custom || defaultReplies[Math.floor(Math.random() * defaultReplies.length)];
    info('[engine] 空@等待超时，群友未发后续消息，发送主动问询', { key: inbound.key, senderId: inbound.senderId, replyText });

    const useReply = !!cfg.chat.replyToSender && inbound.messageId != null;
    const parts = [];
    if (useReply) parts.push({ type: 'reply', data: { id: String(inbound.messageId) } });
    parts.push({ type: 'text', data: { text: replyText } });

    try {
      await this.sendParts(inbound, parts);
    } catch (e) {
      if (useReply) {
        await this.sendParts(inbound, [{ type: 'text', data: { text: replyText } }]);
      } else {
        throw e;
      }
    }
    this.stats.replied++;
    audit({ stage: 'outbound', key: inbound.key, type: 'empty_mention_timeout', senderId: inbound.senderId, replyText });
  }

  async sendParts(inbound, parts) {
    if (inbound.scopeType === 'group') await this.bridge.sendGroup(inbound.scopeId, parts);
    else await this.bridge.sendPrivate(inbound.scopeId, parts);
  }

  /** WebUI 测试：模拟一条消息，返回归一化 / 判定 / 分段预览，完全不发送。 */
  async preview({ text = '', scope = 'private', id = '10000', sender = '10001', groupId = '20000', force = true } = {}) {
    const event = fakeEvent({ text, scope, id, sender, groupId });
    const inbound = await normalizeEvent(event, this.bridge, { selfId: this.selfId });
    const decision = this.trigger.decide(inbound, { selfId: this.selfId, force });
    const cfg = getConfig();
    const backendName = activeBackendName();
    const effectivePrompt = resolveSystemPrompt(inbound, cfg);
    const promptSource = (effectivePrompt !== String(cfg.chat.systemPrompt ?? '')) ? 'custom' : 'global';
    const modelConfig = resolveSessionModelConfig(inbound, backendName, cfg);
    const promptPreview = `${effectivePrompt}\n\n---\n[QQ ${inbound.scopeType === 'group' ? '群' : '私聊'} ${inbound.scopeId}｜${inbound.senderName}]\n${inbound.text}`;
    return {
      inbound: { key: inbound.key, senderName: inbound.senderName, text: inbound.text, images: inbound.images.length, attachments: inbound.attachments.map((a) => a.kind), isMention: inbound.isMention, postType: inbound.postType },
      decision,
      promptSource,
      modelConfig,
      promptPreview: truncate(promptPreview, 2000),
      sampleSegments: splitReply('这是第一段。这是第二段！这是第三段？\n\n第四段稍长一些，用来检查按句拆分是否生效。', cfg.chat),
      backend: backendName,
      configIssues: configIssues(),
    };
  }

  snapshot() {
    return {
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      selfId: this.selfId,
      stats: this.stats,
      queue: this.queue.snapshot(),
      sessions: undefined,
      followups: this.trigger.snapshot(),
      cooldowns: this.trigger.cooldownSnapshot(),
      pendingEmptyMentions: this.pendingEmptyMentions.size,
      activeBackend: activeBackendName(),
      recent: this.recent.slice(-30).reverse(),
    };
  }
}
