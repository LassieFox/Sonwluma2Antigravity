'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (t) => (t ? new Date(t).toLocaleString('zh-CN') : '-');
const fmtTime = (t) => (t ? new Date(t).toLocaleTimeString('zh-CN') : '-');

let TOKEN = localStorage.getItem('wbToken') || '';
let STATE = null;
let CONFIG = null;
let CONFIG_DIRTY = false;
let ACTIVE_TAB = 'state';
let LOG_DATA = [];
let LOG_LEVEL = 'all';
let AUDIT_DATA = [];
let AUDIT_STAGE = 'all';
let AUDIT_DATES = [];
const AUDIT_EXPANDED = new Set();
const SESSION_INSPECT_MAP = new Map();
let REMOTE_SETTINGS_INFO = null;

const SECRET_KEYS = new Set([
  'onebot.accessToken',
  'onebot.reverseWs.accessToken',
  'onebot.httpPost.accessToken',
  'backends.cloud.apiKey',
  'backends.agy.http.token',
  'webui.token',
]);

/* ---------------- Toast & 模态框 ---------------- */
function toast(msg, type = 'info', ms = 3200) {
  const root = $('#toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 220);
  }, ms);
}

function confirmDialog({ title = '确认操作', message = '', confirmText = '确定', danger = false } = {}) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <h4>${esc(title)}</h4>
        <p>${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="act secondary" data-m="cancel">取消</button>
          <button type="button" class="act ${danger ? 'danger' : ''}" data-m="ok">${esc(confirmText)}</button>
        </div>
      </div>`;
    root.hidden = false;
    const cleanup = (val) => {
      root.hidden = true;
      root.innerHTML = '';
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === 'Escape') cleanup(false); };
    document.addEventListener('keydown', onKey);
    root.onclick = (e) => {
      if (e.target === root || e.target.closest('[data-m="cancel"]')) cleanup(false);
      else if (e.target.closest('[data-m="ok"]')) cleanup(true);
    };
  });
}

function pickDialog({ title = '请选择', message = '', items = [] } = {}) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <h4>${esc(title)}</h4>
        ${message ? `<p>${esc(message)}</p>` : ''}
        <div class="modal-list">
          ${items.map((it, idx) => `<button type="button" class="modal-opt" data-idx="${idx}">${esc(it.label)}</button>`).join('')}
        </div>
        <div class="modal-actions">
          <button type="button" class="act secondary" data-m="cancel">取消</button>
        </div>
      </div>`;
    root.hidden = false;
    const cleanup = (val) => {
      root.hidden = true;
      root.innerHTML = '';
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === 'Escape') cleanup(null); };
    document.addEventListener('keydown', onKey);
    root.onclick = (e) => {
      if (e.target === root || e.target.closest('[data-m="cancel"]')) return cleanup(null);
      const opt = e.target.closest('.modal-opt');
      if (opt) cleanup(items[Number(opt.dataset.idx)] ?? null);
    };
  });
}

function getFormFieldValue(pathArr) {
  const el = document.querySelector(`#form [data-path='${JSON.stringify(pathArr)}']`);
  if (!el) return undefined;
  return el.type === 'checkbox' ? !!el.checked : el.value;
}

function setFormFieldValue(pathArr, value) {
  const el = document.querySelector(`#form [data-path='${JSON.stringify(pathArr)}']`);
  if (!el) return false;
  if (el.type === 'checkbox') el.checked = !!value;
  else el.value = String(value ?? '');
  return true;
}

function openOneBotImportModal(items = []) {
  if (!items.length) return;
  const root = $('#modal-root');
  let curItemIdx = 0;

  const render = () => {
    const item = items[curItemIdx] || items[0];
    const curHttpBase = String(getFormFieldValue(['onebot', 'httpBaseUrl']) || '').replace(/\/+$/, '');
    const curWsPort = Number(getFormFieldValue(['onebot', 'reverseWs', 'port']) || 0);
    const curPostPort = Number(getFormFieldValue(['onebot', 'httpPost', 'port']) || 0);

    let defaultHttpIdx = -1;
    if (item.httpServers.length) {
      const m = item.httpServers.findIndex((h) => h.baseUrl.replace(/\/+$/, '') === curHttpBase);
      const l = item.httpServers.findIndex((h) => h.listening);
      defaultHttpIdx = m >= 0 ? m : (l >= 0 ? l : 0);
    }

    let defaultWsIdx = -1;
    if (item.wsClients.length) {
      const m = item.wsClients.findIndex((w) => w.port === curWsPort);
      defaultWsIdx = m >= 0 ? m : 0;
    }

    let defaultPostIdx = -1;
    if (item.httpClients.length) {
      const m = item.httpClients.findIndex((c) => c.port === curPostPort);
      if (m >= 0 && getFormFieldValue(['onebot', 'httpPost', 'enabled'])) defaultPostIdx = m;
      else if (!item.wsClients.length) defaultPostIdx = 0;
    }

    const fileSectionHtml = items.length > 1
      ? `<div class="import-section">
           <label class="import-label">检测到多个配置文件，请选择要导入的一项</label>
           <select id="imp-file">
             ${items.map((it, idx) => `<option value="${idx}" ${idx === curItemIdx ? 'selected' : ''}>${esc(it.framework)}${it.selfId ? ` · QQ ${esc(it.selfId)}` : ''} · ${esc(it.filePath)}</option>`).join('')}
           </select>
         </div>`
      : `<div class="import-file-badge">已识别：<strong>${esc(item.framework)}</strong>${item.selfId ? ` · QQ <strong>${esc(item.selfId)}</strong>` : ''}<br><span class="muted">${esc(item.filePath)}</span></div>`;

    const httpHtml = item.httpServers.length
      ? `<select id="imp-http">
           ${item.httpServers.map((h, idx) => `<option value="${idx}" ${idx === defaultHttpIdx ? 'selected' : ''}>${esc(h.name)} · ${esc(h.baseUrl)} (${h.accessToken ? `Token ${h.accessToken.length}位` : '无Token'}${h.listening ? ' · 运行中' : ''})</option>`).join('')}
           <option value="-1" ${defaultHttpIdx === -1 ? 'selected' : ''}>不修改（保持原 HTTP 设置）</option>
         </select>`
      : `<div class="import-warn">⚠️ 该配置中未开启 HTTP 服务端（httpServers）。桥接发消息、查引用消息和轮询兜底依赖 HTTP API，请先在 ${esc(item.framework)} 中新增 HTTP 服务端（如 127.0.0.1:3000）。</div>`;

    const wsHtml = item.wsClients.length
      ? `<select id="imp-ws">
           ${item.wsClients.map((w, idx) => `<option value="${idx}" ${idx === defaultWsIdx ? 'selected' : ''}>${esc(w.name)} · ${esc(w.url)} (${w.accessToken ? `Token ${w.accessToken.length}位` : '无Token'})</option>`).join('')}
           <option value="-1" ${defaultWsIdx === -1 ? 'selected' : ''}>不修改（保持原反向 WS 设置）</option>
         </select>`
      : `<div class="import-warn">ℹ️ 该配置中未配置反向 WS 客户端（wsClients）。如需低延迟实时收消息，请在 ${esc(item.framework)} 中新建 WS 客户端指向 <code>ws://127.0.0.1:3002/ws</code>。</div>`;

    const selfIdHtml = item.selfId && item.wsClients.length
      ? `<label class="sw" style="margin-top:6px;font-size:12px"><input type="checkbox" id="imp-selfid"> 仅允许机器人 QQ (${esc(item.selfId)}) 连接 (写入 reverseWs.selfIds，不勾选则不限制)</label>`
      : '';

    const postHtml = item.httpClients.length
      ? `<select id="imp-post">
           <option value="-1" ${defaultPostIdx === -1 ? 'selected' : ''}>不修改（保持原状，已有反向 WS 通常无需开启）</option>
           ${item.httpClients.map((h, idx) => `<option value="${idx}" ${idx === defaultPostIdx ? 'selected' : ''}>${esc(h.name)} · ${esc(h.url)} (${h.accessToken ? `Token ${h.accessToken.length}位` : '无Token'})</option>`).join('')}
         </select>`
      : `<div class="muted" style="font-size:12px">${esc(item.framework)} 中未配置 HTTP 客户端上报（httpClients），可保持关闭。</div>`;

    root.innerHTML = `
      <div class="modal-card import-modal-card" role="dialog" aria-modal="true">
        <h4>🔌 一键导入 OneBot 配置</h4>
        <p style="margin-bottom:10px">确认下方接口映射后将自动填入「配置 → OneBot」表单（不会直接写入磁盘，检查无误后请点「保存配置」）。</p>
        ${fileSectionHtml}
        <div class="import-section">
          <label class="import-label">1. HTTP 动作接口（发消息 / 查消息 / 轮询 · 必填）</label>
          ${httpHtml}
        </div>
        <div class="import-section">
          <label class="import-label">2. 反向 WS 客户端（实时入站收消息 · 推荐）</label>
          ${wsHtml}
          ${selfIdHtml}
        </div>
        <div class="import-section">
          <label class="import-label">3. HTTP POST 上报（HTTP 入站备用 · 可选）</label>
          ${postHtml}
        </div>
        <div class="modal-actions">
          <button type="button" class="act secondary" data-m="cancel">取消</button>
          <button type="button" class="act" data-m="apply">一键填入表单</button>
        </div>
      </div>`;

    const fileSel = root.querySelector('#imp-file');
    if (fileSel) {
      fileSel.onchange = () => { curItemIdx = Number(fileSel.value) || 0; render(); };
    }
  };

  render();
  root.hidden = false;

  const close = () => {
    root.hidden = true;
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  root.onclick = (e) => {
    if (e.target === root || e.target.closest('[data-m="cancel"]')) return close();
    if (!e.target.closest('[data-m="apply"]')) return;

    const item = items[curItemIdx] || items[0];
    const httpIdx = Number(root.querySelector('#imp-http')?.value ?? -1);
    const wsIdx = Number(root.querySelector('#imp-ws')?.value ?? -1);
    const postIdx = Number(root.querySelector('#imp-post')?.value ?? -1);
    const useSelfId = !!root.querySelector('#imp-selfid')?.checked;

    const applied = [];
    if (httpIdx >= 0 && item.httpServers[httpIdx]) {
      const h = item.httpServers[httpIdx];
      setFormFieldValue(['onebot', 'httpBaseUrl'], h.baseUrl);
      setFormFieldValue(['onebot', 'accessToken'], h.accessToken);
      applied.push(`HTTP ${h.port}`);
    }
    if (wsIdx >= 0 && item.wsClients[wsIdx]) {
      const w = item.wsClients[wsIdx];
      setFormFieldValue(['onebot', 'reverseWs', 'enabled'], true);
      setFormFieldValue(['onebot', 'reverseWs', 'host'], w.host);
      setFormFieldValue(['onebot', 'reverseWs', 'port'], w.port);
      setFormFieldValue(['onebot', 'reverseWs', 'path'], w.path);
      setFormFieldValue(['onebot', 'reverseWs', 'accessToken'], w.accessToken);
      if (useSelfId && item.selfId) setFormFieldValue(['onebot', 'reverseWs', 'selfIds'], item.selfId);
      const sub = document.querySelector('details.cfg-subgroup[data-subgroup="onebot.reverseWs"]');
      if (sub) sub.open = true;
      applied.push(`反向WS ${w.port}${w.path}`);
    }
    if (postIdx >= 0 && item.httpClients[postIdx]) {
      const hc = item.httpClients[postIdx];
      setFormFieldValue(['onebot', 'httpPost', 'enabled'], true);
      setFormFieldValue(['onebot', 'httpPost', 'port'], hc.port);
      setFormFieldValue(['onebot', 'httpPost', 'path'], hc.path);
      setFormFieldValue(['onebot', 'httpPost', 'accessToken'], hc.accessToken);
      const sub = document.querySelector('details.cfg-subgroup[data-subgroup="onebot.httpPost"]');
      if (sub) sub.open = true;
      applied.push(`HTTP上报 ${hc.port}${hc.path}`);
    }

    if (!applied.length) {
      toast('未选择任何可导入项', 'warn');
      return;
    }
    setDirty(true);
    close();
    toast(`已填入 ${item.framework} 配置（${applied.join(' / ')}），请点右下角「保存配置」生效`, 'ok');
  };
}

/* ---------------- 主题切换 ---------------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('wbTheme', theme);
  const btn = $('#btn-theme');
  if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
}
applyTheme(document.documentElement.dataset.theme || 'light');
$('#btn-theme').onclick = () => {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
};

/* ---------------- API 与鉴权 ---------------- */
async function api(pathname, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(pathname, { ...options, headers });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const banner = $('#banner');
    banner.style.display = 'block';
    banner.innerHTML = '管理页 token 不正确。<input type="password" id="token-input" placeholder="输入 webui.token" style="width:220px;margin:0 8px"> <button type="button" class="act secondary sm" id="btn-save-token">保存</button>';
    $('#btn-save-token').onclick = () => {
      TOKEN = $('#token-input')?.value || '';
      localStorage.setItem('wbToken', TOKEN);
      loadState();
      loadConfig();
    };
    throw new Error('unauthorized');
  }
  $('#banner').style.display = 'none';
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

/* ---------------- Tab 切换与自动刷新 ---------------- */
function switchTab(tab) {
  ACTIVE_TAB = tab;
  document.querySelectorAll('#nav button').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
  document.querySelectorAll('main section').forEach((s) => s.classList.toggle('active', s.id === `tab-${tab}`));
  if (tab === 'state') loadState().catch(() => {});
  else if (tab === 'config' && !CONFIG_DIRTY) loadConfig().catch(() => {});
  else if (tab === 'sessions') loadSessions().catch(() => {});
  else if (tab === 'logs') loadLogs().catch(() => {});
  else if (tab === 'audit') loadAudit().catch(() => {});
}

$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  switchTab(b.dataset.tab);
});

/* ---------------- 状态页 ---------------- */
function pills(f, onebot, cooldownCount = 0, warmCount = 0) {
  const p = [
    `<span class="pill ${f.masterSwitch ? 'on' : 'off'}">总开关 ${f.masterSwitch ? '开' : '关'}</span>`,
    `<span class="pill ${f.dryRun ? 'dry' : 'on'}">${f.dryRun ? '试运行中' : '正常模式'}</span>`,
    `<span class="pill">后端 ${esc(f.activeBackend)}</span>`,
    `<span class="pill ${onebot?.connected ? 'on' : 'off'}">SnowLuma ${onebot?.connected ? '已连接' : '未连接'}</span>`,
    `<span class="pill ${f.autostart ? 'on' : ''}">自启 ${f.autostart ? '开' : '关'}</span>`,
  ];
  if (warmCount > 0) p.push(`<span class="pill on">常驻保活 ${warmCount}</span>`);
  if (cooldownCount > 0) p.push(`<span class="pill dry">限流静默 ${cooldownCount}</span>`);
  $('#pills').innerHTML = p.join('');
}

function syncConfigFormFromFlags(flags) {
  if (!flags) return;
  if (CONFIG) {
    if (typeof flags.masterSwitch === 'boolean') CONFIG.security.masterSwitch = flags.masterSwitch;
    if (typeof flags.dryRun === 'boolean') CONFIG.security.dryRun = flags.dryRun;
    if (typeof flags.activeBackend === 'string') CONFIG.backends.active = flags.activeBackend;
    if (typeof flags.autostart === 'boolean') CONFIG.autostart.enabled = flags.autostart;
  }
  const setCtrl = (path, val) => {
    const el = document.querySelector(`#form [data-path='${JSON.stringify(path)}']`);
    if (!el) return;
    if (el.type === 'checkbox') el.checked = !!val;
    else el.value = val;
  };
  if (typeof flags.masterSwitch === 'boolean') setCtrl(['security', 'masterSwitch'], flags.masterSwitch);
  if (typeof flags.dryRun === 'boolean') setCtrl(['security', 'dryRun'], flags.dryRun);
  if (typeof flags.activeBackend === 'string') {
    setCtrl(['backends', 'active'], flags.activeBackend);
    syncBackendGroupVisibility();
    refreshSessionModelDropdowns();
    refreshSessionEffortVisibility();
  }
  if (typeof flags.autostart === 'boolean') setCtrl(['autostart', 'enabled'], flags.autostart);
}

function fmtSec(sec) {
  if (sec >= 60) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
  return `${sec}秒`;
}

async function loadState() {
  try {
    const s = await api('/api/state');
    STATE = s;
    const e = s.engine;
    const q = e.queue;
    const cooldowns = Array.isArray(e.cooldowns) ? e.cooldowns : [];
    const followups = Array.isArray(e.followups) ? e.followups : [];
    const warmSessions = Array.isArray(s.warmSessions) ? s.warmSessions : [];
    pills(s.flags, s.onebot, cooldowns.length, warmSessions.length);

    $('#stats').innerHTML = [
      ['运行时长', Math.round(e.uptimeMs / 60000) + ' 分钟'],
      ['收到事件', e.stats.received],
      ['已回复', e.stats.replied],
      ['跳过', e.stats.skipped],
      ['失败', e.stats.errors],
      ['排队 / 运行中', `${q.pending.length} / ${q.running.length}`],
      ['并发上限', q.limit],
      ['会话数', s.sessions],
      ['机器人 QQ', e.selfId || '(未获取)'],
      ['入站地址', esc(s.onebot.httpBaseUrl)],
    ].map(([k, v]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('');

    $('#sw-master').checked = !!s.flags.masterSwitch;
    $('#sw-dry').checked = !!s.flags.dryRun;
    $('#sw-auto').checked = !!s.flags.autostart;
    document.querySelectorAll('#seg-backend button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.backend === s.flags.activeBackend);
    });

    $('#issues').className = s.configIssues.length ? 'issues' : 'issues clean';
    $('#issues').innerHTML = s.configIssues.length
      ? `<b>还有 ${s.configIssues.length} 项需要填写：</b><ul>${s.configIssues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
      : '✓ 关键配置已齐全';

    // 限流冷却列表
    $('#btn-clear-all-cooldowns').hidden = cooldowns.length === 0;
    $('#cooldowns').innerHTML = cooldowns.length
      ? cooldowns.map((c) => `
          <div class="mini-item">
            <div><span class="mono">${esc(c.key)}</span> <span class="tag warn">剩余 ${fmtSec(c.secondsLeft)}</span></div>
            <button type="button" class="act secondary sm" data-action="clear-cooldown" data-key="${esc(c.key)}">解除冷却</button>
          </div>`).join('')
      : '<p class="muted">当前没有处于冷却中的会话。</p>';

    // 活跃接听窗口 & 空@等待
    $('#btn-clear-all-followups').hidden = followups.length === 0;
    const emptyNote = e.pendingEmptyMentions > 0
      ? `<div class="mini-item"><span>正在缓冲等待群友输入正文（空@）</span><span class="tag">${e.pendingEmptyMentions} 个</span></div>`
      : '';
    const fuHtml = followups.map((f) => `
      <div class="mini-item">
        <div><span class="mono">${esc(f.key)}</span> <span class="tag">剩 ${f.left} 条 / ${f.secondsLeft}s</span>${f.delegatedBy ? ` <span class="tag">由 ${esc(f.delegatedBy)} 代开</span>` : ''}</div>
        <button type="button" class="act secondary sm" data-action="clear-followup" data-key="${esc(f.key)}">关闭窗口</button>
      </div>`).join('');
    $('#followups').innerHTML = (emptyNote || fuHtml)
      ? `${emptyNote}${fuHtml}`
      : '<p class="muted">当前没有活跃接听窗口。</p>';

    // 队列
    const rows = [...q.running.map((t) => ({ ...t, state: '运行中' })), ...q.pending.map((t) => ({ ...t, state: '排队中' }))];
    $('#queue').innerHTML = rows.length
      ? `<table><tr><th>状态</th><th>任务</th><th>会话</th><th>耗时 / 等待</th><th></th></tr>${rows.map((t) => `
          <tr>
            <td>${t.state}</td>
            <td class="mono">${esc(t.id)} ${esc(t.label)}</td>
            <td class="mono">${esc(t.key)}</td>
            <td>${Math.round((t.elapsedMs || t.waitedMs || 0) / 1000)}s</td>
            <td><button type="button" class="act danger sm" data-action="cancel-key" data-key="${esc(t.key)}">取消</button></td>
          </tr>`).join('')}</table>`
      : '<p class="muted">当前没有任务。</p>';

    // 最近处理
    $('#recent').innerHTML = e.recent.length
      ? `<table><tr><th>时间</th><th>会话</th><th>内容</th><th>结果</th><th>说明</th></tr>${e.recent.map((r) => `
          <tr>
            <td>${fmtTime(r.t)}</td>
            <td class="mono"><button type="button" class="link-btn" data-action="jump-audit" data-query="${esc(r.key)}">${esc(r.key)}</button></td>
            <td>${esc(r.text)}</td>
            <td><span class="tag ${esc(r.decision)}">${esc(r.decision)}</span></td>
            <td>${esc(r.reason)}</td>
          </tr>`).join('')}</table>`
      : '<p class="muted">暂无记录。</p>';
  } catch (e) {
    if (e.message !== 'unauthorized') {
      const b = $('#banner');
      b.style.display = 'block';
      b.textContent = e.message;
    }
  }
}

$('#sw-master').onchange = async () => {
  try {
    const r = await api('/api/toggle', { method: 'POST', body: JSON.stringify({ masterSwitch: $('#sw-master').checked }) });
    syncConfigFormFromFlags(r.flags);
    toast(`总开关已${r.flags.masterSwitch ? '开启' : '关闭'}`, 'ok');
    loadState();
  } catch (e) {
    $('#sw-master').checked = !$('#sw-master').checked;
    toast(`切换失败：${e.message}`, 'err');
  }
};

$('#sw-dry').onchange = async () => {
  try {
    const r = await api('/api/toggle', { method: 'POST', body: JSON.stringify({ dryRun: $('#sw-dry').checked }) });
    syncConfigFormFromFlags(r.flags);
    toast(r.flags.dryRun ? '已开启试运行模式' : '已切换为正常发送模式', 'ok');
    loadState();
  } catch (e) {
    $('#sw-dry').checked = !$('#sw-dry').checked;
    toast(`切换失败：${e.message}`, 'err');
  }
};

$('#sw-auto').onchange = async () => {
  const next = $('#sw-auto').checked;
  try {
    const r = await api('/api/autostart', { method: 'POST', body: JSON.stringify({ enabled: next }) });
    if (!r.ok) throw new Error(r.out || '设置失败');
    syncConfigFormFromFlags({ autostart: next });
    toast(`开机自启已${next ? '开启' : '关闭'}`, 'ok');
    loadState();
  } catch (e) {
    $('#sw-auto').checked = !next;
    toast(`开机自启设置失败：${e.message}`, 'err');
  }
};

$('#seg-backend').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-backend]');
  if (!btn) return;
  const active = btn.dataset.backend;
  if (STATE?.flags?.activeBackend === active) return;
  try {
    const r = await api('/api/toggle', { method: 'POST', body: JSON.stringify({ active }) });
    syncConfigFormFromFlags(r.flags);
    toast(`已切换生效后端为：${active === 'cloud' ? '官方云端 (cloud)' : 'Ubuntu 自建 (agy)'}`, 'ok');
    loadState();
  } catch (err) {
    toast(`切换后端失败：${err.message}`, 'err');
  }
});

$('#btn-cancel-all').onclick = async () => {
  try {
    const r = await api('/api/cancel', { method: 'POST', body: '{}' });
    toast(`已取消任务（${r.cancelled || 0} 个）`, 'ok');
    loadState();
  } catch (e) { toast(`取消失败：${e.message}`, 'err'); }
};

$('#btn-clear-all-cooldowns').onclick = async () => {
  try {
    await api('/api/cooldown/clear', { method: 'POST', body: JSON.stringify({ all: true }) });
    toast('已解除全部限流冷却', 'ok');
    loadState();
  } catch (e) { toast(`解除失败：${e.message}`, 'err'); }
};

$('#btn-clear-all-followups').onclick = async () => {
  try {
    await api('/api/followup/clear', { method: 'POST', body: JSON.stringify({ all: true }) });
    toast('已关闭全部接听窗口', 'ok');
    loadState();
  } catch (e) { toast(`关闭失败：${e.message}`, 'err'); }
};

$('#tab-state').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const act = btn.dataset.action;
  const key = btn.dataset.key;
  if (act === 'cancel-key') {
    await api('/api/cancel', { method: 'POST', body: JSON.stringify({ key }) });
    toast(`已取消 ${key} 的任务`, 'ok');
    loadState();
  } else if (act === 'clear-cooldown') {
    await api('/api/cooldown/clear', { method: 'POST', body: JSON.stringify({ key }) });
    toast(`已解除 ${key} 的限流冷却`, 'ok');
    loadState();
  } else if (act === 'clear-followup') {
    await api('/api/followup/clear', { method: 'POST', body: JSON.stringify({ key }) });
    toast(`已关闭 ${key} 的接听窗口`, 'ok');
    loadState();
  } else if (act === 'jump-audit') {
    jumpToAuditFilter(btn.dataset.query || '');
  }
});

/* ---------------- 配置页字典与表单 ---------------- */
const LABELS = {
  'security': '安全与触发门槛 (Security)',
  'onebot': 'QQ 接口连接 (OneBot 11)',
  'onebot.reverseWs': '反向 WebSocket (入站推荐)',
  'onebot.httpPost': 'HTTP POST 上报 (入站备用)',
  'onebot.pollFallback': '断线轮询兜底 (防漏消息)',
  'backends': 'AI 模型后端 (Backends)',
  'backends.cloud': 'Google 官方云端接口 (Gemini)',
  'backends.agy': 'agy CLI (本机 / 远程)',
  'backends.agy.local': '本机 CLI 模式 (Windows/本机直跑)',
  'backends.agy.http': 'HTTP 包装服务',
  'backends.agy.ssh': 'SSH 直连模式',
  'chat': '对话与长回复拆段 (Chat)',
  'media': '多媒体、语音与文件 (Media)',
  'webui': '管理控制台 (WebUI)',
  'logging': '运行日志 (Logging)',
  'autostart': '开机自启 (Autostart)',

  'security.masterSwitch': '总开关 (masterSwitch)',
  'security.dryRun': '试运行 (dryRun)',
  'security.allowedUsers': '允许私聊QQ / 白名单',
  'security.allowedUsersEnabled': '私聊白名单开关',
  'security.allowedGroups': '允许群号 / 白名单',
  'security.allowedGroupsEnabled': '群白名单开关',
  'security.commandPrefix': '指令前缀',
  'security.groupRequireMention': '群里只听点名',
  'security.mentionKeywords': '点名关键词 (正文叫名字算点名)',
  'security.allowNoticeEvents': '收通知事件 (戳一戳等)',
  'security.followupCount': '点名后接听条数',
  'security.followupSeconds': '点名后接听保持秒数',
  'security.delegateFollowupUsers': '允许代开接听窗口的 QQ (点名时@群友代聊)',
  'security.cancelKeywords': '取消任务指令',

  'onebot.httpBaseUrl': 'NapCat / SnowLuma 地址 (HTTP)',
  'onebot.accessToken': '令牌 (OneBot 鉴权 Token)',
  'onebot.actionTimeoutMs': '动作请求超时毫秒',
  'onebot.reverseWs.enabled': '启用反向 WebSocket',
  'onebot.reverseWs.host': '反向 WS 监听地址',
  'onebot.reverseWs.port': '反向 WS 监听端口',
  'onebot.reverseWs.path': '反向 WS 连接路径',
  'onebot.reverseWs.accessToken': '反向 WS 鉴权令牌',
  'onebot.reverseWs.selfIds': '允许连接的机器人 QQ 号',
  'onebot.httpPost.enabled': '启用 HTTP 上报',
  'onebot.httpPost.port': 'HTTP 上报监听端口',
  'onebot.httpPost.path': 'HTTP 上报路径',
  'onebot.httpPost.accessToken': 'HTTP 上报鉴权口令',
  'onebot.pollFallback.enabled': '启用断线轮询补投',
  'onebot.pollFallback.intervalMs': '轮询间隔毫秒',
  'onebot.pollFallback.onlyWhenDisconnected': '仅在断线时轮询',
  'onebot.pollFallback.count': '每次拉取条数',
  'onebot.pollFallback.catchupMinutes': '补投窗口分 (近期消息)',

  'backends.active': '当前生效后端 (cloud / agy)',
  'backends.cloud.apiKey': 'Gemini API 密钥 (GEMINI_API_KEY)',
  'backends.cloud.baseUrl': 'API 端点接口地址',
  'backends.cloud.agent': '模型选择 (下拉选择或自定义)',
  'backends.cloud.environmentMode': '环境模式 (remote=云端沙箱 / reuse=复用)',
  'backends.cloud.tools': '允许启用的工具 (联网/网页)',
  'backends.cloud.store': '云端会话持久化 (store)',
  'backends.cloud.background': '后台异步模式 (background)',
  'backends.cloud.pollIntervalMs': '后台轮询间隔毫秒',
  'backends.cloud.maxTotalTokens': '单次最大 Token 限制',
  'backends.cloud.sendImages': '收图 (允许向模型发图)',
  'backends.cloud.thinkingLevel': '思考强度 (Thinking Level)',
  'backends.cloud.timeoutMs': '请求超时毫秒',

  'backends.agy.mode': '运行方式 (local / ssh / http)',
  'backends.agy.workspace': '远程工作空间目录 (ssh / http 使用)',
  'backends.agy.printTimeout': 'agy 运行打印超时',
  'backends.agy.model': 'agy 模型选择 (下拉选择或留空默认)',
  'backends.agy.effort': '推理/思考强度 (Reasoning Effort --effort)',
  'backends.agy.extraArgs': '额外命令行参数',
  'backends.agy.keepAliveMinutes': '常驻保活时长 (分钟，0=关闭常驻)',
  'backends.agy.compactMaxDbMB': '会话自动瘦身阈值 (.db 超过多少 MB 触发，0=关闭)',
  'backends.agy.local.agyPath': '本机 agy 路径 (留空自动探测)',
  'backends.agy.local.workspace': '本机工作空间目录 (留空默认 data/agy-workspace)',
  'backends.agy.local.timeoutMs': '本机命令超时毫秒',
  'backends.agy.http.url': 'HTTP 包装服务地址',
  'backends.agy.http.token': 'HTTP 包装服务令牌',
  'backends.agy.http.timeoutMs': '包装服务超时毫秒',
  'backends.agy.ssh.host': '远程 SSH 主机地址',
  'backends.agy.ssh.user': 'SSH 登录用户名',
  'backends.agy.ssh.port': 'SSH 端口',
  'backends.agy.ssh.keyPath': 'SSH 私钥路径',
  'backends.agy.ssh.agyPath': '远程 agy 执行路径',
  'backends.agy.ssh.timeoutMs': 'SSH 命令超时毫秒',

  'chat.systemPrompt': '系统人设提示词',
  'chat.sessionPrompts': '单独会话专属配置 (按私聊/群聊覆盖模型、思考强度与人设)',
  'chat.rateLimitReply': '限流/超额提示词',
  'chat.rateLimitCooldownMinutes': '限流/超额静默时长 (分钟)',
  'chat.maxSegments': '单条最多拆段 (最多拆成几条发)',
  'chat.segmentChars': '每段字数上限 (按句拆)',
  'chat.segmentIntervalMs': '拆段间隔毫秒 (停顿防刷屏)',
  'chat.maxInputChars': '单条输入字数上限',
  'chat.maxConcurrent': '全局并发上限',
  'chat.timeoutMs': '聊天任务超时毫秒',
  'chat.sessionTtlDays': '会话保留天数 (0=永不清理)',
  'chat.replyToSender': '群聊引用原消息回复',
  'chat.emptyMentionWaitSeconds': '空@等待秒数 (仅@无消息时等待多久主动询问)',
  'chat.emptyMentionReply': '空@超时回应语 (留空则随机询问：干嘛/怎么啦等)',

  'media.maxImageMB': '图上限MB (单张图片体积)',
  'media.maxImagesPerMessage': '收图最多 (单条消息最多接收几张)',
  'media.maxFileMB': '文件上限MB',
  'media.textSnippetChars': '文本文件摘录字数上限',
  'media.forwardDepth': '合并转发展开层数',
  'media.inboxDir': '收件箱存储目录',
  'media.asrCommand': '语音转写命令 (带 {file} 模板)',
  'media.asrTimeoutMs': '语音转写超时毫秒',
  'media.ocrCommand': '图片 OCR 命令 (带 {file} 模板)',
  'media.ocrTimeoutMs': '图片 OCR 超时毫秒',

  'webui.host': '管理页监听地址',
  'webui.port': '管理页端口',
  'webui.token': '管理页访问令牌',
  'logging.dir': '日志存储目录',
  'logging.maxMemoryLines': '内存保留日志行数',
  'autostart.enabled': '开机自动启动',
};

const HINTS = {
  'security.masterSwitch': '关着 = 一句都不发（安全默认）',
  'security.dryRun': '开着 = 完整走归一化与拆段但只记账、不真调用模型、不发 QQ',
  'security.allowedUsers': '允许私聊响应的 QQ 号，逗号分隔；填 * 表示全部允许',
  'security.allowedUsersEnabled': '勾选时私聊白名单生效（取消勾选则禁用私聊，不接受私聊消息）',
  'security.allowedGroups': '允许响应的群号，逗号分隔；填 * 表示全部允许',
  'security.allowedGroupsEnabled': '勾选时群白名单生效（取消勾选则禁用群聊，不接受群消息）',
  'security.commandPrefix': '消息必须以该前缀开头才会响应（如 / 或 #），留空表示不限制',
  'security.groupRequireMention': '群里默认只听点了名的（@机器人 或 命中点名关键词）',
  'security.mentionKeywords': '群里除了 @，正文里直接叫这些名字也算点名，逗号分隔',
  'security.allowNoticeEvents': '收戳一戳等用户主动交互通知事件',
  'security.followupCount': '群里被点名之后，紧跟着的几句普通消息也放进来接着听（填 0 = 关掉）',
  'security.followupSeconds': '点名后的接听窗口持续秒数（超时后自动退回只听点名）',
  'security.delegateFollowupUsers': '填允许指挥机器人“和 @某人 聊一会儿”的 QQ 号（逗号分隔，填 * 允许所有人，留空关闭）。这些人点名机器人时只要同时 @ 了其他群友，会自动按上方接听条数/秒数为被 @ 群友开启接听窗口（忽略 @全体成员）。',
  'security.cancelKeywords': '在聊天中发送这些关键词直接取消当前正在排队或思考的任务',

  'onebot.httpBaseUrl': 'SnowLuma 或 NapCat 的 OneBot 11 HTTP 动作接口地址，如 http://127.0.0.1:3004',
  'onebot.accessToken': 'OneBot HTTP 服务的 accessToken 鉴权口令，无口令可留空',
  'onebot.reverseWs.accessToken': '必须与 SnowLuma wsClients 中配置的 accessToken 严格一致',
  'onebot.reverseWs.path': '反向 WebSocket 连接路径（如 /ws 或 /onebot/v11/ws）',
  'onebot.pollFallback.intervalMs': '反向 WS 断开时拉取历史消息轮询间隔毫秒（默认 4000）',
  'onebot.pollFallback.catchupMinutes': '断线重连时，超过这么多分钟的历史消息不再补投，防轰炸',

  'backends.active': '选择当前生效的 AI 后端：cloud（官方托管）或 agy（本机或远程 agy CLI）',
  'backends.cloud.apiKey': 'Google AI Studio 获取的 GEMINI_API_KEY',
  'backends.cloud.agent': '可从右侧下拉菜单挑选官方模型，也可点刷新获取你账号支持的完整模型列表',
  'backends.cloud.environmentMode': 'remote = 云端分配安全隔离沙箱（推荐）；reuse = 多轮复用环境',
  'backends.cloud.tools': '允许启用的内置工具，纯聊天建议保持 google_search, url_context',
  'backends.cloud.sendImages': '开启后在 QQ 接收到的图片会自动转为 base64 发给多模态模型看',
  'backends.cloud.thinkingLevel': '控制官方云端模型的思考深度：minimal 极速秒回，low 轻量思考（推荐 QQ 聊天），high 深度长考',

  'backends.agy.mode': '运行方式：local（直接调用本机 agy.exe，免 SSH）、ssh（直连远程 Linux）或 http 包装服务',
  'backends.agy.workspace': '仅 ssh / http 远程模式使用的工作目录（本机模式请配置下方 backends.agy.local.workspace）',
  'backends.agy.model': '选择 agy CLI 使用的模型（留空表示跟随 CLI 默认模型）；可点右侧按钮实时从本机/远程 CLI 拉取可用模型。若所选模型已自带强度后缀（如 -low/-high），建议将下方思考强度设为 auto。',
  'backends.agy.effort': '控制 agy CLI 运行时的推理/思考强度（--effort）：low 快速简练（推荐 QQ 聊天），medium 标准，high/max 深度推理',
  'backends.agy.keepAliveMinutes': 'local / ssh 模式下保持 agy 常驻进程等待的分钟数（默认 10 分钟，填 0 关闭）。常驻期间后续消息免冷启动。',
  'backends.agy.compactMaxDbMB': '当 agy 会话 .db 体积达到此 MB 数时，自动总结旧对话记忆并开启新会话注入背景、自动更新会话 ID（local / ssh 均支持，填 0 仅使用「会话」页手动瘦身）。',
  'backends.agy.local.agyPath': '留空时自动优先查找 %LOCALAPPDATA%\\agy\\bin\\agy.exe，找不到则直接调用 PATH 里的 agy',
  'backends.agy.local.workspace': '本机 agy CLI 运行时的工作目录（cwd），建议留空使用专用空目录 data/agy-workspace，避免影响其他项目',
  'backends.agy.ssh.keyPath': '必须为私钥文件本身（例如 C:\\Users\\你的用户名\\.ssh\\id_ed25519），不能只填所在文件夹！可直接点击右侧按钮窗口浏览或自动探测。',
  'chat.systemPrompt': '核心人设提示词，指导模型输出自然简短的中文聊天回复',
  'chat.sessionPrompts': '可为指定私聊 QQ 或群号单独指定模型、思考强度与人设提示词；未填写的项自动跟随全局设置。保存后对新消息立即生效。',
  'chat.rateLimitReply': '模型额度耗尽或命中频率限制时向 QQ 发送的提示文本，默认“赶紧换模型！！”',
  'chat.rateLimitCooldownMinutes': '触发限流/超额报错发送提示文本后，该群/会话静默冷却的分钟数（填 0 表示不静默）。静默期内不再接收和回复消息以防频繁刷屏',
  'chat.maxSegments': '长回复最多切成几条消息连发（防刷屏，建议 3~6）',
  'chat.segmentChars': '按句子切分时，每段回复的建议最大字数（建议 300~600）',
  'chat.segmentIntervalMs': '分段发送时每条之间的间隔停顿毫秒，模拟真人打字节奏',
  'chat.sessionTtlDays': '会话保存天数，填 0 表示永不清理历史上下文',
  'chat.replyToSender': '在群聊中回复时是否引用触发者的原消息',
  'chat.emptyMentionWaitSeconds': '当群友在群里仅@机器人但没有输入任何字时，等待其后续发送正文的缓冲秒数（默认 30 秒），超时无后续则主动问询',
  'chat.emptyMentionReply': '空@等待超时且群友无后续消息时发送的问询语，留空时使用随机内置问询语（如“干嘛？找我有什么事吗？”）',

  'media.maxImageMB': '单张图片下载最大体积（MB），超过则跳过防爆内存',
  'media.maxImagesPerMessage': '单条消息最多转给模型几张图片',
  'media.maxFileMB': '文件附件下载最大体积（MB）',
  'media.asrCommand': '语音转写命令模板，使用 {file} 占位，如 python asr.py "{file}"',
  'media.ocrCommand': '图片 OCR 文字识别命令模板，使用 {file} 占位',
  'webui.token': '设置后进入管理控制台需要验证口令，留空免密访问',
};

const DEFAULT_MODELS = [
  { id: 'antigravity-preview-09-2026', name: '🌟 Antigravity Agent (preview-09-2026 官方推荐)' },
  { id: 'gemini-2.5-flash', name: '⚡ Gemini 2.5 Flash (快速智能)' },
  { id: 'gemini-2.5-pro', name: '🧠 Gemini 2.5 Pro (深度思考)' },
  { id: 'gemini-2.5-flash-lite', name: '🚀 Gemini 2.5 Flash Lite (超快轻量)' },
  { id: 'gemini-3.8-flash', name: '🔮 Gemini 3.8 Flash (新版预览)' },
  { id: 'gemini-3.7-flash', name: '🔮 Gemini 3.7 Flash' },
  { id: 'gemini-3.1-pro-preview', name: '🔬 Gemini 3.1 Pro Preview' },
  { id: '__custom__', name: '✏️ 手动输入其他模型...' },
];

const DEFAULT_AGY_MODELS = [
  { id: '', name: '✨ 跟随 agy CLI 默认配置（留空）' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
  { id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' },
  { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' },
  { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)' },
  { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  { id: '__custom__', name: '✏️ 手动输入其他模型...' },
];

const DEFAULT_OPEN_GROUPS = new Set(['security', 'backends', 'chat']);
let CACHED_AGY_MODELS = null;
let CACHED_CLOUD_MODELS = null;
let CACHED_SESSIONS = [];
let addSessionPromptCard = null;

function knownIdOptions(scope) {
  const map = new Map();
  for (const s of CACHED_SESSIONS) {
    const key = String(s.key || '');
    if (!key.startsWith(`${scope}:`)) continue;
    const id = key.slice(scope.length + 1).trim();
    if (!id) continue;
    const note = String(s.promptNote || s.label || '').trim();
    if (!map.has(id)) map.set(id, { id, note });
  }

  const wlPath = scope === 'private' ? ['security', 'allowedUsers'] : ['security', 'allowedGroups'];
  const wlEl = document.querySelector(`#form [data-path='${JSON.stringify(wlPath)}']`);
  const rawWl = wlEl
    ? wlEl.value
    : (Array.isArray(CONFIG?.security?.[wlPath[1]]) ? CONFIG.security[wlPath[1]].join(',') : '');
  for (const id of String(rawWl || '').split(/[,，\s\n]+/).map((x) => x.trim()).filter((x) => x && x !== '*')) {
    if (!map.has(id)) map.set(id, { id, note: '' });
  }

  for (const item of (CONFIG?.chat?.sessionPrompts || [])) {
    if (!item || typeof item !== 'object') continue;
    if (String(item.scope || '').trim() !== scope) continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const note = String(item.note || '').trim();
    if (!map.has(id)) map.set(id, { id, note });
    else if (note && !map.get(id).note) map.get(id).note = note;
  }

  const placeholder = scope === 'private' ? '选择私聊 QQ...' : '选择群号...';
  return [
    { id: '', name: placeholder, note: '' },
    ...[...map.values()].map((it) => ({
      id: it.id,
      name: it.note && it.note !== `群 ${it.id}` && it.note !== `私聊 ${it.id}` ? `${it.id} · ${it.note}` : it.id,
      note: it.note,
    })),
    { id: '__custom__', name: '✏️ 手动输入...', note: '' },
  ];
}

function syncIdSelect(sel, input, scope) {
  const options = knownIdOptions(scope);
  const val = input.value.trim();
  sel.innerHTML = '';
  let found = false;
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.name;
    if (opt.note) o.dataset.note = opt.note;
    if (opt.id === val) { o.selected = true; found = true; }
    sel.appendChild(o);
  }
  if (!found && val) {
    const curOpt = document.createElement('option');
    curOpt.value = val;
    curOpt.textContent = `当前: ${val}`;
    curOpt.selected = true;
    sel.insertBefore(curOpt, sel.firstChild);
  }
}

function refreshSessionIdDropdowns() {
  document.querySelectorAll('#form .sp-item').forEach((card) => {
    const selScope = card.querySelector('.sp-scope');
    const selId = card.querySelector('.sp-id-sel');
    const inpId = card.querySelector('.sp-id');
    if (selScope && selId && inpId) syncIdSelect(selId, inpId, selScope.value);
  });
}

function sessionModelOptions() {
  const activeEl = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'active'])}']`);
  const active = activeEl ? activeEl.value : (CONFIG?.backends?.active || 'agy');
  const head = [{ id: '', name: '✨ 跟随全局模型设置（留空）' }];
  const tail = [{ id: '__custom__', name: '✏️ 手动输入其他模型...' }];
  if (active === 'cloud') {
    const raw = CACHED_CLOUD_MODELS
      ? CACHED_CLOUD_MODELS.map((m) => ({ id: m.id, name: m.displayName || m.id }))
      : DEFAULT_MODELS.filter((m) => m.id !== '__custom__');
    return [...head, ...raw, ...tail];
  }
  const raw = CACHED_AGY_MODELS
    ? CACHED_AGY_MODELS.map((m) => ({ id: m.id, name: m.displayName && m.displayName !== m.id ? `${m.displayName} [${m.id}]` : m.id }))
    : DEFAULT_AGY_MODELS.filter((m) => m.id && m.id !== '__custom__');
  return [...head, ...raw, ...tail];
}

function syncSelectWithModelInput(sel, input, options) {
  sel.innerHTML = '';
  let found = false;
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.name || opt.displayName || opt.id;
    if (opt.id === input.value) { o.selected = true; found = true; }
    sel.appendChild(o);
  }
  if (!found && input.value) {
    const curOpt = document.createElement('option');
    curOpt.value = input.value;
    curOpt.textContent = `当前指定: ${input.value}`;
    curOpt.selected = true;
    sel.insertBefore(curOpt, sel.firstChild);
  }
}

function refreshSessionModelDropdowns() {
  const opts = sessionModelOptions();
  document.querySelectorAll('#form .sp-item').forEach((card) => {
    const sel = card.querySelector('.sp-model-sel');
    const inp = card.querySelector('.sp-model');
    if (sel && inp) syncSelectWithModelInput(sel, inp, opts);
  });
}

function hasEmbeddedEffort(modelId) {
  return /-(minimal|low|medium|high|xhigh|max)$/i.test(String(modelId || '').trim());
}

function currentFormBackend() {
  const el = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'active'])}']`);
  return el ? el.value : (CONFIG?.backends?.active || 'agy');
}

function currentFormGlobalAgyModel() {
  const el = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'agy', 'model'])}']`);
  return (el ? el.value : (CONFIG?.backends?.agy?.model || '')).trim();
}

function syncGlobalAgyEffortVisibility() {
  const effortEl = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'agy', 'effort'])}']`);
  const field = effortEl?.closest('.field');
  if (field) field.hidden = hasEmbeddedEffort(currentFormGlobalAgyModel());
}

function refreshSessionEffortVisibility() {
  document.querySelectorAll('#form .sp-item').forEach((card) => {
    card._syncEffortVisibility?.();
  });
}

function setDirty(dirty) {
  CONFIG_DIRTY = dirty;
  const ind = $('#dirty-indicator');
  if (!ind) return;
  ind.classList.toggle('is-dirty', dirty);
  const label = ind.querySelector('span:last-child');
  if (label) label.textContent = dirty ? '有未保存的修改' : '已同步';
}

function syncBackendGroupVisibility() {
  const activeEl = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'active'])}']`);
  const modeEl = document.querySelector(`#form [data-path='${JSON.stringify(['backends', 'agy', 'mode'])}']`);
  const active = activeEl ? activeEl.value : CONFIG?.backends?.active || 'cloud';
  const mode = modeEl ? modeEl.value : CONFIG?.backends?.agy?.mode || 'ssh';

  const applySub = (subPath, isOpen, isEffective = isOpen) => {
    const el = document.querySelector(`details.cfg-subgroup[data-subgroup="${subPath}"]`);
    if (!el) return;
    el.open = isOpen;
    el.classList.toggle('active-backend', isEffective);
    const badge = el.querySelector(':scope > summary .sub-active-tag');
    if (badge) badge.hidden = !isEffective;
  };
  applySub('backends.cloud', active === 'cloud', active === 'cloud');
  applySub('backends.agy', active === 'agy', active === 'agy');
  applySub('backends.agy.local', mode === 'local', active === 'agy' && mode === 'local');
  applySub('backends.agy.ssh', mode === 'ssh', active === 'agy' && mode === 'ssh');
  applySub('backends.agy.http', mode === 'http', active === 'agy' && mode === 'http');
}

function wrapSecretInput(input) {
  const wrap = document.createElement('div');
  wrap.className = 'secret-wrap';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'act secondary sm secret-toggle';
  btn.title = '切换明文/密文';
  btn.textContent = '👁️';
  btn.onclick = () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? '🙈' : '👁️';
  };
  wrap.appendChild(input);
  wrap.appendChild(btn);
  return wrap;
}

function buildModelSelector({ selectId, path, value, placeholder = '', presets, fetchLabel, fetchUrl, mapFetched, onChange }) {
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
  const sel = document.createElement('select');
  sel.id = selectId;
  sel.style.cssText = 'flex:1;min-width:220px';
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.path = JSON.stringify(path);
  input.value = value;
  if (placeholder) input.placeholder = placeholder;
  input.style.cssText = 'flex:1;min-width:180px';

  function syncDropdown(options) {
    sel.innerHTML = '';
    let found = false;
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.id;
      o.textContent = opt.name || opt.displayName || opt.id;
      if (opt.id === input.value) { o.selected = true; found = true; }
      sel.appendChild(o);
    }
    if (!found && input.value) {
      const curOpt = document.createElement('option');
      curOpt.value = input.value;
      curOpt.textContent = `当前模型: ${input.value}`;
      curOpt.selected = true;
      sel.insertBefore(curOpt, sel.firstChild);
    }
  }
  syncDropdown(presets);
  sel.onchange = () => {
    if (sel.value === '__custom__') input.focus();
    else { input.value = sel.value; setDirty(true); onChange?.(input.value); }
  };
  input.oninput = () => {
    let match = false;
    for (const opt of sel.options) {
      if (opt.value === input.value) { sel.value = opt.value; match = true; break; }
    }
    if (!match) sel.value = '__custom__';
    onChange?.(input.value);
  };

  const btnFetch = document.createElement('button');
  btnFetch.type = 'button';
  btnFetch.className = 'act secondary sm';
  btnFetch.textContent = fetchLabel;
  btnFetch.onclick = async () => {
    btnFetch.disabled = true;
    btnFetch.textContent = '正在获取...';
    try {
      const res = await api(fetchUrl);
      if (res.ok && res.models?.length) {
        if (fetchUrl === '/api/agy-models') CACHED_AGY_MODELS = res.models;
        else if (fetchUrl === '/api/models') CACHED_CLOUD_MODELS = res.models;
        syncDropdown(mapFetched(res.models));
        refreshSessionModelDropdowns();
        btnFetch.textContent = `✓ 成功获取 ${res.models.length} 个模型`;
        toast(`已获取 ${res.models.length} 个模型`, 'ok');
      } else {
        toast(res.error || '获取失败', 'err');
        btnFetch.textContent = fetchLabel;
      }
    } catch (err) {
      toast(`获取失败：${err.message}`, 'err');
      btnFetch.textContent = fetchLabel;
    } finally {
      btnFetch.disabled = false;
    }
  };
  row.append(sel, input, btnFetch);
  return row;
}

function buildForm(obj, host, prefix = []) {
  const keys = Object.keys(obj).filter((k) => k !== '_说明');
  for (const k of keys) {
    const v = obj[k];
    const p = [...prefix, k];
    const full = p.join('.');

    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const det = document.createElement('details');
      if (prefix.length === 0) {
        det.className = 'cfg-group';
        det.dataset.group = k;
        det.open = DEFAULT_OPEN_GROUPS.has(k);
        const sum = document.createElement('summary');
        sum.textContent = LABELS[full] || LABELS[k] || k;
        const body = document.createElement('div');
        body.className = 'cfg-body';
        det.appendChild(sum);
        det.appendChild(body);
        if (k === 'onebot') {
          const bar = document.createElement('div');
          bar.className = 'onebot-import-bar';
          const btnDiscover = document.createElement('button');
          btnDiscover.type = 'button';
          btnDiscover.className = 'act sm';
          btnDiscover.textContent = '🔍 自动探测 SnowLuma / NapCat 并一键填入';
          const btnPick = document.createElement('button');
          btnPick.type = 'button';
          btnPick.className = 'act secondary sm';
          btnPick.textContent = '📂 手动选择 onebot_*.json';
          const note = document.createElement('span');
          note.className = 'muted';
          note.style.fontSize = '12px';
          note.textContent = '自动读取 HTTP 服务端、反向 WS 客户端与 HTTP 上报的端口/路径/Token（需先在 SnowLuma 中配好保存）';

          const runDiscover = async (customPath = '', triggerBtn = btnDiscover) => {
            const origText = triggerBtn.textContent;
            btnDiscover.disabled = true;
            btnPick.disabled = true;
            triggerBtn.textContent = '探测中...';
            try {
              const q = customPath ? `?path=${encodeURIComponent(customPath)}` : '';
              const res = await api(`/api/onebot/discover${q}`);
              if (res.ok && res.items?.length) {
                openOneBotImportModal(res.items);
              } else {
                toast(res.error || '未发现可用的 SnowLuma / NapCat 配置文件', 'warn');
              }
            } catch (err) {
              toast(`探测失败：${err.message}`, 'err');
            } finally {
              btnDiscover.disabled = false;
              btnPick.disabled = false;
              triggerBtn.textContent = origText;
            }
          };

          btnDiscover.onclick = () => runDiscover('', btnDiscover);
          btnPick.onclick = async () => {
            btnDiscover.disabled = true;
            btnPick.disabled = true;
            btnPick.textContent = '请在窗口中选择...';
            try {
              const picked = await api('/api/onebot/pick-config', { method: 'POST' });
              if (picked.ok && picked.path) {
                await runDiscover(picked.path, btnPick);
                return;
              }
            } catch (err) {
              toast(`打开选择窗口失败：${err.message}`, 'err');
            } finally {
              btnDiscover.disabled = false;
              btnPick.disabled = false;
              btnPick.textContent = '📂 手动选择 onebot_*.json';
            }
          };

          bar.append(btnDiscover, btnPick, note);
          body.appendChild(bar);
        }
        buildForm(v, body, p);
        host.appendChild(det);
      } else {
        det.className = 'cfg-subgroup';
        det.dataset.subgroup = full;
        det.open = !full.startsWith('backends.');
        const sum = document.createElement('summary');
        const titleSpan = document.createElement('span');
        titleSpan.textContent = LABELS[full] || LABELS[k] || k;
        sum.appendChild(titleSpan);
        if (full === 'backends.cloud' || full === 'backends.agy' || full === 'backends.agy.local' || full === 'backends.agy.ssh' || full === 'backends.agy.http') {
          const tag = document.createElement('span');
          tag.className = 'tag ok sub-active-tag';
          tag.textContent = '当前生效';
          tag.hidden = true;
          tag.style.marginLeft = 'auto';
          sum.appendChild(tag);
        }
        const body = document.createElement('div');
        body.className = 'cfg-subbody';
        det.appendChild(sum);
        det.appendChild(body);
        buildForm(v, body, p);
        host.appendChild(det);
      }
      continue;
    }

    if (full === 'security.allowedUsersEnabled' || full === 'security.allowedGroupsEnabled') {
      continue;
    }

    const wrap = document.createElement('div');
    wrap.className = 'field';
    const lab = document.createElement('label');
    const cn = LABELS[full] || k;
    lab.innerHTML = `<span>${esc(cn)}</span><span class="muted" style="display:block;font-size:11px;font-family:ui-monospace,monospace">${esc(full)}</span>`;
    wrap.appendChild(lab);

    const right = document.createElement('div');

    if (full === 'backends.cloud.agent') {
      right.appendChild(buildModelSelector({
        selectId: 'sel-cloud-model-dropdown',
        path: p,
        value: v || 'antigravity-preview-09-2026',
        presets: DEFAULT_MODELS,
        fetchLabel: '🔄 从 API 获取全部模型',
        fetchUrl: '/api/models',
        mapFetched: (models) => [
          ...models.map((m) => ({ id: m.id, name: `${m.displayName || m.id}${m.description ? ` (${m.description.slice(0, 30)}...)` : ''}` })),
          { id: '__custom__', name: '✏️ 手动输入其他模型...' },
        ],
      }));
    } else if (full === 'backends.agy.model') {
      right.appendChild(buildModelSelector({
        selectId: 'sel-agy-model-dropdown',
        path: p,
        value: v || '',
        placeholder: '留空表示使用 agy 默认模型',
        presets: DEFAULT_AGY_MODELS,
        fetchLabel: '🔄 从 agy CLI 获取模型',
        fetchUrl: '/api/agy-models',
        mapFetched: (models) => [
          { id: '', name: '✨ 跟随 agy CLI 默认配置（留空）' },
          ...models.map((m) => ({ id: m.id, name: m.displayName && m.displayName !== m.id ? `${m.displayName} [${m.id}]` : m.id })),
          { id: '__custom__', name: '✏️ 手动输入其他模型...' },
        ],
        onChange: () => {
          syncGlobalAgyEffortVisibility();
          refreshSessionEffortVisibility();
        },
      }));
    } else if (full === 'backends.active') {
      const sel = document.createElement('select');
      sel.dataset.path = JSON.stringify(p);
      sel.innerHTML = '<option value="cloud">官方云端接口 (Gemini / Antigravity)</option><option value="agy">agy CLI (本机 / 远程)</option>';
      sel.value = v || 'cloud';
      sel.onchange = () => {
        syncBackendGroupVisibility();
        refreshSessionModelDropdowns();
        refreshSessionEffortVisibility();
        setDirty(true);
      };
      right.appendChild(sel);
    } else if (full === 'backends.cloud.thinkingLevel') {
      const sel = document.createElement('select');
      sel.dataset.path = JSON.stringify(p);
      sel.innerHTML = `
        <option value="auto">自动 / 遵循模型默认 (auto)</option>
        <option value="minimal">极简思考 (minimal - 极速响应，推荐日常聊天)</option>
        <option value="low">轻度思考 (low - 适度思考，兼顾逻辑与速度)</option>
        <option value="medium">中度思考 (medium - 平衡推理)</option>
        <option value="high">深度思考 (high - 长考长推理，复杂逻辑专用)</option>
      `;
      sel.value = v || 'low';
      right.appendChild(sel);
    } else if (full === 'backends.agy.effort') {
      const sel = document.createElement('select');
      sel.dataset.path = JSON.stringify(p);
      sel.innerHTML = `
        <option value="auto">自动 / 遵循 agy 默认 (auto)</option>
        <option value="low">低 (low - 快速简练，推荐 QQ 聊天)</option>
        <option value="medium">中 (medium - 标准推理强度)</option>
        <option value="high">高 (high - 深度推理)</option>
        <option value="xhigh">极高 (xhigh)</option>
        <option value="max">最大 (max - 最大限度长考)</option>
      `;
      sel.value = v || 'low';
      right.appendChild(sel);
    } else if (full === 'backends.agy.mode') {
      const sel = document.createElement('select');
      sel.dataset.path = JSON.stringify(p);
      sel.innerHTML = '<option value="local">local 本机直跑 (本机 agy CLI，免 SSH)</option><option value="ssh">ssh 直连 (推荐，原生高安全)</option><option value="http">http 包装服务 (需自建 HTTP 隧道)</option>';
      sel.value = v || 'ssh';
      sel.onchange = () => { syncBackendGroupVisibility(); refreshSessionModelDropdowns(); setDirty(true); };
      right.appendChild(sel);
    } else if (full === 'backends.agy.ssh.keyPath') {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
      const input = document.createElement('input');
      input.dataset.path = JSON.stringify(p);
      input.type = 'text';
      input.value = v || '';
      input.placeholder = '如 C:\\Users\\xxx\\.ssh\\id_ed25519 (必须为私钥文件)';
      input.style.cssText = 'flex:1;min-width:240px';

      const btnBrowse = document.createElement('button');
      btnBrowse.type = 'button';
      btnBrowse.className = 'act secondary sm';
      btnBrowse.textContent = '📂 窗口选择私钥...';
      btnBrowse.onclick = async () => {
        btnBrowse.disabled = true;
        btnBrowse.textContent = '请在弹出的窗口中选择...';
        try {
          const res = await api('/api/pick-key', { method: 'POST' });
          if (res.ok && res.path) { input.value = res.path; setDirty(true); toast('已填入所选私钥', 'ok'); }
        } catch (err) {
          toast(`打开选择窗口失败：${err.message}`, 'err');
        } finally {
          btnBrowse.disabled = false;
          btnBrowse.textContent = '📂 窗口选择私钥...';
        }
      };

      const btnDetect = document.createElement('button');
      btnDetect.type = 'button';
      btnDetect.className = 'act secondary sm';
      btnDetect.textContent = '🔍 探测本机 ~/.ssh';
      btnDetect.onclick = async () => {
        btnDetect.disabled = true;
        btnDetect.textContent = '探测中...';
        try {
          const res = await api('/api/detect-keys');
          if (res.ok && res.keys?.length) {
            if (res.keys.length === 1) {
              input.value = res.keys[0].path;
              setDirty(true);
              toast(`已自动填入私钥：${res.keys[0].name}`, 'ok');
            } else {
              const picked = await pickDialog({
                title: '选择本机 SSH 私钥',
                message: '在 ~/.ssh 下找到以下多个私钥文件，请选择一个：',
                items: res.keys.map((k) => ({ label: `${k.name} (${k.path})`, value: k.path })),
              });
              if (picked) { input.value = picked.value; setDirty(true); toast('已填入所选私钥', 'ok'); }
            }
          } else {
            toast(res.error || '未在 ~/.ssh 目录下发现可用私钥', 'warn');
          }
        } catch (err) {
          toast(`探测失败：${err.message}`, 'err');
        } finally {
          btnDetect.disabled = false;
          btnDetect.textContent = '🔍 探测本机 ~/.ssh';
        }
      };
      row.append(input, btnBrowse, btnDetect);
      right.appendChild(row);
    } else if (full === 'security.allowedUsers' || full === 'security.allowedGroups') {
      const enabledKey = full === 'security.allowedUsers' ? 'allowedUsersEnabled' : 'allowedGroupsEnabled';
      const enabledPath = [...p.slice(0, -1), enabledKey];
      let enabledVal = true;
      let cur2 = CONFIG;
      for (const k2 of enabledPath) cur2 = cur2?.[k2];
      if (typeof cur2 === 'boolean') enabledVal = cur2;

      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
      const swLabel = document.createElement('label');
      swLabel.className = 'sw';
      swLabel.style.cssText = 'flex-shrink:0;font-size:12px;padding:5px 10px';
      const swCb = document.createElement('input');
      swCb.type = 'checkbox';
      swCb.checked = enabledVal;
      swCb.dataset.path = JSON.stringify(enabledPath);
      swLabel.append(swCb, ' 启用');

      const input = document.createElement('input');
      input.dataset.path = JSON.stringify(p);
      input.dataset.array = '1';
      input.type = 'text';
      input.value = Array.isArray(v) ? v.join(', ') : (v || '');
      input.style.cssText = 'flex:1;min-width:180px';
      input.disabled = !enabledVal;
      input.style.opacity = enabledVal ? '1' : '0.45';
      swCb.onchange = () => {
        input.disabled = !swCb.checked;
        input.style.opacity = swCb.checked ? '1' : '0.45';
        setDirty(true);
      };
      input.addEventListener('input', refreshSessionIdDropdowns);
      row.append(swLabel, input);
      right.appendChild(row);
    } else if (full === 'chat.systemPrompt') {
      const textarea = document.createElement('textarea');
      textarea.dataset.path = JSON.stringify(p);
      textarea.value = v || '';
      textarea.rows = 6;
      textarea.style.cssText = 'min-height:140px;line-height:1.6;white-space:pre-wrap;word-break:break-all;font-family:inherit';
      right.appendChild(textarea);
    } else if (full === 'chat.sessionPrompts') {
      wrap.style.alignItems = 'start';
      const box = document.createElement('div');
      box.dataset.path = JSON.stringify(p);
      box.dataset.sessionPrompts = '1';
      const listWrap = document.createElement('div');
      const btnBar = document.createElement('div');
      btnBar.className = 'inline';
      btnBar.style.marginTop = '4px';

      function addItem(item = { scope: 'group', id: '', note: '', model: '', effort: '', prompt: '' }, markDirty = false) {
        const card = document.createElement('div');
        card.className = 'sp-item';
        const top = document.createElement('div');
        top.className = 'inline';
        top.style.width = '100%';

        const selScope = document.createElement('select');
        selScope.className = 'sp-scope';
        selScope.style.width = '105px';
        selScope.innerHTML = '<option value="private">私聊 QQ</option><option value="group">群聊</option>';
        selScope.value = item.scope === 'private' ? 'private' : 'group';

        const selId = document.createElement('select');
        selId.className = 'sp-id-sel';
        selId.style.cssText = 'width:165px;min-width:130px';

        const inpId = document.createElement('input');
        inpId.type = 'text';
        inpId.className = 'sp-id';
        inpId.style.cssText = 'width:135px;min-width:105px';
        inpId.value = item.id || '';
        syncIdSelect(selId, inpId, selScope.value);

        const inpNote = document.createElement('input');
        inpNote.type = 'text';
        inpNote.className = 'sp-note';
        inpNote.placeholder = '备注（可选，如：测试群）';
        inpNote.style.cssText = 'flex:1;min-width:105px';
        inpNote.value = item.note || '';

        const badge = document.createElement('span');
        badge.className = 'tag';

        const btnCopyGlobal = document.createElement('button');
        btnCopyGlobal.type = 'button';
        btnCopyGlobal.className = 'act secondary sm';
        btnCopyGlobal.textContent = '📋 复制全局人设';

        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'act danger sm';
        btnDel.textContent = '删除';

        const modelRow = document.createElement('div');
        modelRow.className = 'inline';
        modelRow.style.cssText = 'width:100%;margin-top:8px';

        const selModel = document.createElement('select');
        selModel.className = 'sp-model-sel';
        selModel.style.cssText = 'flex:1;min-width:190px';

        const inpModel = document.createElement('input');
        inpModel.type = 'text';
        inpModel.className = 'sp-model';
        inpModel.placeholder = '专属模型（留空跟随全局）';
        inpModel.style.cssText = 'flex:1;min-width:160px';
        inpModel.value = item.model || '';
        syncSelectWithModelInput(selModel, inpModel, sessionModelOptions());

        const selEffort = document.createElement('select');
        selEffort.className = 'sp-effort';
        selEffort.style.cssText = 'width:170px;min-width:140px';
        selEffort.innerHTML = `
          <option value="">思考强度：跟随全局</option>
          <option value="auto">思考强度：自动 (auto)</option>
          <option value="minimal">思考强度：极简 (minimal)</option>
          <option value="low">思考强度：低 (low)</option>
          <option value="medium">思考强度：中 (medium)</option>
          <option value="high">思考强度：高 (high)</option>
          <option value="xhigh">思考强度：极高 (xhigh)</option>
          <option value="max">思考强度：最大 (max)</option>
        `;
        selEffort.value = item.effort || '';

        const ta = document.createElement('textarea');
        ta.className = 'sp-prompt';
        ta.rows = 3;
        ta.placeholder = '在此填写该私聊/群聊的专属人设提示词；留空则以全局「系统人设提示词」为准...';
        ta.value = item.prompt || '';
        ta.style.cssText = 'margin-top:8px;min-height:80px;line-height:1.6;white-space:pre-wrap;word-break:break-all;font-family:inherit';

        function syncState() {
          const s = selScope.value === 'private' ? 'private' : 'group';
          const id = inpId.value.trim();
          card.dataset.spKey = `${s}:${id}`;
          inpId.placeholder = s === 'private' ? '输入私聊 QQ 号' : '输入群号';

          const active = currentFormBackend();
          const effectiveModel = inpModel.value.trim() || (active === 'agy' ? currentFormGlobalAgyModel() : '');
          const hideEffort = active === 'agy' && hasEmbeddedEffort(effectiveModel);
          selEffort.hidden = hideEffort;

          const overrides = [];
          if (inpModel.value.trim()) overrides.push('模型');
          if (!hideEffort && selEffort.value) overrides.push('强度');
          if (ta.value.trim()) overrides.push('人设');
          if (!id) {
            badge.className = 'tag';
            badge.textContent = '待填号码';
          } else if (overrides.length) {
            badge.className = 'tag replied';
            badge.textContent = `专属：${overrides.join(' + ')}`;
          } else {
            badge.className = 'tag skip';
            badge.textContent = '留空 · 全部跟随全局';
          }
        }
        card._syncEffortVisibility = syncState;

        selModel.onchange = () => {
          if (selModel.value === '__custom__') inpModel.focus();
          else { inpModel.value = selModel.value; syncState(); setDirty(true); }
        };
        inpModel.oninput = () => {
          let match = false;
          for (const opt of selModel.options) {
            if (opt.value === inpModel.value) { selModel.value = opt.value; match = true; break; }
          }
          if (!match) selModel.value = '__custom__';
          syncState();
          setDirty(true);
        };
        selEffort.onchange = () => { syncState(); setDirty(true); };
        selScope.onchange = () => {
          syncIdSelect(selId, inpId, selScope.value);
          syncState();
          setDirty(true);
        };
        selId.onchange = () => {
          if (selId.value === '__custom__') {
            inpId.focus();
            return;
          }
          inpId.value = selId.value;
          const optNote = selId.selectedOptions?.[0]?.dataset?.note || '';
          if (!inpNote.value.trim() && optNote && optNote !== `群 ${selId.value}` && optNote !== `私聊 ${selId.value}`) {
            inpNote.value = optNote;
          }
          syncState();
          setDirty(true);
        };
        inpId.oninput = () => {
          const val = inpId.value.trim();
          let match = false;
          for (const opt of selId.options) {
            if (opt.value === val) { selId.value = opt.value; match = true; break; }
          }
          if (!match && val) selId.value = '__custom__';
          else if (!val) selId.value = '';
          syncState();
          setDirty(true);
        };
        inpNote.oninput = () => setDirty(true);
        ta.oninput = () => { syncState(); setDirty(true); };

        btnCopyGlobal.onclick = async () => {
          const globalEl = document.querySelector(`#form [data-path='${JSON.stringify(['chat', 'systemPrompt'])}']`);
          const globalText = globalEl ? globalEl.value : (CONFIG?.chat?.systemPrompt || '');
          if (ta.value.trim()) {
            const ok = await confirmDialog({
              title: '覆盖确认',
              message: '当前已有提示词内容，确定用全局人设覆盖吗？',
              confirmText: '确定覆盖',
            });
            if (!ok) return;
          }
          ta.value = globalText;
          syncState();
          setDirty(true);
          toast('已复制全局人设内容，请按需微调后保存', 'info');
        };

        btnDel.onclick = () => { card.remove(); setDirty(true); };

        top.append(selScope, selId, inpId, inpNote, badge, btnCopyGlobal, btnDel);
        modelRow.append(selModel, inpModel, selEffort);
        card.append(top, modelRow, ta);
        syncState();
        listWrap.appendChild(card);
        if (markDirty) setDirty(true);
        return card;
      }

      addSessionPromptCard = (item, markDirty = true) => addItem(item, markDirty);

      for (const item of (Array.isArray(v) ? v : [])) {
        if (item && typeof item === 'object') addItem(item, false);
      }

      const btnAdd = document.createElement('button');
      btnAdd.type = 'button';
      btnAdd.className = 'act secondary sm';
      btnAdd.textContent = '+ 添加单独配置';
      btnAdd.onclick = () => {
        const card = addItem({ scope: 'group', id: '', note: '', model: '', effort: '', prompt: '' }, true);
        card.querySelector('.sp-id-sel')?.focus();
      };

      const btnFromWl = document.createElement('button');
      btnFromWl.type = 'button';
      btnFromWl.className = 'act secondary sm';
      btnFromWl.textContent = '⚡ 从白名单带出';
      btnFromWl.onclick = () => {
        const splitIds = (raw) => String(raw || '').split(/[,，\s\n]+/).map((s) => s.trim()).filter((s) => s && s !== '*');
        const usersEl = document.querySelector(`#form [data-path='${JSON.stringify(['security', 'allowedUsers'])}']`);
        const groupsEl = document.querySelector(`#form [data-path='${JSON.stringify(['security', 'allowedGroups'])}']`);
        const existing = new Set([...listWrap.querySelectorAll('.sp-item')].map((row) => row.dataset.spKey));
        let added = 0;
        for (const id of splitIds(usersEl?.value)) {
          if (!existing.has(`private:${id}`)) { addItem({ scope: 'private', id, note: '', prompt: '' }, true); existing.add(`private:${id}`); added++; }
        }
        for (const id of splitIds(groupsEl?.value)) {
          if (!existing.has(`group:${id}`)) { addItem({ scope: 'group', id, note: '', prompt: '' }, true); existing.add(`group:${id}`); added++; }
        }
        toast(added ? `已从白名单带出 ${added} 个会话` : '白名单中的号码已全部存在或为空', added ? 'ok' : 'info');
      };

      const btnFromSessions = document.createElement('button');
      btnFromSessions.type = 'button';
      btnFromSessions.className = 'act secondary sm';
      btnFromSessions.textContent = '💬 从已有会话带出';
      btnFromSessions.onclick = async () => {
        try {
          const j = await api('/api/sessions');
          const existing = new Set([...listWrap.querySelectorAll('.sp-item')].map((row) => row.dataset.spKey));
          let added = 0;
          for (const s of (j.sessions || [])) {
            const [sc, ...rest] = String(s.key || '').split(':');
            const sid = rest.join(':');
            if ((sc === 'private' || sc === 'group') && sid && !existing.has(`${sc}:${sid}`)) {
              addItem({ scope: sc, id: sid, note: s.label || '', prompt: '' }, true);
              existing.add(`${sc}:${sid}`);
              added++;
            }
          }
          toast(added ? `已从已有会话带出 ${added} 个条目` : '已有会话全部存在或暂无会话记录', added ? 'ok' : 'info');
        } catch (err) {
          toast(`读取会话失败：${err.message}`, 'err');
        }
      };

      btnBar.append(btnAdd, btnFromWl, btnFromSessions);
      box.append(listWrap, btnBar);
      right.appendChild(box);
    } else {
      const input = document.createElement('input');
      input.dataset.path = JSON.stringify(p);
      if (Array.isArray(v)) { input.type = 'text'; input.dataset.array = '1'; input.value = v.join(', '); }
      else if (typeof v === 'boolean') { input.type = 'checkbox'; input.checked = v; input.style.width = 'auto'; }
      else if (typeof v === 'number') { input.type = 'number'; input.value = v; }
      else if (SECRET_KEYS.has(full)) { input.type = 'password'; input.value = v; }
      else { input.type = 'text'; input.value = v; }
      right.appendChild(SECRET_KEYS.has(full) ? wrapSecretInput(input) : input);
    }

    if (HINTS[full]) {
      const h = document.createElement('div');
      h.className = 'hint';
      h.textContent = HINTS[full];
      right.appendChild(h);
    }
    wrap.append(right);
    host.appendChild(wrap);
  }
}

function buildConfigNav(cfg) {
  const nav = $('#cfg-nav');
  if (!nav) return;
  const groups = Object.keys(cfg).filter((k) => k !== '_说明' && cfg[k] && typeof cfg[k] === 'object' && !Array.isArray(cfg[k]));
  nav.innerHTML = groups.map((k) => `<button type="button" data-jump-group="${esc(k)}">${esc((LABELS[k] || k).replace(/\s*\([^)]*\)$/, ''))}</button>`).join('');
}

$('#cfg-nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-jump-group]');
  if (!b) return;
  const det = document.querySelector(`details.cfg-group[data-group="${b.dataset.jumpGroup}"]`);
  if (!det) return;
  det.open = true;
  det.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('#btn-cfg-expand').onclick = () => {
  document.querySelectorAll('#form details').forEach((d) => { d.open = true; });
};
$('#btn-cfg-collapse').onclick = () => {
  document.querySelectorAll('#form details').forEach((d) => { d.open = false; });
};

function collectForm() {
  const out = {};
  for (const el of document.querySelectorAll('#form [data-path]')) {
    const p = JSON.parse(el.dataset.path);
    let cur = out;
    for (let i = 0; i < p.length - 1; i++) { cur[p[i]] = cur[p[i]] || {}; cur = cur[p[i]]; }
    const key = p[p.length - 1];
    if (el.dataset.sessionPrompts === '1') {
      cur[key] = [...el.querySelectorAll('.sp-item')].map((row) => ({
        scope: row.querySelector('.sp-scope')?.value === 'group' ? 'group' : 'private',
        id: (row.querySelector('.sp-id')?.value || '').trim(),
        note: (row.querySelector('.sp-note')?.value || '').trim(),
        model: (row.querySelector('.sp-model')?.value || '').trim(),
        effort: row.querySelector('.sp-effort')?.hidden ? '' : (row.querySelector('.sp-effort')?.value || ''),
        prompt: row.querySelector('.sp-prompt')?.value || '',
      })).filter((item) => item.id || item.prompt.trim() || item.model || item.effort || item.note);
    } else if (el.type === 'checkbox') cur[key] = el.checked;
    else if (el.type === 'number') cur[key] = Number(el.value);
    else if (el.dataset.array === '1') cur[key] = el.value.split(/[,，\s\n]+/).map((s) => s.trim()).filter(Boolean);
    else cur[key] = el.value;
  }
  return out;
}

$('#form').addEventListener('input', () => setDirty(true));
$('#form').addEventListener('change', () => setDirty(true));

async function loadConfig() {
  const j = await api('/api/config');
  CONFIG = j.config;
  const host = $('#form');
  host.innerHTML = '';
  buildConfigNav(CONFIG);
  buildForm(CONFIG, host);
  for (const el of host.querySelectorAll('[data-path]')) {
    const p = JSON.parse(el.dataset.path);
    let cur = CONFIG;
    for (const k of p) cur = cur?.[k];
    if (Array.isArray(cur) && !el.dataset.sessionPrompts) el.dataset.array = '1';
  }
  syncBackendGroupVisibility();
  syncGlobalAgyEffortVisibility();
  refreshSessionEffortVisibility();
  setDirty(false);
  $('#setup').innerHTML = `<ol>${j.setup.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol><h3>注意事项</h3><ul>${j.setup.notes.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>`;
}

async function saveConfig() {
  try {
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify(collectForm()) });
    CONFIG = r.config;
    setDirty(false);
    $('#save-msg').textContent = `上次保存：${fmt(Date.now())}`;
    toast('配置已保存并热更新', 'ok');
    loadState();
  } catch (e) {
    $('#save-msg').textContent = `保存失败：${e.message}`;
    toast(`保存失败：${e.message}`, 'err');
  }
}

$('#btn-save').onclick = saveConfig;
$('#btn-reload').onclick = async () => {
  if (CONFIG_DIRTY) {
    const ok = await confirmDialog({
      title: '放弃未保存的修改？',
      message: '当前配置页有未保存的编辑内容，重新载入将覆盖它们。',
      confirmText: '重新载入',
      danger: true,
    });
    if (!ok) return;
  }
  await loadConfig();
  toast('已重新载入配置', 'info');
};

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && ACTIVE_TAB === 'config') {
    e.preventDefault();
    saveConfig();
  }
});

async function jumpToSessionPrompt(scope, id, note = '') {
  if (!CONFIG) await loadConfig();
  switchTab('config');
  const chatGroup = document.querySelector('details.cfg-group[data-group="chat"]');
  if (chatGroup) chatGroup.open = true;
  const targetKey = `${scope}:${id}`;
  let card = [...document.querySelectorAll('.sp-item')].find((el) => el.dataset.spKey === targetKey);
  if (!card && typeof addSessionPromptCard === 'function') {
    card = addSessionPromptCard({ scope, id, note, prompt: '' }, true);
  }
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('sp-highlight');
    setTimeout(() => card.classList.remove('sp-highlight'), 1800);
    card.querySelector('.sp-prompt')?.focus();
  }
}

/* ---------------- 会话页 ---------------- */
function renderSessionInspectBanner() {
  const banner = $('#sessions-inspect-banner');
  if (!banner) return;
  if (!REMOTE_SETTINGS_INFO) { banner.hidden = true; return; }
  const { remoteSettings, globalAgy, remoteError, activeBackend } = REMOTE_SETTINGS_INFO;
  banner.hidden = false;
  if (remoteError && !Object.keys(remoteSettings || {}).length) {
    banner.className = 'issues';
    banner.textContent = `远端探测提示：${remoteError}`;
    return;
  }
  const rsEffort = remoteSettings?.default_effort || '(未设置)';
  const rsModel = remoteSettings?.default_model || remoteSettings?.model || '(CLI 自动分配)';
  const gModel = globalAgy?.model || '(未固定，使用 CLI 默认)';
  const gEffort = globalAgy?.effort || 'auto';
  const hasMismatch = [...SESSION_INSPECT_MAP.values()].some((v) => v.mismatch);
  banner.className = hasMismatch ? 'issues' : 'issues clean';
  banner.innerHTML = `
    <div><b>远端 CLI 默认设置：</b>模型 <code>${esc(rsModel)}</code>，思考强度 <code>${esc(rsEffort)}</code> ｜ <b>本地全局 (${esc(activeBackend)})：</b>模型 <code>${esc(gModel)}</code>，强度 <code>${esc(gEffort)}</code></div>
    ${remoteError ? `<div class="muted" style="margin-top:4px">部分警告：${esc(remoteError)}</div>` : ''}
  `;
}

async function loadSessions() {
  const j = await api('/api/sessions');
  const list = j.sessions || [];
  CACHED_SESSIONS = list;
  refreshSessionIdDropdowns();
  renderSessionInspectBanner();
  $('#sessions').innerHTML = list.length
    ? `<table class="sessions-table">
        <tr><th class="col-session">会话</th><th class="col-note">备注</th><th class="col-override">专属覆盖</th><th class="col-remote">远端实际模型 / 强度</th><th class="col-turns">轮次</th><th class="col-active">最近活跃</th><th class="col-backend">后端 ID</th><th class="col-actions">操作</th></tr>
        ${list.map((s) => {
          const [sc, ...keyRest] = String(s.key || '').split(':');
          const keyHtml = keyRest.length ? `${esc(sc)}:<br>${esc(keyRest.join(':'))}` : esc(s.key);
          const noteText = s.promptNote || s.label || '-';
          const backends = Object.entries(s.backends || {}).map(([k, v]) => `${esc(k)}:<br>${esc(v.id || '-')}`).join('<br>');
          const tags = [];
          if (s.modelSource === 'custom') tags.push(`<span class="tag replied multiline">模型:<br>${esc(s.model || '自定义')}</span>`);
          if (!s.effortEmbedded && s.effortSource === 'custom') tags.push(`<span class="tag replied">强度: ${esc(s.effort)}</span>`);
          if (s.promptSource === 'custom') tags.push('<span class="tag replied">专属人设</span>');
          if (!tags.length) tags.push('<span class="tag skip">全局默认</span>');

          const warmSet = new Set((STATE?.warmSessions || []).map((w) => w.key));
          const isWarm = warmSet.has(s.key);
          const insp = SESSION_INSPECT_MAP.get(s.key);
          let inspectHtml = '<span class="muted">未查询</span>';
          if (insp) {
            const { remote, local, mismatch } = insp;
            if (remote?.found && remote?.model) {
              inspectHtml = `
                <div class="mono">${esc(remote.model)}</div>
                <div class="inline" style="margin-top:4px;gap:5px">
                  <span class="tag ${mismatch ? 'warn' : 'ok'}">实际强度: ${esc(remote.effort || '未知')}</span>
                  ${remote.sizeMB != null ? `<span class="tag skip">📦 ${esc(remote.sizeMB)} MB</span>` : ''}
                  ${mismatch ? '<span class="tag warn">⚠️ 与本地配置不一致</span>' : ''}
                </div>
                <div class="muted" style="margin-top:3px">下次将发: ${esc(local?.model || 'CLI默认')} / ${esc(local?.effort || 'auto')}</div>
              `;
            } else if (remote?.error) {
              inspectHtml = `<span class="tag error multiline">查询异常: ${esc(remote.error)}</span>`;
            } else {
              inspectHtml = '<span class="muted">远端暂无 agy 会话库</span>';
            }
          }

          return `
            <tr>
              <td class="mono col-session">${keyHtml}${isWarm ? '<br><span class="tag ok" style="margin-top:4px" title="SSH agy 常驻保活中，免冷启动">🔥 常驻</span>' : ''}</td>
              <td class="col-note">${esc(noteText)}</td>
              <td class="col-override"><div class="inline" style="gap:5px">${tags.join('')}</div></td>
              <td class="col-remote">${inspectHtml}</td>
              <td class="col-turns">${s.turns}</td>
              <td class="col-active">${fmt(s.lastActive)}</td>
              <td class="mono col-backend">${backends || '-'}</td>
              <td class="col-actions">
                <div class="act-group">
                  <button type="button" class="act secondary sm" data-action="inspect-session" data-key="${esc(s.key)}">🔍 查模型</button>
                  <button type="button" class="act secondary sm" data-action="compact-session" data-key="${esc(s.key)}" title="总结当前对话记忆并开启新会话，大幅减轻长会话延迟">🧹 瘦身</button>
                  <button type="button" class="act secondary sm" data-action="edit-prompt" data-key="${esc(s.key)}" data-note="${esc(s.label || '')}">专属配置</button>
                  <button type="button" class="act secondary sm" data-action="jump-audit" data-query="${esc(s.key)}">看审计</button>
                  <button type="button" class="act danger sm" data-action="del-session" data-key="${esc(s.key)}">清除</button>
                </div>
              </td>
            </tr>`;
        }).join('')}
      </table>`
    : '<p class="muted">暂无会话。</p>';
}

async function inspectSessions(targetKey = '') {
  const q = targetKey ? `?key=${encodeURIComponent(targetKey)}` : '';
  const r = await api(`/api/sessions/inspect${q}`);
  REMOTE_SETTINGS_INFO = {
    remoteSettings: r.remoteSettings,
    globalAgy: r.globalAgy,
    remoteError: r.remoteError,
    activeBackend: r.activeBackend,
  };
  for (const it of (r.items || [])) {
    SESSION_INSPECT_MAP.set(it.key, { ...it, checkedAt: Date.now() });
  }
  await loadSessions();
  if (r.remoteError) {
    toast(`查询完成（有警告）：${r.remoteError}`, 'warn', 4500);
  } else if (targetKey && r.items?.[0]) {
    const it = r.items[0];
    toast(
      it.remote?.model
        ? `${it.key} 远端实际：${it.remote.model}${it.remote.effort ? ` (${it.remote.effort})` : ''}`
        : `${it.key} 暂未查到远端模型记录`,
      'ok',
    );
  } else {
    toast(`已查询 ${(r.items || []).length} 个会话的远端实际模型与强度`, 'ok');
  }
}

$('#sessions').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const act = btn.dataset.action;
  const key = btn.dataset.key || '';
  if (act === 'inspect-session') {
    btn.disabled = true;
    btn.textContent = '查询中...';
    try { await inspectSessions(key); }
    catch (err) { toast(`查询失败：${err.message}`, 'err'); }
    finally { btn.disabled = false; btn.textContent = '🔍 查模型'; }
  } else if (act === 'compact-session') {
    const ok = await confirmDialog({
      title: '执行会话摘要瘦身',
      message: `将先在 ${key} 的旧会话里总结近期记忆，再开启全新会话注入背景并自动更新此处的会话 ID（旧远端 .db 不会被删除）。确认继续？`,
      confirmText: '开始瘦身',
    });
    if (!ok) return;
    btn.disabled = true;
    btn.textContent = '瘦身中...';
    try {
      const r = await api('/api/sessions/compact', { method: 'POST', body: JSON.stringify({ key }) });
      SESSION_INSPECT_MAP.delete(key);
      toast(`瘦身完成（${(r.durationMs / 1000).toFixed(1)}s）：已切换新会话 ${String(r.newConversation || '').slice(0, 8)}`, 'ok', 5000);
      await loadSessions();
      loadState();
    } catch (err) {
      toast(`瘦身失败（原会话已保留）：${err.message}`, 'err', 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = '🧹 瘦身';
    }
  } else if (act === 'del-session') {
    const ok = await confirmDialog({
      title: '清除会话上下文',
      message: `确定要清除 ${key} 的上下文记录吗？下次对话将开启全新上下文。`,
      confirmText: '确认清除',
      danger: true,
    });
    if (!ok) return;
    await api(`/api/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' });
    SESSION_INSPECT_MAP.delete(key);
    toast(`已清除会话 ${key}`, 'ok');
    loadSessions();
    loadState();
  } else if (act === 'edit-prompt') {
    const [scope, ...rest] = key.split(':');
    await jumpToSessionPrompt(scope === 'private' ? 'private' : 'group', rest.join(':'), btn.dataset.note || '');
  } else if (act === 'jump-audit') {
    jumpToAuditFilter(btn.dataset.query || '');
  }
});

$('#btn-sessions-inspect').onclick = async () => {
  const btn = $('#btn-sessions-inspect');
  btn.disabled = true;
  btn.textContent = '正在查询远端...';
  try { await inspectSessions(''); }
  catch (err) { toast(`查询失败：${err.message}`, 'err'); }
  finally { btn.disabled = false; btn.textContent = '🔍 查询全部会话实际模型/强度'; }
};
$('#btn-sessions').onclick = loadSessions;
$('#btn-sessions-reset').onclick = async () => {
  const ok = await confirmDialog({
    title: '清空全部会话',
    message: '确定清空全部会话？所有私聊与群聊上下文都会从头开始。',
    confirmText: '清空全部',
    danger: true,
  });
  if (!ok) return;
  const r = await api('/api/sessions', { method: 'POST', body: '{"reset":true}' });
  SESSION_INSPECT_MAP.clear();
  toast(`已清空 ${r.cleared || 0} 个会话`, 'ok');
  loadSessions();
  loadState();
};

/* ---------------- 运行日志（过滤 + 搜索） ---------------- */
function renderLogs() {
  const kw = ($('#log-search')?.value || '').trim().toLowerCase();
  const filtered = LOG_DATA.slice().reverse().filter((l) => {
    if (LOG_LEVEL !== 'all' && l.level !== LOG_LEVEL) return false;
    if (!kw) return true;
    const raw = `${l.t} ${l.level} ${l.message} ${l.extra ? (typeof l.extra === 'string' ? l.extra : JSON.stringify(l.extra)) : ''}`.toLowerCase();
    return raw.includes(kw);
  });
  $('#logs').innerHTML = filtered.length
    ? filtered.map((l) => `<div class="log ${esc(l.level)}">[${esc(l.t)}] [${esc(l.level)}] ${esc(l.message)}${l.extra ? ' ' + esc(typeof l.extra === 'string' ? l.extra : JSON.stringify(l.extra)) : ''}</div>`).join('')
    : '<p class="muted">没有匹配的运行日志。</p>';
}

async function loadLogs() {
  const j = await api('/api/logs?limit=300');
  LOG_DATA = j.logs || [];
  renderLogs();
}

$('#log-levels').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-level]');
  if (!b) return;
  LOG_LEVEL = b.dataset.level;
  document.querySelectorAll('#log-levels button').forEach((x) => x.classList.toggle('active', x === b));
  renderLogs();
});
$('#log-search').addEventListener('input', renderLogs);
$('#btn-logs').onclick = loadLogs;

/* ---------------- 审计日志（结构化表格 + 展开 + 筛选） ---------------- */
const STAGE_BADGE = {
  inbound: { label: '入站', cls: '' },
  backend: { label: '模型', cls: '' },
  outbound: { label: '回传', cls: 'replied' },
  error: { label: '错误', cls: 'error' },
  config: { label: '配置', cls: 'warn' },
  'dry-run': { label: '试运行', cls: 'warn' },
  cancel: { label: '取消', cls: 'warn' },
  cooldown: { label: '冷却', cls: 'warn' },
  followup: { label: '接听', cls: '' },
  session: { label: '会话', cls: '' },
  compact: { label: '瘦身', cls: 'ok' },
  test: { label: '预览', cls: 'skip' },
};

function renderAudit() {
  const kw = ($('#audit-search')?.value || '').trim().toLowerCase();
  const knownPrimary = new Set(['inbound', 'backend', 'outbound', 'error', 'config']);
  const filtered = AUDIT_DATA.filter((item) => {
    const st = String(item.stage || 'other');
    if (AUDIT_STAGE === 'other') {
      if (knownPrimary.has(st)) return false;
    } else if (AUDIT_STAGE !== 'all' && st !== AUDIT_STAGE) {
      return false;
    }
    if (!kw) return true;
    return JSON.stringify(item).toLowerCase().includes(kw);
  });

  if (!filtered.length) {
    $('#audit').innerHTML = '<p class="muted">没有匹配的审计记录。</p>';
    return;
  }

  const rowsHtml = filtered.map((item, idx) => {
    const uid = `${item.t || idx}-${item.trace || idx}-${idx}`;
    const expanded = AUDIT_EXPANDED.has(uid);
    const meta = STAGE_BADGE[item.stage] || { label: item.stage || '记录', cls: 'skip' };
    const sessionKey = item.key || (item.scope && item.id ? `${item.scope}:${item.id}` : (item.action || '-'));
    let summary = '-';
    if (item.stage === 'inbound') summary = item.text || (item.images ? `[图片 ${item.images}]` : '-');
    else if (item.stage === 'outbound') summary = Array.isArray(item.texts) ? item.texts.join(' / ') : (item.replyText || '-');
    else if (item.stage === 'backend') summary = `后端 ${item.backend || '-'}｜${item.replyChars ?? 0} 字 / ${item.segments ?? 0} 段`;
    else if (item.stage === 'error') summary = item.error || '-';
    else if (item.stage === 'config') summary = `${item.action || 'update'}：${Array.isArray(item.keys) ? item.keys.join(', ') : JSON.stringify(item.patch || {})}`;
    else if (item.stage === 'compact') summary = `${item.reason || 'manual'}｜${String(item.oldConversation || '').slice(0, 8)} → ${String(item.newConversation || '').slice(0, 8)}（摘要 ${item.summaryChars ?? 0} 字）`;
    else summary = item.reason || item.action || item.raw || '-';

    let resultHtml = '-';
    if (item.stage === 'inbound') {
      const cls = item.decision === 'skip' ? 'skip' : (item.decision === 'chat' ? 'replied' : 'warn');
      resultHtml = `<span class="tag ${cls}">${esc(item.decision)}</span> <span class="muted">${esc(item.reason || '')}</span>`;
    } else if (item.durationMs != null) {
      resultHtml = `<span class="muted">${(item.durationMs / 1000).toFixed(2)}s</span>`;
    } else if (item.status) {
      resultHtml = `<span class="tag">${esc(item.status)}</span>`;
    } else if (item.ok !== undefined) {
      resultHtml = `<span class="tag ${item.ok ? 'ok' : 'error'}">${item.ok ? '成功' : '失败'}</span>`;
    }

    return `
      <tr class="audit-row" data-uid="${esc(uid)}">
        <td style="white-space:nowrap">${fmtTime(item.t)}</td>
        <td><span class="tag ${meta.cls}">${esc(meta.label)}</span></td>
        <td class="mono">${esc(sessionKey)}</td>
        <td style="max-width:380px;word-break:break-word">${esc(summary)}</td>
        <td>${resultHtml}</td>
      </tr>
      ${expanded ? `<tr class="audit-detail"><td colspan="5"><pre>${esc(JSON.stringify(item, null, 2))}</pre></td></tr>` : ''}
    `;
  }).join('');

  $('#audit').innerHTML = `
    <table>
      <tr><th>时间</th><th>阶段</th><th>会话 / 动作</th><th>内容摘要</th><th>判定 / 耗时</th></tr>
      ${rowsHtml}
    </table>`;
}

async function loadAudit(date = $('#audit-date')?.value || '') {
  const q = date ? `&date=${encodeURIComponent(date)}` : '';
  const j = await api(`/api/audit?limit=300${q}`);
  AUDIT_DATA = j.logs || [];
  AUDIT_DATES = Array.isArray(j.dates) ? j.dates : [];
  const sel = $('#audit-date');
  if (sel) {
    const opts = new Set(AUDIT_DATES);
    if (j.date) opts.add(j.date);
    sel.innerHTML = [...opts].sort().reverse().map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    if (j.date) sel.value = j.date;
  }
  renderAudit();
}

function jumpToAuditFilter(query) {
  switchTab('audit');
  $('#audit-search').value = query;
  AUDIT_STAGE = 'all';
  document.querySelectorAll('#audit-stages button').forEach((x) => x.classList.toggle('active', x.dataset.stage === 'all'));
  loadAudit().catch(() => renderAudit());
}

$('#audit').addEventListener('click', (e) => {
  const row = e.target.closest('tr.audit-row');
  if (!row) return;
  const uid = row.dataset.uid;
  if (AUDIT_EXPANDED.has(uid)) AUDIT_EXPANDED.delete(uid);
  else AUDIT_EXPANDED.add(uid);
  renderAudit();
});

$('#audit-stages').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-stage]');
  if (!b) return;
  AUDIT_STAGE = b.dataset.stage;
  document.querySelectorAll('#audit-stages button').forEach((x) => x.classList.toggle('active', x === b));
  renderAudit();
});

$('#audit-date').addEventListener('change', () => loadAudit($('#audit-date').value));
$('#audit-search').addEventListener('input', renderAudit);
$('#btn-audit-clear').onclick = () => {
  $('#audit-search').value = '';
  AUDIT_STAGE = 'all';
  document.querySelectorAll('#audit-stages button').forEach((x) => x.classList.toggle('active', x.dataset.stage === 'all'));
  renderAudit();
};
$('#btn-audit').onclick = () => loadAudit($('#audit-date').value);

/* ---------------- 测试 / 发送页 ---------------- */
function syncTestScopeFields() {
  const isGroup = $('#t-scope').value === 'group';
  $('#field-t-id').style.display = isGroup ? 'none' : '';
  $('#field-t-group').style.display = isGroup ? '' : 'none';
}
$('#t-scope').onchange = syncTestScopeFields;
syncTestScopeFields();

$('#btn-test').onclick = async () => {
  const scope = $('#t-scope').value;
  const groupId = $('#t-group').value;
  const body = {
    scope,
    id: scope === 'group' ? groupId : $('#t-id').value,
    sender: $('#t-sender').value,
    groupId,
    text: $('#t-text').value,
    force: $('#t-force').checked,
  };
  try {
    const r = await api('/api/test', { method: 'POST', body: JSON.stringify(body) });
    const act = r.decision?.action || 'unknown';
    const actCls = act === 'chat' ? 'replied' : (act === 'skip' ? 'skip' : 'warn');
    const srcCustom = r.promptSource === 'custom';
    const mc = r.modelConfig || {};
    const mLabel = mc.model ? mc.model : 'CLI默认';
    const mCls = mc.modelSource === 'custom' ? 'replied' : 'skip';
    const eCls = mc.effortSource === 'custom' ? 'replied' : 'skip';
    $('#test-summary').innerHTML = `
      <div class="preview-card">
        <div class="row" style="margin:0 0 8px">
          <span class="tag ${actCls}">判定：${esc(act)}</span>
          <span class="tag ${srcCustom ? 'replied' : 'skip'}">${srcCustom ? '专属人设' : '全局人设'}</span>
          <span class="tag ${mCls}">模型：${esc(mLabel)}${mc.modelSource === 'custom' ? ' (专属)' : ''}</span>
          <span class="tag ${eCls}">强度：${esc(mc.effort || 'auto')}${mc.effortSource === 'custom' ? ' (专属)' : ''}</span>
          <span class="tag">后端：${esc(r.backend)}</span>
          <span class="muted">${esc(r.decision?.reason || '')}</span>
        </div>
        <div class="muted">模拟分段（${(r.sampleSegments || []).length} 段）：</div>
        ${(r.sampleSegments || []).map((seg, i) => `<div class="seg-bubble"><span class="muted">#${i + 1}</span> ${esc(seg)}</div>`).join('')}
      </div>`;
    $('#test-out').textContent = JSON.stringify(r, null, 2);
  } catch (e) {
    $('#test-summary').innerHTML = '';
    $('#test-out').textContent = `失败：${e.message}`;
    toast(`预览失败：${e.message}`, 'err');
  }
};

$('#btn-send').onclick = async () => {
  const body = { scope: $('#s-scope').value, id: $('#s-id').value, text: $('#s-text').value };
  try {
    const r = await api('/api/send', { method: 'POST', body: JSON.stringify(body) });
    $('#send-msg').textContent = r.ok ? '发送成功' : `失败：${r.error || r.note || ''}`;
    toast(r.ok ? '消息已发送' : (r.error || r.note || '发送失败'), r.ok ? 'ok' : 'err');
  } catch (e) {
    $('#send-msg').textContent = `失败：${e.message}`;
    toast(`发送失败：${e.message}`, 'err');
  }
};

/* ---------------- 轮询与初始化 ---------------- */
setInterval(() => { if (ACTIVE_TAB === 'state') loadState(); }, 4000);
setInterval(() => { if ($('#auto-logs').checked && ACTIVE_TAB === 'logs') loadLogs(); }, 3000);

loadState().catch(() => {});
loadConfig().catch(() => {});
loadSessions().catch(() => {});
loadLogs().catch(() => {});
loadAudit().catch(() => {});
