import { loadConfig, configIssues, onConfigChange } from './config.js';
import { info, warn, error as logError, audit } from './logger.js';
import { initSessions, shutdownSessions, prune } from './sessions.js';
import { getBackend } from './backends/index.js';
import { OneBotBridge } from './onebot.js';
import { Engine } from './engine.js';
import { WebUI } from './webui.js';

loadConfig();
initSessions();

const bridge = new OneBotBridge();
const engine = new Engine(bridge);
const webui = new WebUI({ bridge, engine });

bridge.on('event', (event, source) => {
  engine.handle(event, source).catch((e) => logError('[main] 事件处理未捕获异常', e.message));
});
bridge.on('connected', () => { engine.refreshSelf().catch(() => {}); });
bridge.on('disconnected', () => warn('[main] SnowLuma 连接断开，轮询兜底接管'));

onConfigChange((cfg) => {
  info('[main] 配置已热更新', { activeBackend: cfg.backends.active, masterSwitch: cfg.security.masterSwitch, dryRun: cfg.security.dryRun });
  prune();
  try { getBackend('agy').onConfigChange?.(cfg); } catch { /* noop */ }
});

bridge.start();
webui.start();
engine.refreshSelf().catch(() => {});

const issues = configIssues();
info('[main] 本地桥已启动', {
  node: process.version,
  activeBackend: engine.snapshot().activeBackend,
  masterSwitch: issues.length ? '(建议先配置)' : undefined,
});
if (issues.length) {
  warn(`[main] 还有 ${issues.length} 项配置待填写（不会影响启动）：\n  - ${issues.join('\n  - ')}`);
} else {
  warn('[main] 总开关与试运行默认都是关闭 / 开启状态，请在 WebUI 里确认后再启用');
}

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  info(`[main] 收到 ${signal}，正在退出`);
  audit({ stage: 'system', action: 'shutdown', signal });
  try { engine.queue.cancelAll(); } catch { /* noop */ }
  try { getBackend('agy').disposeAll?.('shutdown'); } catch { /* noop */ }
  try { webui.stop(); } catch { /* noop */ }
  try { bridge.stop(); } catch { /* noop */ }
  shutdownSessions();
  setTimeout(() => process.exit(0), 200).unref?.();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// 个人自用长驻进程：单点异常只记录，不让整个桥崩掉。
process.on('uncaughtException', (e) => logError('[main] 未捕获异常（已拦截）', e?.stack || e?.message || String(e)));
process.on('unhandledRejection', (e) => logError('[main] 未处理 Promise 拒绝（已拦截）', e?.stack || e?.message || String(e)));
