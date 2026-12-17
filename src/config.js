import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT_DIR = ROOT;
export const CONFIG_DIR = path.join(ROOT, 'config');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const EXAMPLE_FILE = path.join(CONFIG_DIR, 'config.example.json');

const listeners = new Set();
let current = null;

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.copyFileSync(EXAMPLE_FILE, CONFIG_FILE);
    console.log('[config] 已生成 config/config.json，请先填写留空项');
  }
  let raw;
  try {
    raw = readJson(CONFIG_FILE);
  } catch (error) {
    console.error('[config] config.json 解析失败，回退到模板：', error.message);
    raw = readJson(EXAMPLE_FILE);
  }
  current = deepMerge(readJson(EXAMPLE_FILE), raw);
  return current;
}

export function getConfig() {
  if (!current) loadConfig();
  return current;
}

/** 返回尚未填写、会导致功能不可用的配置项清单（不阻止启动）。 */
export function configIssues() {
  const c = getConfig();
  const out = [];
  if (!c.onebot.httpBaseUrl) out.push('onebot.httpBaseUrl（SnowLuma OneBot HTTP 地址，如 http://127.0.0.1:3000）');
  if (!c.onebot.reverseWs.accessToken && !c.onebot.accessToken) out.push('onebot.reverseWs.accessToken（与 SnowLuma wsClients 相同的令牌）');
  if (c.backends.active === 'cloud' && !c.backends.cloud.apiKey) out.push('backends.cloud.apiKey（GEMINI_API_KEY）');
  if (c.backends.active === 'agy' && c.backends.agy.mode === 'http' && !c.backends.agy.http.url) out.push('backends.agy.http.url（Ubuntu 包装服务地址）');
  if (c.backends.active === 'agy' && c.backends.agy.mode === 'ssh' && !c.backends.agy.ssh.host) out.push('backends.agy.ssh.host');
  if (c.security.masterSwitch && (!c.security.allowedUsers.length && !c.security.allowedGroups.length) && c.security.allowedUsersEnabled !== false && c.security.allowedGroupsEnabled !== false) {
    out.push('security.allowedUsers / allowedGroups（总开关已开但白名单为空，所有消息会被拒绝）');
  }
  return out;
}

export function updateConfig(patch) {
  const next = deepMerge(getConfig(), patch);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
  current = next;
  for (const fn of listeners) {
    try { fn(next); } catch (error) { console.error('[config] 变更回调出错：', error.message); }
  }
  return next;
}

export function onConfigChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 把配置里的相对路径解析成绝对路径，默认落在项目 data/ 下。 */
export function resolveDataPath(value, fallback) {
  const c = getConfig();
  const base = c.logging.dir ? path.resolve(c.logging.dir) : path.join(ROOT, 'data');
  if (!value) return path.join(base, fallback);
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

const VALID_EFFORTS = new Set(['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function findSessionOverride(target, cfg = getConfig()) {
  if (!target) return null;
  let scopeType = String(target.scopeType || target.scope || '').trim();
  let scopeId = String(target.scopeId ?? target.id ?? '').trim();
  if ((!scopeType || !scopeId) && typeof target.key === 'string' && target.key.includes(':')) {
    const [kType, ...rest] = target.key.split(':');
    if (!scopeType) scopeType = kType.trim();
    if (!scopeId) scopeId = rest.join(':').trim();
  }
  if (!scopeType || !scopeId) return null;

  const list = Array.isArray(cfg?.chat?.sessionPrompts) ? cfg.chat.sessionPrompts : [];
  let matched = null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let itemScope = String(item.scope || item.scopeType || '').trim();
    let itemId = String(item.id ?? item.scopeId ?? '').trim();
    if (itemId.includes(':')) {
      const [pType, ...pRest] = itemId.split(':');
      if (pType === 'group' || pType === 'private') {
        itemScope = pType;
        itemId = pRest.join(':').trim();
      }
    }
    if (!itemId) continue;
    if (itemScope === scopeType && itemId === scopeId) {
      matched = {
        prompt: String(item.prompt ?? '').trim(),
        model: String(item.model ?? '').trim(),
        effort: String(item.effort ?? '').trim().toLowerCase(),
        note: String(item.note ?? '').trim(),
      };
    }
  }
  return matched;
}

/**
 * 解析当前会话（私聊 / 群聊）应生效的系统人设提示词：
 * 若 chat.sessionPrompts 中为该会话填写了非空的单独提示词，则启用专属提示词；
 * 否则以全局 chat.systemPrompt 为准。
 */
export function resolveSystemPrompt(target, cfg = getConfig()) {
  const globalPrompt = String(cfg?.chat?.systemPrompt ?? '');
  return findSessionOverride(target, cfg)?.prompt || globalPrompt;
}

/** 从带档位后缀的模型 ID 中提取思考强度（如 gemini-4-hydrogen-medium -> medium）。 */
export function extractModelEffortSuffix(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(minimal|low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

/**
 * 解析当前会话（私聊 / 群聊）应生效的模型与思考强度：
 * 未单独指定（留空）时回退使用全局后端设置，并自动平滑映射跨后端档位；
 * agy 模型本身已带强度后缀时，不再传冗余的 --effort 参数。
 */
export function resolveSessionModelConfig(target, backendName = '', cfg = getConfig()) {
  const backend = String(backendName || cfg?.backends?.active || 'agy').toLowerCase();
  const ov = findSessionOverride(target, cfg);
  const customModel = ov?.model || '';
  const customEffortRaw = String(ov?.effort || '').trim().toLowerCase();
  const customEffort = VALID_EFFORTS.has(customEffortRaw) ? customEffortRaw : '';

  if (backend === 'cloud') {
    const c = cfg?.backends?.cloud || {};
    const globalModel = String(c.agent || c.model || 'antigravity-preview-09-2026').replace(/^models\//, '').trim();
    const globalEffort = String(c.thinkingLevel || 'auto').trim().toLowerCase();
    const model = (customModel || globalModel).replace(/^models\//, '').trim();
    let effort = customEffort || globalEffort || 'auto';
    if (effort === 'xhigh' || effort === 'max') effort = 'high';
    return {
      model,
      effort,
      modelSource: customModel ? 'custom' : 'global',
      effortSource: customEffort ? 'custom' : 'global',
      effortEmbedded: false,
      omitEffortFlag: false,
    };
  }

  const a = cfg?.backends?.agy || {};
  const globalModel = String(a.model || '').trim();
  const globalEffort = String(a.effort || 'auto').trim().toLowerCase();
  const model = customModel || globalModel;
  const embedded = extractModelEffortSuffix(model);
  if (embedded) {
    return {
      model,
      effort: embedded,
      modelSource: customModel ? 'custom' : 'global',
      effortSource: customModel ? 'custom' : 'global',
      effortEmbedded: true,
      omitEffortFlag: true,
    };
  }
  let effort = customEffort || globalEffort || 'auto';
  if (effort === 'minimal') effort = 'low';
  return {
    model,
    effort,
    modelSource: customModel ? 'custom' : 'global',
    effortSource: customEffort ? 'custom' : 'global',
    effortEmbedded: false,
    omitEffortFlag: false,
  };
}
