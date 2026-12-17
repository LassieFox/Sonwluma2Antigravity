import { getConfig } from './config.js';
import { info, warn } from './logger.js';
import { shortId } from './util.js';

/**
 * 全局并发上限 + 同一会话串行。
 * 取消会同时清掉排队中任务并 abort 正在跑的任务。
 */
export class TaskQueue {
  constructor() {
    this.pending = [];
    this.running = new Map();
    this.busyKeys = new Set();
    this.completed = 0;
    this.failed = 0;
  }

  get limit() {
    return Math.max(1, Math.min(20, Number(getConfig().chat?.maxConcurrent) || 2));
  }

  enqueue(key, fn, label = '') {
    return new Promise((resolve, reject) => {
      const task = {
        id: shortId('t-'),
        key: String(key),
        fn,
        label,
        createdAt: Date.now(),
        controller: new AbortController(),
        resolve,
        reject,
      };
      this.pending.push(task);
      this.drain();
    });
  }

  drain() {
    while (this.running.size < this.limit) {
      const idx = this.pending.findIndex((t) => !this.busyKeys.has(t.key));
      if (idx < 0) break;
      const task = this.pending.splice(idx, 1)[0];
      this.start(task);
    }
  }

  start(task) {
    this.busyKeys.add(task.key);
    this.running.set(task.id, task);
    const timeoutMs = Math.max(1000, Number(getConfig().chat?.timeoutMs) || 300000);
    const timer = setTimeout(() => {
      warn('[queue] 任务超时，触发中断', { id: task.id, key: task.key, timeoutMs });
      task.controller.abort(new Error('任务超时'));
      // 兜底熔断：若底层未在 3 秒内释放，强制调用 done 清理会话锁，防止队列永久死锁
      setTimeout(() => {
        if (!settled) {
          warn('[queue] 底层未在超时后正常退出，强制释放会话锁', { id: task.id, key: task.key });
          done(new Error(`任务执行超时 (${timeoutMs}ms) 已被强制熔断`));
        }
      }, 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.running.delete(task.id);
      this.busyKeys.delete(task.key);
      if (err) { this.failed++; task.reject(err); }
      else { this.completed++; task.resolve(value); }
      this.drain();
    };

    Promise.resolve()
      .then(() => task.fn(task.controller.signal, task))
      .then((value) => done(null, value))
      .catch((e) => done(e));
  }

  /** 返回被取消的任务数。 */
  cancel(key) {
    let n = 0;
    const k = String(key);
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].key === k) {
        const [t] = this.pending.splice(i, 1);
        t.resolve({ cancelled: true, reason: '排队中被取消' });
        n++;
      }
    }
    for (const t of this.running.values()) {
      if (t.key === k) { t.controller.abort(new Error('任务已取消')); n++; }
    }
    if (n) info('[queue] 取消任务', { key: k, count: n });
    return n;
  }

  cancelAll() {
    let n = 0;
    for (const t of this.pending.splice(0)) { t.resolve({ cancelled: true, reason: '全部取消' }); n++; }
    for (const t of this.running.values()) { t.controller.abort(new Error('全部取消')); n++; }
    if (n) info('[queue] 取消全部任务', { count: n });
    return n;
  }

  snapshot() {
    return {
      limit: this.limit,
      pending: this.pending.map((t) => ({ id: t.id, key: t.key, label: t.label, waitedMs: Date.now() - t.createdAt })),
      running: [...this.running.values()].map((t) => ({ id: t.id, key: t.key, label: t.label, elapsedMs: Date.now() - t.createdAt })),
      completed: this.completed,
      failed: this.failed,
    };
  }
}
