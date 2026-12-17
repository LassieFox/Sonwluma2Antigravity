import fs from 'node:fs';
import path from 'node:path';
import { getConfig, resolveDataPath } from './config.js';

const memory = [];
let logDir = null;

function dir() {
  if (!logDir) {
    logDir = path.dirname(resolveDataPath('', 'runtime.log'));
    fs.mkdirSync(logDir, { recursive: true });
  }
  return logDir;
}

function stamp() {
  return new Date().toISOString();
}

function append(file, line) {
  try {
    fs.appendFileSync(path.join(dir(), file), `${line}\n`, 'utf8');
  } catch (error) {
    console.error('[logger] 写文件失败：', error.message);
  }
}

function push(entry) {
  const limit = Math.max(20, Number(getConfig().logging?.maxMemoryLines) || 200);
  memory.push(entry);
  while (memory.length > limit) memory.shift();
}

export function log(level, message, extra) {
  const entry = { t: stamp(), level, message, extra: extra ?? null };
  push(entry);
  const suffix = extra === undefined ? '' : ` ${JSON.stringify(extra)}`;
  const line = `[${entry.t}] [${level}] ${message}${suffix}`;
  append(`runtime-${stamp().slice(0, 10)}.log`, line);
  const consoleFn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  consoleFn(line);
}

export const info = (m, e) => log('info', m, e);
export const warn = (m, e) => log('warn', m, e);
export const error = (m, e) => log('error', m, e);

/** 审计日志：一条消息从进入到回传的完整轨迹，单独落盘便于回溯。 */
export function audit(record) {
  const entry = { t: stamp(), ...record };
  push({ t: entry.t, level: 'audit', message: 'audit', extra: entry });
  append(`audit-${stamp().slice(0, 10)}.log`, JSON.stringify(entry));
}

export function recentLogs(limit = 200) {
  return memory.slice(-Math.max(1, Math.min(1000, limit)));
}
