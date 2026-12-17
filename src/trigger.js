import { getConfig } from './config.js';

const skip = (reason) => ({ action: 'skip', reason });

function parseIdList(raw) {
  return (Array.isArray(raw) ? raw : [raw ?? ''])
    .flatMap((x) => String(x).split(/[,，\s]+/))
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 触发判定 + 「点名后接着听几句」状态，全部只读配置、不产生副作用。 */
export class Trigger {
  constructor() {
    this.followup = new Map();
    this.cooldowns = new Map();
  }

  followupKey(inbound) {
    if (inbound && typeof inbound === 'object' && inbound.scopeType === 'group' && inbound.senderId) {
      return `${inbound.key}:${inbound.senderId}`;
    }
    return typeof inbound === 'string' ? inbound : inbound?.key || '';
  }

  setRateLimitCooldown(key, minutes) {
    const m = Math.max(0, Number(minutes) || 0);
    if (!m || !key) return;
    this.cooldowns.set(String(key), Date.now() + m * 60 * 1000);
  }

  isRateLimited(key) {
    const k = String(key || '');
    const until = this.cooldowns.get(k);
    if (!until) return false;
    if (until <= Date.now()) {
      this.cooldowns.delete(k);
      return false;
    }
    return true;
  }

  getRateLimitRemaining(key) {
    const until = this.cooldowns.get(String(key || ''));
    if (!until || until <= Date.now()) return 0;
    return Math.ceil((until - Date.now()) / 1000);
  }

  clearRateLimitCooldown(key) {
    this.cooldowns.delete(String(key || ''));
  }

  /** 群内被明确点名后，开一个短窗口，窗口内该用户的后续 N 条消息无需再次点名。 */
  markTriggered(inbound) {
    const s = getConfig().security || {};
    if (inbound.scopeType !== 'group') return;
    const count = Math.max(0, Number(s.followupCount) || 0);
    const seconds = Math.max(0, Number(s.followupSeconds) || 0);
    if (!count || !seconds) return;
    this.followup.set(this.followupKey(inbound), { left: count, until: Date.now() + seconds * 1000, senderId: inbound.senderId });
  }

  /** 允许指定 QQ 在群内点名机器人时同时 @ 其他群友，为其代开接听窗口（忽略 @全体成员）。 */
  delegateFollowup(inbound) {
    const s = getConfig().security || {};
    if (inbound?.scopeType !== 'group') return [];
    const targets = Array.isArray(inbound.mentionedUserIds) ? inbound.mentionedUserIds : [];
    if (!targets.length) return [];
    const count = Math.max(0, Number(s.followupCount) || 0);
    const seconds = Math.max(0, Number(s.followupSeconds) || 0);
    if (!count || !seconds) return [];

    const allowedSenders = parseIdList(s.delegateFollowupUsers);
    const senderId = String(inbound.senderId || '').trim();
    if (!allowedSenders.length || (!allowedSenders.includes('*') && !allowedSenders.includes(senderId))) {
      return [];
    }

    const until = Date.now() + seconds * 1000;
    const delegatedTo = [];
    for (const rawTarget of targets) {
      const targetId = String(rawTarget || '').trim();
      if (!targetId || targetId === 'all' || targetId === senderId) continue;
      this.followup.set(`${inbound.key}:${targetId}`, {
        left: count,
        until,
        senderId: targetId,
        delegatedBy: senderId,
      });
      delegatedTo.push(targetId);
    }
    return delegatedTo;
  }

  clearFollowup(key) {
    this.followup.delete(key);
    for (const k of this.followup.keys()) {
      if (k.startsWith(`${key}:`)) this.followup.delete(k);
    }
  }

  followupActive(inbound) {
    const k = this.followupKey(inbound);
    const f = this.followup.get(k);
    if (!f) return false;
    if (f.until <= Date.now() || f.left <= 0) { this.followup.delete(k); return false; }
    return true;
  }

  decide(inbound, { selfId = '', force = false } = {}) {
    const s = getConfig().security || {};
    if (force) return { action: 'chat', reason: 'WebUI 手动测试（强制触发）' };
    if (!s.masterSwitch) return skip('总开关未开启');

    const text = String(inbound.text || '').trim();
    const cancels = (s.cancelKeywords || []).map(String).filter(Boolean);
    if (cancels.some((k) => text === k || text.startsWith(`${k} `) || text.startsWith(`${k}\n`))) {
      return { action: 'cancel', reason: '命中取消指令' };
    }
    if (selfId && inbound.senderId && inbound.senderId === String(selfId)) return skip('机器人自己的消息');

    const isGroup = inbound.scopeType === 'group';
    // 白名单开关：勾选时白名单生效；未勾选时白名单未生效（已禁用该类型消息）
    const whitelistEnabled = isGroup
      ? (s.allowedGroupsEnabled !== false)
      : (s.allowedUsersEnabled !== false);
    if (!whitelistEnabled) {
      return skip(isGroup ? '群白名单未开启（已禁用群消息）' : '私聊白名单未开启（已禁用私聊）');
    }
    const rawAllowed = isGroup ? (s.allowedGroups || []) : (s.allowedUsers || []);
    const allowed = rawAllowed.flatMap((x) => String(x).split(/[,，\s]+/)).map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes('*') && !allowed.includes(inbound.scopeId)) return skip('不在白名单内');

    // 限流/超额静默期检查：若该会话处于静默冷却期，忽略消息防刷屏
    if (this.isRateLimited(inbound.key)) {
      const leftSec = this.getRateLimitRemaining(inbound.key);
      const leftMin = Math.ceil(leftSec / 60);
      return skip(`处于限流/超额静默期（剩余约 ${leftMin} 分钟）`);
    }

    if (inbound.isNotice) {
      if (s.allowNoticeEvents === false) return skip('通知事件已被关闭');
      if (text.includes('input_status') || text.includes('正在输入')) return skip('忽略正在输入事件');
      // 戳一戳互动：仅当被戳对象是机器人自身时响应并接听，避免群友互戳时插话打扰
      if (inbound.isPoke) {
        if (inbound.isPokeBot) {
          this.markTriggered(inbound);
          return { action: 'chat', reason: '机器人被戳一戳（点名交互）', isFollowup: false };
        }
        return skip('群友互戳通知，非针对机器人，已忽略');
      }
      return skip('非交互类通知，已忽略');
    }

    const isEmpty = !text && !inbound.images.length;
    if (isEmpty) {
      // 群内明确 @ 机器人但没有发正文：开启接听窗口并等待后续消息，超时无后续则主动问询
      if (inbound.scopeType === 'group' && inbound.isMention) {
        this.markTriggered(inbound);
        return { action: 'wait_empty_mention', reason: '群内仅 @ 机器人无正文，开启接听并等待后续消息' };
      }
      return skip('消息内容为空');
    }

    const prefix = String(s.commandPrefix || '');
    if (prefix && !inbound.isCommand) return skip(`缺少指令前缀 ${prefix}`);

    if (inbound.scopeType === 'group' && s.groupRequireMention) {
      const keywords = (s.mentionKeywords || []).flatMap((x) => String(x).split(/[,，\s]+/)).map((s) => s.trim()).filter(Boolean);
      const keywordHit = keywords.some((k) => text.includes(k));
      const fKey = this.followupKey(inbound);
      const active = this.followupActive(inbound);
      if (!inbound.isMention && !keywordHit && !inbound.isCommand && !active) {
        return skip('群内未 @ 机器人、未命中点名关键词、也不在接听窗口内');
      }
      if (active && !inbound.isMention && !keywordHit && !inbound.isCommand) {
        const f = this.followup.get(fKey);
        f.left -= 1;
        return { action: 'chat', reason: `点名后接听窗口内（剩余 ${f.left} 条）`, isFollowup: true };
      }
      let delegatedTo = [];
      if (inbound.isMention || keywordHit || inbound.isCommand) {
        this.markTriggered(inbound);
        delegatedTo = this.delegateFollowup(inbound);
      }
      const baseReason = inbound.isReplyToBot
        ? '引用回复机器人的消息'
        : inbound.isMention
        ? '群内 @ 机器人'
        : keywordHit
        ? '命中点名关键词'
        : '指令前缀';
      const triggerReason = delegatedTo.length
        ? `${baseReason}（已代开接听：${delegatedTo.join(', ')}）`
        : baseReason;
      return { action: 'chat', reason: triggerReason, isFollowup: false, delegatedTo };
    }

    return { action: 'chat', reason: inbound.scopeType === 'group' ? '群消息（未启用点名限制）' : '私聊消息', isFollowup: false };
  }

  snapshot() {
    const now = Date.now();
    return [...this.followup.entries()].map(([key, f]) => ({
      key,
      left: f.left,
      secondsLeft: Math.max(0, Math.round((f.until - now) / 1000)),
      delegatedBy: f.delegatedBy || '',
    }));
  }

  cooldownSnapshot() {
    const now = Date.now();
    return [...this.cooldowns.entries()]
      .filter(([_, until]) => until > now)
      .map(([key, until]) => ({ key, secondsLeft: Math.max(0, Math.round((until - now) / 1000)) }));
  }
}
