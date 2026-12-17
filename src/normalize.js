import path from 'node:path';
import { getConfig } from './config.js';
import { warn } from './logger.js';
import { guessMime, resolveFile, saveInbox, runCommandTemplate, truncate } from './util.js';

const TEXT_EXT = new Set(['.txt', '.md', '.json', '.csv', '.log', '.xml', '.yml', '.yaml', '.ini', '.py', '.js', '.ts', '.html', '.css', '.sql', '.toml', '.env']);

function parseCq(raw) {
  const out = [];
  const re = /\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]*))?\]/g;
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > last) out.push({ type: 'text', data: { text: raw.slice(last, m.index) } });
    const data = {};
    for (const pair of String(m[2] || '').split(',')) {
      const i = pair.indexOf('=');
      if (i > 0) data[pair.slice(0, i)] = pair.slice(i + 1).replace(/&amp;/g, '&').replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']');
    }
    out.push({ type: m[1], data });
    last = re.lastIndex;
  }
  if (last < raw.length) out.push({ type: 'text', data: { text: raw.slice(last) } });
  return out;
}

function asSegments(message, rawMessage) {
  if (Array.isArray(message)) return message;
  if (typeof message === 'string' && message.trim()) return parseCq(message);
  if (typeof rawMessage === 'string' && rawMessage.trim()) return parseCq(rawMessage);
  return [];
}

function segData(seg) {
  return seg && typeof seg === 'object' ? (seg.data || {}) : {};
}

/** 合并转发节点里的纯文本展开（不再处理媒体，避免递归放大）。 */
function plainFromMessage(message, depth) {
  const segs = asSegments(message, null);
  const parts = [];
  for (const seg of segs) {
    const d = segData(seg);
    switch (seg.type) {
      case 'text': parts.push(String(d.text ?? '')); break;
      case 'at': parts.push(`@${d.qq || d.id || ''}`); break;
      case 'face': parts.push('[表情]'); break;
      case 'image': parts.push('[图片]'); break;
      case 'record': parts.push('[语音]'); break;
      case 'video': parts.push('[视频]'); break;
      case 'file': parts.push(`[文件 ${d.file || d.name || ''}]`); break;
      case 'reply': parts.push('[引用消息]'); break;
      case 'forward': parts.push(depth > 0 ? `[合并转发 ${d.id || ''}]` : '[嵌套合并转发]'); break;
      case 'json': case 'xml': parts.push('[卡片]'); break;
      default: parts.push(`[${seg.type || '未知'}]`);
    }
  }
  return parts.join('').trim();
}

function pickForwardNodes(payload) {
  const d = payload?.data ?? payload;
  const candidates = [d?.messages, d?.message, d?.nodes, d?.content, Array.isArray(d) ? d : null];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return [];
}

async function expandForward(bridge, id, depth, cfg) {
  if (!id || depth <= 0 || !bridge || !getConfig().onebot.httpBaseUrl) return `[合并转发 ${id || ''}]`;
  let payload;
  try { payload = await bridge.getForwardMsg(id); } catch (e) {
    warn('[normalize] 读取合并转发失败', e.message);
    return `[合并转发 ${id}（读取失败）]`;
  }
  const nodes = pickForwardNodes(payload);
  if (!nodes.length) return `[合并转发 ${id}（无内容）]`;
  const lines = [];
  for (const node of nodes.slice(0, 100)) {
    const nd = node?.data && typeof node.data === 'object' && !Array.isArray(node.data) ? node.data : (node || {});
    const name = nd.name || nd.nickname || node?.sender?.nickname || nd.uin || node?.sender?.user_id || '某人';
    const content = nd.content ?? nd.message ?? node?.message ?? node?.content;
    let text = '';
    if (Array.isArray(content) && content.length && content[0]?.type === 'node') {
      text = `[嵌套合并转发 ${content.length} 条]`;
    } else {
      text = plainFromMessage(content, depth - 1);
    }
    lines.push(`${name}：${text || '[空]'}`);
  }
  return `【合并转发，共 ${nodes.length} 条】\n${lines.join('\n')}`;
}

function noticeText(event, { selfId = '' } = {}) {
  const t = event.notice_type || '';
  const sub = event.sub_type || '';
  const who = event.user_id ? String(event.user_id) : '某人';
  const g = event.group_id ? `在群 ${event.group_id}` : '';
  if ((t === 'notify' && sub === 'poke') || t === 'poke') {
    const targetId = String(event.target_id || '');
    if (selfId && targetId === String(selfId)) {
      return `[通知] ${who} ${g} 戳了戳你（机器人）`;
    }
    const target = targetId ? `（对象 ${targetId}）` : '';
    return `[通知] ${who} ${g} 戳了戳${target}`;
  }
  const map = {
    group_increase: `[通知] 新成员 ${who} 加入群 ${event.group_id ?? ''}（${sub || '主动加群'}）`,
    group_decrease: `[通知] 成员 ${who} 离开群 ${event.group_id ?? ''}（${sub || '主动退群'}）`,
    group_recall: `[通知] ${who} ${g} 撤回了一条消息（id=${event.message_id ?? ''}）`,
    friend_recall: `[通知] ${who} 撤回了一条消息（id=${event.message_id ?? ''}）`,
    group_admin: `[通知] ${who} ${g} 管理员状态变更：${sub || ''}`,
    group_ban: `[通知] ${who} ${g} 禁言变更：${sub || ''}，时长 ${event.duration ?? 0} 秒`,
    friend_add: `[通知] 新增好友 ${who}`,
    group_upload: `[通知] ${who} ${g} 上传了文件 ${event.file?.name || ''}`,
    group_card: `[通知] ${who} ${g} 群名片变更为 ${event.card_new || ''}`,
    essence: `[通知] ${g} 精华消息变更：${sub || ''}`,
    notify: `[通知] ${who} ${g} 触发了 ${sub || '通知'} 事件`,
  };
  return map[t] || `[通知] ${who} ${g} 触发了 ${t || '未知'} 事件（${sub}）`;
}

function describeFile(name, bytes, cfg) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const size = bytes.length < 1024 ? `${bytes.length} B` : `${(bytes.length / 1024).toFixed(1)} KB`;
  let snippet = '';
  if (TEXT_EXT.has(ext) && bytes.length <= 512 * 1024) {
    try {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      snippet = `\n内容摘录：\n${truncate(text, Number(cfg.textSnippetChars) || 2000)}`;
    } catch { /* noop */ }
  }
  return `[文件：${name || '未命名'}，${size}${ext ? `，类型 ${ext}` : ''}]${snippet}`;
}

/**
 * 把任意 OneBot 事件归一化成统一入站对象。
 * 任何单个消息段出错都只降级为文字占位，不抛到主流程。
 */
export async function normalizeEvent(event, bridge, context = {}) {
  const cfg = getConfig();
  const media = cfg.media || {};
  const maxImage = (Number(media.maxImageMB) || 5) * 1024 * 1024;
  const maxFile = (Number(media.maxFileMB) || 20) * 1024 * 1024;
  const postType = event.post_type;
  const isGroup = event.message_type === 'group' || (postType === 'notice' && event.group_id != null);
  const scopeType = isGroup ? 'group' : 'private';
  const scopeId = String(isGroup ? (event.group_id ?? '') : (event.user_id ?? ''));
  const senderId = String(event.user_id ?? event.sender?.user_id ?? '');
  const selfId = String(context.selfId || event.self_id || '');

  const out = {
    key: `${scopeType}:${scopeId}`,
    scopeType,
    scopeId,
    senderId,
    senderName: String(event.sender?.nickname || event.sender?.card || senderId || '某人'),
    messageId: event.message_id ?? null,
    time: Number(event.time || Math.floor(Date.now() / 1000)),
    postType,
    isNotice: postType !== 'message',
    isMention: false,
    isCommand: false,
    prefixStripped: false,
    mentionedUserIds: [],
    text: '',
    images: [],
    attachments: [],
    fromPoll: !!event.__fromPoll,
  };

  if (out.isNotice) {
    const isPoke = (event.notice_type === 'notify' && event.sub_type === 'poke') || event.notice_type === 'poke';
    const targetId = String(event.target_id || '');
    if (isPoke) {
      out.isPoke = true;
      out.targetId = targetId;
      if (selfId && targetId && targetId === selfId) {
        out.isPokeBot = true;
        out.isMention = true;
      }
    }
    out.text = noticeText(event, { selfId });
    return out;
  }

  const segs = asSegments(event.message, event.raw_message);
  const parts = [];
  let imageCount = 0;
  const maxImages = Math.max(0, Number(media.maxImagesPerMessage) || 4);

  for (const seg of segs) {
    const type = String(seg?.type || '');
    const d = segData(seg);
    try {
      switch (type) {
        case 'text': {
          parts.push(String(d.text ?? ''));
          break;
        }
        case 'at': {
          const qq = String(d.qq ?? d.id ?? '');
          parts.push(`@${qq === 'all' ? '全体成员' : qq}`);
          if (qq && qq !== 'all') {
            if (selfId && qq === selfId) out.isMention = true;
            else if (!out.mentionedUserIds.includes(qq)) out.mentionedUserIds.push(qq);
          }
          break;
        }
        case 'reply': {
          const replyId = String(d.id ?? '');
          parts.push(`[引用消息 ${replyId}]`);
          if (isGroup && replyId) {
            let isBotMsg = !!bridge?.selfIds?.has?.(replyId);
            if (!isBotMsg && selfId && bridge?.getMsg) {
              try {
                const quoted = await bridge.getMsg(replyId);
                const sender = String(quoted?.sender?.user_id ?? quoted?.user_id ?? '');
                if (sender && sender === selfId) {
                  isBotMsg = true;
                  bridge.selfIds?.add?.(replyId);
                }
              } catch { /* noop */ }
            }
            if (isBotMsg) {
              out.isMention = true;
              out.isReplyToBot = true;
            }
          }
          break;
        }
        case 'face': parts.push('[表情]'); break;
        case 'image': {
          const label = `[图片${imageCount + 1}]`;
          parts.push(label);
          const file = d.url || d.file || d.path || '';
          const bytes = await resolveFile(file, { maxBytes: maxImage, timeoutMs: 20000 });
          if (!bytes || !bytes.length) {
            parts.push('（图片无法读取）');
            break;
          }
          const mime = guessMime(d.file, d.url) || 'image/png';
          const saved = saveInbox(bytes, d.file || d.url || 'image.png', media);
          out.attachments.push({ kind: 'image', path: saved, bytes: bytes.length, mime });
          if (media.ocrCommand) {
            try {
              const ocr = await runCommandTemplate(media.ocrCommand, saved, media.ocrTimeoutMs);
              if (ocr) parts.push(`（图片文字识别：${truncate(ocr, 1500)}）`);
            } catch (e) { parts.push(`（图片 OCR 失败：${e.message}）`); }
          }
          if (cfg.backends?.active === 'cloud' && cfg.backends.cloud?.sendImages && imageCount < maxImages) {
            out.images.push({ type: 'image', data: bytes.toString('base64'), mime_type: mime });
          }
          imageCount++;
          break;
        }
        case 'record': {
          parts.push('[语音]');
          const file = d.url || d.file || d.path || '';
          const bytes = await resolveFile(file, { maxBytes: maxFile, timeoutMs: 20000 });
          if (!bytes || !bytes.length) { parts.push('（语音无法读取）'); break; }
          const saved = saveInbox(bytes, d.file || 'voice', media);
          out.attachments.push({ kind: 'record', path: saved, bytes: bytes.length });
          if (media.asrCommand) {
            try {
              const asr = await runCommandTemplate(media.asrCommand, saved, media.asrTimeoutMs);
              parts.push(`（语音转写：${truncate(asr, 3000) || '无内容'}）`);
            } catch (e) { parts.push(`（语音转写失败：${e.message}）`); }
          } else {
            parts.push('（未配置 ASR，语音内容不可读）');
          }
          break;
        }
        case 'video': parts.push('[视频]'); break;
        case 'file': {
          const file = d.url || d.file || d.path || '';
          const name = String(d.name || d.file_name || path.basename(String(file).split(/[?#]/)[0]) || '未命名文件');
          const bytes = await resolveFile(file, { maxBytes: maxFile, timeoutMs: 30000 });
          if (!bytes || !bytes.length) { parts.push(`[文件：${name}（无法读取）]`); break; }
          const saved = saveInbox(bytes, name, media);
          out.attachments.push({ kind: 'file', path: saved, bytes: bytes.length, name });
          parts.push(describeFile(name, bytes, media));
          break;
        }
        case 'forward': {
          parts.push(await expandForward(bridge, d.id || d.message_id, Number(media.forwardDepth) || 2, media));
          break;
        }
        case 'json': case 'xml': {
          let brief = '';
          try {
            const j = typeof d.data === 'string' ? JSON.parse(d.data) : d.data;
            brief = j?.prompt || j?.desc || j?.title || '';
          } catch { /* noop */ }
          parts.push(`[卡片消息${brief ? `：${truncate(brief, 120)}` : ''}]`);
          break;
        }
        case 'poke': parts.push('[戳一戳]'); break;
        default: parts.push(`[${type || '未知消息段'}]`);
      }
    } catch (e) {
      warn('[normalize] 消息段处理降级', { type, error: e.message });
      parts.push(`[${type} 处理失败：${e.message}]`);
    }
  }

  let text = parts.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (selfId) {
    text = text.replace(new RegExp(`^@${selfId}\\s*`), '').trim();
  } else if (out.isMention) {
    text = text.replace(/^@\S+\s*/, '').trim();
  }
  const prefix = String(cfg.security?.commandPrefix || '');
  if (prefix && text.startsWith(prefix)) {
    text = text.slice(prefix.length).trim();
    out.prefixStripped = true;
    out.isCommand = true;
  }
  const maxChars = Number(cfg.chat?.maxInputChars) || 8000;
  out.text = truncate(text, maxChars);
  return out;
}

/** 供 WebUI 测试用的伪事件。 */
export function fakeEvent({ text = '', scope = 'private', id = '10000', sender = '10001', groupId = '20000' } = {}) {
  const isGroup = scope === 'group';
  return {
    post_type: 'message',
    message_type: isGroup ? 'group' : 'private',
    sub_type: isGroup ? 'normal' : 'friend',
    message_id: Date.now(),
    user_id: Number(isGroup ? sender : id),
    group_id: isGroup ? Number(groupId) : undefined,
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(sender), nickname: '测试用户' },
    __test: true,
  };
}
