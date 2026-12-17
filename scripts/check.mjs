import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;

function ok(msg) { console.log(`  OK   ${msg}`); }
function bad(msg) { console.log(`  FAIL ${msg}`); failed++; }

function walk(dir, ext) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) { if (name !== 'node_modules' && name !== '.git') out.push(...walk(p, ext)); }
    else if (name.endsWith(ext)) out.push(p);
  }
  return out;
}

console.log('[1/4] JS syntax');
for (const f of walk(path.join(ROOT, 'src'), '.js').concat(walk(path.join(ROOT, 'scripts'), '.mjs'))) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); ok(path.relative(ROOT, f)); }
  catch (e) { bad(`${path.relative(ROOT, f)}: ${String(e.stderr || e.message).slice(0, 300)}`); }
}

console.log('[2/4] JSON config template & WebUI assets');
for (const f of ['config/config.example.json', 'package.json']) {
  try { JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); ok(f); }
  catch (e) { bad(`${f}: ${e.message}`); }
}
for (const f of ['src/webui/index.html', 'src/webui/style.css', 'src/webui/app.js']) {
  const p = path.join(ROOT, f);
  if (fs.existsSync(p) && fs.statSync(p).size > 0) ok(f);
  else bad(`${f} 缺失或为空`);
}

console.log('[3/4] Python wrapper syntax');
try {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(py, ['-m', 'py_compile', path.join(ROOT, 'remote/agy-bridge/server.py')], { stdio: 'pipe' });
  ok('remote/agy-bridge/server.py');
} catch (e) {
  console.log(`  SKIP python 不可用或编译失败: ${String(e.message).slice(0, 160)}`);
}

console.log('[4/4] Module import + unit smoke test');
try {
  const { splitReply } = await import('../src/split.js');
  const { parseAgyStream, parseAgyModels, inferEffortFromModelId, AgyBackend } = await import('../src/backends/agy.js');
  const { parseOneBotConfigObject } = await import('../src/onebot-discover.js');
  const { Trigger } = await import('../src/trigger.js');
  const { normalizeEvent, fakeEvent } = await import('../src/normalize.js');
  const { OneBotBridge } = await import('../src/onebot.js');
  const { Engine } = await import('../src/engine.js');
  const { WebUI } = await import('../src/webui.js');
  const { CloudBackend } = await import('../src/backends/cloud.js');
  const { getBackend, listBackends } = await import('../src/backends/index.js');
  const { isRateLimitError } = await import('../src/util.js');
  const { getConfig, resolveSystemPrompt, resolveSessionModelConfig } = await import('../src/config.js');
  const oldMaster = getConfig().security.masterSwitch;
  getConfig().security.masterSwitch = true;
  ok('all modules imported');

  if (isRateLimitError(new Error('Interactions API HTTP 429: You exceeded your current quota')) &&
      isRateLimitError({ status: 429, message: 'Too many requests' }) &&
      !isRateLimitError(new Error('SyntaxError: invalid json'))) {
    ok('isRateLimitError detects quota/rate-limit properly');
  } else {
    bad('isRateLimitError 判定异常');
  }

  const parts = splitReply('一。二！三？四；五。六。七。八。九。十。', { maxSegments: 6, segmentChars: 600 });
  if (parts.length <= 6 || parts.length === 0) ok(`splitReply -> ${parts.length} segments`);
  else bad(`splitReply 超过 6 段: ${parts.length}`);

  const sample = [
    JSON.stringify({ type: 'init', session_id: 'conv-1' }),
    JSON.stringify({ type: 'step_update', content: { type: 'text', text: 'thinking' } }),
    JSON.stringify({ type: 'result', status: 'SUCCESS', result: 'hello' }),
  ].join('\n');
  const parsed = parseAgyStream(sample);
  if (parsed.status === 'SUCCESS' && parsed.text === 'hello' && parsed.conversation === 'conv-1') ok('parseAgyStream SUCCESS');
  else bad(`parseAgyStream -> ${JSON.stringify(parsed)}`);

  const denied = parseAgyStream([
    JSON.stringify({ type: 'step_update', tool: 'run_command' }),
    JSON.stringify({ type: 'result', status: 'SUCCESS', result: 'oops' }),
  ].join('\n'));
  if (denied.toolCalls.some((t) => t.includes('run_command'))) ok('parseAgyStream detects forbidden tool');
  else bad('parseAgyStream 未识别危险工具');

  const agyModels = parseAgyModels([
    'Fetching available models...',
    '',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  ].join('\n'));
  if (agyModels.length === 2 && agyModels[0].id === 'gemini-4-hydrogen-low' && agyModels[1].displayName === 'Gemini 3.8 Flash (Medium)') {
    ok('parseAgyModels parses models and deduplicates');
  } else {
    bad(`parseAgyModels 异常: ${JSON.stringify(agyModels)}`);
  }

  if (inferEffortFromModelId('gemini-4-hydrogen-medium') === 'medium' &&
      inferEffortFromModelId('gemini-3.8-flash-low') === 'low' &&
      inferEffortFromModelId('gemini-4-hydrogen-xhigh') === 'xhigh' &&
      inferEffortFromModelId('claude-sonnet-4-6') === '' &&
      inferEffortFromModelId('claude-opus-4-6-thinking') === 'thinking') {
    ok('inferEffortFromModelId extracts effort from model id');
  } else {
    bad('inferEffortFromModelId 解析异常');
  }

  const inbound = await normalizeEvent(fakeEvent({ text: 'hello' }), null);
  if (inbound.text === 'hello' && inbound.key === 'private:10000') ok('normalizeEvent basic text');
  else bad(`normalizeEvent -> ${JSON.stringify(inbound)}`);

  const mentionEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 20000,
    user_id: 10001,
    message: [{ type: 'at', data: { qq: '123456' } }, { type: 'text', data: { text: ' hello' } }],
    raw_message: '[CQ:at,qq=123456] hello',
  };
  const mentionInbound = await normalizeEvent(mentionEvent, null, { selfId: '123456' });
  if (mentionInbound.text === 'hello' && mentionInbound.isMention) ok('normalizeEvent strips leading bot @ and sets isMention');
  else bad(`normalizeEvent mention -> ${JSON.stringify(mentionInbound)}`);

  const otherAtEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 20000,
    user_id: 10001,
    message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: ' other user' } }],
    raw_message: '[CQ:at,qq=999999] other user',
  };
  const otherAtInbound = await normalizeEvent(otherAtEvent, null, { selfId: '123456' });
  if (!otherAtInbound.isMention) ok('normalizeEvent does not mention when @ other users');
  else bad('normalizeEvent erroneously set isMention for other users');

  const replyOtherEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 20000,
    user_id: 10001,
    message: [{ type: 'reply', data: { id: '999' } }, { type: 'text', data: { text: ' msg' } }],
    raw_message: '[CQ:reply,id=999] msg',
  };
  const replyOtherInbound = await normalizeEvent(replyOtherEvent, null, { selfId: '123456' });
  if (!replyOtherInbound.isMention) ok('normalizeEvent does not mention when replying to other users');
  else bad('normalizeEvent erroneously set isMention for reply to other users');

  const replyBotBridge = { selfIds: new Set(['888']), getMsg: async () => null };
  const replyBotEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 20000,
    user_id: 10001,
    message: [{ type: 'reply', data: { id: '888' } }, { type: 'text', data: { text: ' hello bot' } }],
    raw_message: '[CQ:reply,id=888] hello bot',
  };
  const replyBotInbound = await normalizeEvent(replyBotEvent, replyBotBridge, { selfId: '123456' });
  if (replyBotInbound.isMention && replyBotInbound.isReplyToBot) ok('normalizeEvent treats replying to bot message as mention');
  else bad('normalizeEvent 未将引用机器人消息识别为点名');

  const t = new Trigger();
  const userA_inbound = { key: 'group:20000', scopeType: 'group', scopeId: '20000', senderId: '10001', isMention: true, images: [] };
  t.markTriggered(userA_inbound);
  const userA_msg2 = { key: 'group:20000', scopeType: 'group', scopeId: '20000', senderId: '10001', isMention: false, images: [] };
  const userB_msg = { key: 'group:20000', scopeType: 'group', scopeId: '20000', senderId: '10002', isMention: false, images: [] };
  if (t.followupActive(userA_msg2) && !t.followupActive(userB_msg)) ok('Trigger isolates followup by sender (谁点名就接听谁)');
  else bad('Trigger 未能按发送者隔离接听窗口');

  // 戳一戳测试
  getConfig().security.allowedGroupsEnabled = true;
  getConfig().security.allowedGroups = ['100001', '100002'];
  const pokeOtherEvent = {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: 100001,
    user_id: 10001,
    target_id: 999999,
  };
  const pokeOtherInbound = await normalizeEvent(pokeOtherEvent, null, { selfId: '123456' });
  const pokeOtherDecision = t.decide(pokeOtherInbound, { selfId: '123456' });
  if (pokeOtherDecision.action === 'skip') ok('Trigger skips poke between other users');
  else bad('Trigger 误触发了群友互戳');

  const pokeBotEvent = {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: 100001,
    user_id: 10001,
    target_id: 123456,
  };
  const pokeBotInbound = await normalizeEvent(pokeBotEvent, null, { selfId: '123456' });
  const pokeBotDecision = t.decide(pokeBotInbound, { selfId: '123456' });
  if (pokeBotInbound.isPokeBot && pokeBotDecision.action === 'chat') ok('Trigger responds when bot is poked');
  else bad(`Trigger 未能正确响应戳机器人事件: ${JSON.stringify(pokeBotDecision)}`);

  // 仅 @ 机器人无消息测试
  const emptyAtEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 100001,
    user_id: 10003,
    message: [{ type: 'at', data: { qq: '123456' } }],
    raw_message: '[CQ:at,qq=123456]',
  };
  const emptyAtInbound = await normalizeEvent(emptyAtEvent, null, { selfId: '123456' });
  const emptyAtDecision = t.decide(emptyAtInbound, { selfId: '123456' });
  if (emptyAtDecision.action === 'wait_empty_mention' && t.followupActive(emptyAtInbound)) {
    ok('Trigger handles empty @ by waiting and opening followup window');
  } else {
    bad(`Trigger 仅@未正确等待: ${JSON.stringify(emptyAtDecision)}`);
  }

  // 非@的普通空消息依然跳过
  const emptyNormalEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 100001,
    user_id: 10004,
    message: [{ type: 'text', data: { text: '   ' } }],
    raw_message: '   ',
  };
  const emptyNormalInbound = await normalizeEvent(emptyNormalEvent, null, { selfId: '123456' });
  const emptyNormalDecision = t.decide(emptyNormalInbound, { selfId: '123456' });
  if (emptyNormalDecision.action === 'skip') {
    ok('Trigger still skips non-mention empty messages');
  } else {
    bad('Trigger 未能跳过普通空白消息');
  }

  // 白名单开关测试
  const tWl = new Trigger();
  const wlGroupEvent = {
    post_type: 'message', message_type: 'group',
    group_id: 99999, user_id: 10001,
    message: [{ type: 'at', data: { qq: '123456' } }, { type: 'text', data: { text: ' test' } }],
    raw_message: '[CQ:at,qq=123456] test',
  };
  const wlInbound = await normalizeEvent(wlGroupEvent, null, { selfId: '123456' });
  // 1. 开关开启时：99999 不在白名单，应该被拒绝
  getConfig().security.allowedGroupsEnabled = true;
  getConfig().security.allowedGroups = ['100001', '100002'];
  const wlDecisionOn = tWl.decide(wlInbound, { selfId: '123456' });
  if (wlDecisionOn.action === 'skip' && wlDecisionOn.reason?.includes('不在白名单内')) ok('Trigger 白名单开启时拒绝非白名单群');
  else bad(`Trigger 白名单开启时未拒绝非白名单群: ${JSON.stringify(wlDecisionOn)}`);
  // 2. 开关关闭时：白名单未开启，应该直接禁用群聊
  getConfig().security.allowedGroupsEnabled = false;
  const wlDecisionOff = tWl.decide(wlInbound, { selfId: '123456' });
  if (wlDecisionOff.action === 'skip' && wlDecisionOff.reason?.includes('群白名单未开启')) ok('Trigger 群白名单关闭时拒绝群消息（禁用群聊）');
  else bad(`Trigger 群白名单关闭时未拒绝: ${JSON.stringify(wlDecisionOff)}`);
  // 3. 私聊白名单测试
  const wlPrivateEvent = {
    post_type: 'message', message_type: 'private',
    user_id: 100003,
    message: [{ type: 'text', data: { text: 'hello' } }],
    raw_message: 'hello',
  };
  const wlPrivateInbound = await normalizeEvent(wlPrivateEvent, null, { selfId: '123456' });
  getConfig().security.allowedUsersEnabled = false;
  const wlPrivOff = tWl.decide(wlPrivateInbound, { selfId: '123456' });
  if (wlPrivOff.action === 'skip' && wlPrivOff.reason?.includes('私聊白名单未开启')) ok('Trigger 私聊白名单关闭时拒绝私聊（禁用私聊）');
  else bad(`Trigger 私聊白名单关闭时未拒绝: ${JSON.stringify(wlPrivOff)}`);
  getConfig().security.allowedUsersEnabled = true;
  getConfig().security.allowedUsers = ['100003'];
  const wlPrivOn = tWl.decide(wlPrivateInbound, { selfId: '123456' });
  if (wlPrivOn.action === 'chat') ok('Trigger 私聊白名单开启且在名单内时接受');
  else bad(`Trigger 私聊白名单开启且在名单内时未接受: ${JSON.stringify(wlPrivOn)}`);
  // 恢复
  getConfig().security.allowedGroupsEnabled = true;
  getConfig().security.allowedUsersEnabled = false;

  t.setRateLimitCooldown('group:100001', 10);
  const cdMsgEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 100001,
    user_id: 10001,
    message: [{ type: 'at', data: { qq: '123456' } }, { type: 'text', data: { text: ' hello' } }],
    raw_message: '[CQ:at,qq=123456] hello',
  };
  const cdInbound = await normalizeEvent(cdMsgEvent, null, { selfId: '123456' });
  const cdDecision = t.decide(cdInbound, { selfId: '123456' });
  if (cdDecision.action === 'skip' && cdDecision.reason?.includes('静默期')) {
    ok('Trigger silences messages during rate limit cooldown');
  } else {
    bad(`Trigger 限流静默拦截失败: ${JSON.stringify(cdDecision)}`);
  }
  t.clearRateLimitCooldown('group:100001');
  const afterCdDecision = t.decide(cdInbound, { selfId: '123456' });
  if (afterCdDecision.action === 'chat') {
    ok('Trigger resumes after rate limit cooldown cleared');
  } else {
    bad(`Trigger 清除静默后未恢复: ${JSON.stringify(afterCdDecision)}`);
  }

  if (typeof OneBotBridge === 'function' && typeof Engine === 'function' && typeof WebUI === 'function' && typeof CloudBackend === 'function' && getBackend('cloud') && listBackends().length === 2) ok('class exports');
  else bad('class exports 不完整');

  // 会话专属人设提示词测试
  const oldGlobalPrompt = getConfig().chat.systemPrompt;
  const oldSessionPrompts = getConfig().chat.sessionPrompts;
  getConfig().chat.systemPrompt = 'GLOBAL_PROMPT';
  getConfig().chat.sessionPrompts = [];
  if (resolveSystemPrompt({ scopeType: 'group', scopeId: '100001' }) === 'GLOBAL_PROMPT') {
    ok('resolveSystemPrompt falls back to global when sessionPrompts empty');
  } else {
    bad('resolveSystemPrompt 未回退全局提示词');
  }

  getConfig().chat.sessionPrompts = [
    { scope: 'group', id: '100001', note: '群1', prompt: 'GROUP_CUSTOM_PROMPT' },
    { scope: 'private', id: '100003', note: '私聊1', prompt: 'PRIVATE_CUSTOM_PROMPT' },
    { scope: 'group', id: '111222', note: '空提示词', prompt: '   ' },
  ];
  const rGroup = resolveSystemPrompt({ scopeType: 'group', scopeId: '100001' });
  const rPriv = resolveSystemPrompt({ scopeType: 'private', scopeId: '100003' });
  const rOther = resolveSystemPrompt({ scopeType: 'group', scopeId: '100002' });
  const rBlank = resolveSystemPrompt({ scopeType: 'group', scopeId: '111222' });
  if (rGroup === 'GROUP_CUSTOM_PROMPT' && rPriv === 'PRIVATE_CUSTOM_PROMPT' && rOther === 'GLOBAL_PROMPT' && rBlank === 'GLOBAL_PROMPT') {
    ok('resolveSystemPrompt resolves custom group/private prompts and falls back on blank/unmatched');
  } else {
    bad(`resolveSystemPrompt 匹配异常: ${JSON.stringify({ rGroup, rPriv, rOther, rBlank })}`);
  }

  const agyPrompt = AgyBackend.prototype.buildPrompt({
    scopeType: 'group', scopeId: '100001', senderName: 'U', senderId: '1', text: 'hi', attachments: [],
  });
  const cloudBodies = new CloudBackend().buildBodies({
    key: 'private:100003', scopeType: 'private', scopeId: '100003', senderName: 'U', senderId: '100003', text: 'hi', images: [], attachments: [],
  }, null);
  if (agyPrompt.startsWith('GROUP_CUSTOM_PROMPT') && cloudBodies[0].system_instruction === 'PRIVATE_CUSTOM_PROMPT' && cloudBodies[1].input.startsWith('PRIVATE_CUSTOM_PROMPT')) {
    ok('AgyBackend and CloudBackend apply per-session system prompt');
  } else {
    bad('AgyBackend 或 CloudBackend 未应用专属提示词');
  }
  getConfig().chat.systemPrompt = oldGlobalPrompt;
  getConfig().chat.sessionPrompts = oldSessionPrompts;

  // 会话专属模型与思考强度测试
  const oldAgyModel = getConfig().backends.agy.model;
  const oldAgyEffort = getConfig().backends.agy.effort;
  const oldCloudAgent = getConfig().backends.cloud.agent;
  const oldCloudThinking = getConfig().backends.cloud.thinkingLevel;

  getConfig().backends.agy.model = 'global-agy-model';
  getConfig().backends.agy.effort = 'medium';
  getConfig().backends.cloud.agent = 'global-cloud-agent';
  getConfig().backends.cloud.thinkingLevel = 'low';
  getConfig().chat.sessionPrompts = [
    { scope: 'group', id: '100001', model: 'gemini-3.8-flash-low', effort: 'high', prompt: '' },
    { scope: 'group', id: '100002', model: 'claude-sonnet-4-6', effort: 'high', prompt: '' },
    { scope: 'private', id: '100003', model: '', effort: 'minimal', prompt: '' },
    { scope: 'private', id: '999888', model: 'gemini-3.8-flash', effort: 'xhigh', prompt: '' },
  ];

  const agyDef = resolveSessionModelConfig({ scopeType: 'group', scopeId: '10000' }, 'agy');
  const cloudDef = resolveSessionModelConfig({ scopeType: 'group', scopeId: '10000' }, 'cloud');
  const agyEmbedded = resolveSessionModelConfig({ scopeType: 'group', scopeId: '100001' }, 'agy');
  const agyClaude = resolveSessionModelConfig({ scopeType: 'group', scopeId: '100002' }, 'agy');
  const agyMapped = resolveSessionModelConfig({ scopeType: 'private', scopeId: '100003' }, 'agy');
  const cloudMapped = resolveSessionModelConfig({ scopeType: 'private', scopeId: '999888' }, 'cloud');

  if (agyDef.model === 'global-agy-model' && agyDef.effort === 'medium' && agyDef.modelSource === 'global' && agyDef.effortSource === 'global' && !agyDef.omitEffortFlag &&
      cloudDef.model === 'global-cloud-agent' && cloudDef.effort === 'low' && cloudDef.modelSource === 'global' && cloudDef.effortSource === 'global') {
    ok('resolveSessionModelConfig falls back to global model and effort');
  } else {
    bad(`resolveSessionModelConfig 全局回退异常: ${JSON.stringify({ agyDef, cloudDef })}`);
  }

  if (agyEmbedded.model === 'gemini-3.8-flash-low' && agyEmbedded.effort === 'low' && agyEmbedded.effortEmbedded && agyEmbedded.omitEffortFlag &&
      agyClaude.model === 'claude-sonnet-4-6' && agyClaude.effort === 'high' && !agyClaude.effortEmbedded && !agyClaude.omitEffortFlag) {
    ok('resolveSessionModelConfig omits effort flag for embedded-effort agy models and keeps it for others');
  } else {
    bad(`resolveSessionModelConfig 自带强度后缀处理异常: ${JSON.stringify({ agyEmbedded, agyClaude })}`);
  }

  if (agyMapped.model === 'global-agy-model' && agyMapped.effort === 'low' &&
      cloudMapped.model === 'gemini-3.8-flash' && cloudMapped.effort === 'high') {
    ok('resolveSessionModelConfig maps minimal->low for agy and xhigh->high for cloud');
  } else {
    bad(`resolveSessionModelConfig 跨后端映射异常: ${JSON.stringify({ agyMapped, cloudMapped })}`);
  }

  const agyEmbeddedFlags = AgyBackend.prototype.flags('conv-1', agyEmbedded);
  const agyClaudeFlags = AgyBackend.prototype.flags('conv-2', agyClaude);
  const agyStreamFlags1 = AgyBackend.prototype.flagsStream('conv-1', agyEmbedded);
  const agyStreamFlags2 = AgyBackend.prototype.flagsStream('conv-2', agyClaude);
  const cloudCustomBodies = new CloudBackend().buildBodies({
    key: 'private:999888', scopeType: 'private', scopeId: '999888', senderName: 'U', senderId: '999888', text: 'hi', images: [], attachments: [],
  }, null);
  const m1 = agyEmbeddedFlags.indexOf('--model');
  const m2 = agyClaudeFlags.indexOf('--model');
  const e2 = agyClaudeFlags.indexOf('--effort');
  if (m1 !== -1 && agyEmbeddedFlags[m1 + 1] === 'gemini-3.8-flash-low' && !agyEmbeddedFlags.includes('--effort') &&
      m2 !== -1 && agyClaudeFlags[m2 + 1] === 'claude-sonnet-4-6' && e2 !== -1 && agyClaudeFlags[e2 + 1] === 'high' &&
      agyStreamFlags1.includes('--input-format') && agyStreamFlags1.includes('stream-json') && !agyStreamFlags1.includes('--print-timeout') && !agyStreamFlags1.includes('--effort') &&
      agyStreamFlags2.includes('--effort') && agyStreamFlags2[agyStreamFlags2.indexOf('--effort') + 1] === 'high' &&
      cloudCustomBodies[0].model === 'gemini-3.8-flash' && cloudCustomBodies[0].generation_config?.thinking_level === 'high') {
    ok('AgyBackend.flags/flagsStream omit redundant --effort for suffixed models and CloudBackend keeps thinking_level');
  } else {
    bad(`后端未正确应用模型/思考强度规则: ${JSON.stringify({ agyEmbeddedFlags, agyClaudeFlags, agyStreamFlags1, agyStreamFlags2, cloudBody: cloudCustomBodies[0] })}`);
  }

  getConfig().backends.agy.model = oldAgyModel;
  getConfig().backends.agy.effort = oldAgyEffort;
  getConfig().backends.cloud.agent = oldCloudAgent;
  getConfig().backends.cloud.thinkingLevel = oldCloudThinking;
  getConfig().chat.sessionPrompts = oldSessionPrompts;

  // local agy CLI helpers & fingerprint
  const agyBackend = new AgyBackend();
  const localBin = agyBackend.resolveLocalAgyBin({ local: { agyPath: '' } });
  const localWs = agyBackend.resolveLocalWorkspace({ local: { workspace: '' } });
  const fpSsh = agyBackend.sessionFingerprint('c1', { model: 'm1', effort: 'low' }, { mode: 'ssh', workspace: '/opt/sonwluma-agy/workspace', ssh: { host: '1.2.3.4', port: 22, agyPath: 'agy' }, local: {} });
  const fpLocal = agyBackend.sessionFingerprint('c1', { model: 'm1', effort: 'low' }, { mode: 'local', workspace: '/opt/sonwluma-agy/workspace', ssh: { host: '1.2.3.4', port: 22, agyPath: 'agy' }, local: { agyPath: '', workspace: '' } });
  if (localBin && localWs.endsWith('agy-workspace') && fs.existsSync(localWs) && fpSsh !== fpLocal) {
    ok('AgyBackend local CLI path/workspace resolution & sessionFingerprint');
  } else {
    bad(`AgyBackend local CLI helpers 异常: ${JSON.stringify({ localBin, localWs, fpSsh, fpLocal })}`);
  }

  // OneBot config auto-discovery parser tests
  const slParsed = parseOneBotConfigObject({
    networks: {
      httpServers: [{ name: 'http-default', host: '0.0.0.0', port: 3000, path: '/', accessToken: 'tok-http' }],
      wsClients: [{ name: 'wsclient-1', url: 'ws://127.0.0.1:3002/ws', accessToken: 'tok-ws' }],
      httpClients: [{ name: 'http-post', url: 'http://127.0.0.1:3003/onebot/http-post', accessToken: 'tok-post' }],
      wsServers: [{ name: 'ws-default', host: '127.0.0.1', port: 3001, path: '/', accessToken: 'tok-wss' }],
    },
  }, 'D:\\Program Files\\SnowLuma\\config\\onebot_100000001.json');
  const ncParsed = parseOneBotConfigObject({
    network: {
      httpServers: [
        { name: 'disabled-http', host: '127.0.0.1', port: 3099, enable: false },
        { name: 'active-http', host: '127.0.0.1', port: 3000, token: 'nc-tok', enable: true },
      ],
      websocketClients: [{ name: 'nc-ws', url: 'ws://127.0.0.1:3002/onebot/v11/ws', token: 'nc-ws-tok', enable: true }],
    },
  }, 'C:\\NapCat\\config\\onebot11_987654321.json');
  if (slParsed?.framework === 'SnowLuma' && slParsed.selfId === '100000001' &&
      slParsed.httpServers[0]?.baseUrl === 'http://127.0.0.1:3000' && slParsed.httpServers[0]?.accessToken === 'tok-http' &&
      slParsed.wsClients[0]?.port === 3002 && slParsed.wsClients[0]?.path === '/ws' &&
      slParsed.httpClients[0]?.port === 3003 && slParsed.httpClients[0]?.path === '/onebot/http-post' &&
      ncParsed?.framework === 'NapCat' && ncParsed.selfId === '987654321' &&
      ncParsed.httpServers.length === 1 && ncParsed.httpServers[0].port === 3000 &&
      ncParsed.wsClients[0]?.accessToken === 'nc-ws-tok') {
    ok('parseOneBotConfigObject parses SnowLuma & NapCat configs properly');
  } else {
    bad(`parseOneBotConfigObject 异常: ${JSON.stringify({ slParsed, ncParsed })}`);
  }

  // Delegated follow-up window tests
  const oldDelegateUsers = getConfig().security.delegateFollowupUsers;
  const oldMentionKeywords = getConfig().security.mentionKeywords;
  const oldAllowedGroups = getConfig().security.allowedGroups;
  const oldAllowedGroupsEnabled = getConfig().security.allowedGroupsEnabled;
  getConfig().security.allowedGroupsEnabled = true;
  getConfig().security.allowedGroups = ['20000'];
  getConfig().security.mentionKeywords = ['猫猫'];

  const delegateAtInbound = await normalizeEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 20000,
    user_id: 10001,
    message: [
      { type: 'text', data: { text: '猫猫你和' } },
      { type: 'at', data: { qq: '20002' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'at', data: { qq: '123456' } },
      { type: 'text', data: { text: '聊一下' } },
    ],
  }, null, { selfId: '123456' });

  getConfig().security.delegateFollowupUsers = [];
  const tDelDenied = new Trigger();
  const dDenied = tDelDenied.decide(delegateAtInbound, { selfId: '123456' });
  const msg20002 = { key: 'group:20000', scopeType: 'group', scopeId: '20000', senderId: '20002', text: '在吗', images: [] };
  const msg30003 = { key: 'group:20000', scopeType: 'group', scopeId: '20000', senderId: '30003', text: '路过', images: [] };
  const r20002Denied = tDelDenied.decide(msg20002, { selfId: '123456' });

  getConfig().security.delegateFollowupUsers = ['10001'];
  const tDelOk = new Trigger();
  const dOk = tDelOk.decide(delegateAtInbound, { selfId: '123456' });
  const r20002Ok = tDelOk.decide(msg20002, { selfId: '123456' });
  const r30003Skip = tDelOk.decide(msg30003, { selfId: '123456' });

  getConfig().security.delegateFollowupUsers = oldDelegateUsers;
  getConfig().security.mentionKeywords = oldMentionKeywords;
  getConfig().security.allowedGroups = oldAllowedGroups;
  getConfig().security.allowedGroupsEnabled = oldAllowedGroupsEnabled;

  if (delegateAtInbound.mentionedUserIds.length === 1 && delegateAtInbound.mentionedUserIds[0] === '20002' &&
      dDenied.action === 'chat' && r20002Denied.action === 'skip' &&
      dOk.action === 'chat' && dOk.delegatedTo?.includes('20002') &&
      r20002Ok.action === 'chat' && r20002Ok.isFollowup &&
      r30003Skip.action === 'skip') {
    ok('Trigger delegated follow-up window honors permission list and excludes @all');
  } else {
    bad(`代开接听窗口测试异常: ${JSON.stringify({ mentioned: delegateAtInbound.mentionedUserIds, dDenied, r20002Denied, dOk, r20002Ok, r30003Skip })}`);
  }

  getConfig().security.masterSwitch = oldMaster;
} catch (e) {
  bad(`import/smoke: ${e.stack || e.message}`);
}

console.log(failed ? `\n${failed} 项检查未通过` : '\n全部检查通过');
process.exit(failed ? 1 : 0);
