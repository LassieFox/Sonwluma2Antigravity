import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { resolveDataPath } from './config.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function safeJson(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

export function truncate(text, max) {
  const s = String(text ?? '');
  const n = Math.max(0, Number(max) || 0);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function guessMime(filePath = '', url = '') {
  const clean = String(filePath || url || '').split(/[?#]/)[0].toLowerCase();
  const ext = path.extname(clean);
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.heic': 'image/heic', '.svg': 'image/svg+xml',
    '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
    '.csv': 'text/csv', '.log': 'text/plain', '.xml': 'application/xml',
    '.yml': 'text/yaml', '.yaml': 'text/yaml', '.ini': 'text/plain', '.py': 'text/x-python',
    '.js': 'text/javascript', '.ts': 'text/typescript', '.html': 'text/html',
  };
  return map[ext] || '';
}

/** 从网络取字节，带体积上限与超时，避免一张大图把进程撑爆。 */
export async function fetchBuffer(url, { maxBytes = 8 * 1024 * 1024, timeoutMs = 20000, headers = {} } = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(Number(timeoutMs) || 20000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) throw new Error(`文件过大 ${declared} > ${maxBytes}`);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* noop */ } throw new Error(`文件过大 > ${maxBytes}`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 把 OneBot 的 file 字段（url / base64:// / 本地路径 / file://）解析成字节。 */
export async function resolveFile(file, { maxBytes, timeoutMs } = {}) {
  const raw = String(file || '').trim();
  if (!raw) return null;
  if (raw.startsWith('base64://')) return Buffer.from(raw.slice(9), 'base64');
  if (/^data:[^;]+;base64,/i.test(raw)) return Buffer.from(raw.slice(raw.indexOf(',') + 1), 'base64');
  if (/^https?:\/\//i.test(raw)) return fetchBuffer(raw, { maxBytes, timeoutMs });
  if (raw.startsWith('file://')) {
    try {
      const p = fileURLToPath(raw);
      if (maxBytes && fs.existsSync(p) && fs.statSync(p).size > maxBytes) throw new Error(`文件过大 > ${maxBytes}`);
      return fs.readFileSync(p);
    } catch (e) {
      return null;
    }
  }
  if (fs.existsSync(raw)) {
    const stat = fs.statSync(raw);
    if (!stat.isFile()) return null;
    if (maxBytes && stat.size > maxBytes) throw new Error(`文件过大 ${stat.size} > ${maxBytes}`);
    return fs.readFileSync(raw);
  }
  return null;
}

/** 把收到的媒体落盘，返回绝对路径；失败不影响主流程。 */
export function saveInbox(bytes, hintName, cfg) {
  const dir = resolveDataPath(cfg?.inboxDir, 'inbox');
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(String(hintName || '').split(/[?#]/)[0]).slice(0, 10) || '.bin';
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext.replace(/[^.\w-]/g, '')}`;
  const target = path.join(dir, name);
  fs.writeFileSync(target, bytes);
  return target;
}

/** 解析形如 `python asr.py --in {file}` 的命令模板，{file} 作为独立参数替换。 */
function tokenize(template) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(template)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function runCommandTemplate(template, filePath, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const tokens = tokenize(String(template || ''));
    if (!tokens.length) return reject(new Error('命令模板为空'));
    const args = tokens.slice(1).map((t) => (t === '{file}' ? filePath : t));
    execFile(tokens[0], args, { timeout: Number(timeoutMs) || 60000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}${stderr ? ` | ${String(stderr).slice(0, 200)}` : ''}`));
      resolve(String(stdout || '').trim());
    });
  });
}

/** 判定是否为模型 Quota / Rate-limit / 限流错误 */
export function isRateLimitError(e) {
  if (!e) return false;
  if (e.status === 429) return true;
  const msg = String(e.message || e?.error?.message || e || '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('rate-limit') ||
    msg.includes('rate limit') ||
    msg.includes('too_many_requests') ||
    msg.includes('resource_exhausted') ||
    msg.includes('exceeded your current quota') ||
    msg.includes('usage limit') ||
    msg.includes('free tier limit') ||
    msg.includes('capacity reached')
  );
}

/** 生成带前缀的短 ID，日志与任务追踪用。 */
export function shortId(prefix = '') {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
