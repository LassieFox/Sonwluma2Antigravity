/** 把模型终态回复按句子拆成 <= maxSegments 段，段间不等长但尽量均衡。 */

const SENTENCE_END = /([。！？!?；;…]+|\n{2,})/;

function hardChunks(text, maxChars) {
  const out = [];
  let rest = String(text || '').replace(/\r\n/g, '\n').trim();
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n', maxChars);
    if (cut < maxChars * 0.4) cut = rest.lastIndexOf(' ', maxChars);
    if (cut < maxChars * 0.4) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.trim()) out.push(rest.trim());
  return out.filter(Boolean);
}

function sentences(text, maxChars) {
  const pieces = [];
  for (const para of String(text || '').split(/\n{2,}/)) {
    const clean = para.replace(/\r/g, '').trim();
    if (!clean) continue;
    const parts = clean.split(SENTENCE_END);
    let buf = '';
    for (let i = 0; i < parts.length; i += 2) {
      const body = parts[i] || '';
      const end = parts[i + 1] || '';
      buf += body + (end.trim() === '' ? '' : end);
      if (end && /[。！？!?；;…]/.test(end)) {
        if (buf.trim()) pieces.push(buf.trim());
        buf = '';
      }
    }
    if (buf.trim()) pieces.push(buf.trim());
  }
  const out = [];
  for (const p of pieces) {
    if (p.length <= maxChars) out.push(p);
    else out.push(...hardChunks(p, maxChars));
  }
  return out.filter(Boolean);
}

/** 把 n 个句子贪心合并到至多 limit 段，尽量让每段长度接近。 */
function pack(chunks, limit) {
  if (chunks.length <= limit) return chunks;
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const target = Math.max(1, Math.ceil(total / limit));
  const out = [];
  let cur = '';
  for (const c of chunks) {
    if (cur && cur.length + c.length + 1 > target && out.length < limit - 1) {
      out.push(cur);
      cur = c;
    } else {
      cur = cur ? `${cur}\n${c}` : c;
    }
  }
  if (cur) out.push(cur);
  // 极端情况下仍超限，直接合并尾部
  while (out.length > limit) {
    const last = out.pop();
    out[out.length - 1] = `${out[out.length - 1]}\n${last}`;
  }
  return out;
}

export function splitReply(text, cfg = {}) {
  const limit = Math.max(1, Math.min(20, Number(cfg.maxSegments) || 6));
  const maxChars = Math.max(120, Math.min(4000, Number(cfg.segmentChars) || 600));
  const raw = String(text ?? '').trim();
  if (!raw) return ['（模型没有返回内容）'];
  const chunks = sentences(raw, maxChars);
  const packed = pack(chunks, limit);
  return packed.length ? packed : [truncateFallback(raw, maxChars)];
}

function truncateFallback(raw, maxChars) {
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw;
}

/** OneBot v11 文本段 */
export function textSegments(list) {
  return list.map((t) => ({ type: 'text', data: { text: t } }));
}
