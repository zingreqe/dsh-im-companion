import assert from 'node:assert/strict';
import { createScheduledService } from '../src/scheduled.mjs';
import { normalizeSettings, SettingsStore } from '../src/settings.mjs';
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const qq = { channel: 'qq', botId: 'qq-a', conversationKey: 'c2c:user1', sessionId: 's1' };
const wx = { channel: 'weixin', botId: 'wx-a', conversationKey: 'p2p:user2', sessionId: 's1' };
const bindings = [
  { ...qq, key: qq.conversationKey, kind: 'user', route: { userOpenId: 'user1' }, label: 'QQ 私聊' },
  { ...wx, key: wx.conversationKey, kind: 'user', route: { toUserId: 'user2' }, label: '微信私聊' },
];
const calls = [];
const store = { data: normalizeSettings({ scheduled: { enabled: true, allowedPrivateChats: [qq, wx] } }), persist() {}, flush() { calls.push('flush'); } };
const session = { id: 's1' };
const agent = { session };
const conversations = {
  async bots() { return [{ channel: 'qq', botId: 'qq-a' }, { channel: 'weixin', botId: 'wx-a' }]; },
  conversationsFor(bot) { return bindings.filter((item) => item.channel === bot.channel && item.botId === bot.botId); },
};
const service = createScheduledService({ ctx: {}, store, conversations,
  context: { async promptSession(_sessionId, rpcId, prompt) { calls.push(['prompt', rpcId, prompt]); }, async waitForTurn() { return '到点提醒\n\n记得晾衣服'; } },
  ensureTarget: async (botId, channel, kind, route) => { calls.push(['target', botId, channel, kind, route]); return 'target-1'; },
  sendText: async (_botId, _targetId, text) => { calls.push(['send', text]); },
  log: () => {}, });
const at = () => new Date(Date.now() + 60_000).toISOString();
const rpc = (prefix) => `${prefix}-01234567-89ab-4cde-8f01-23456789abcd`;
const tool = (action, fields = {}) => service._execute({ action, ...fields }, { agent });
service.claim({ agent, turn: 1, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
const created = await tool('create', { at: at(), prompt: '提醒用户晾衣服' });
assert.equal(created.jobs[0].botId, 'qq-a');
assert.equal(created.jobs[0].conversationKey, 'c2c:user1');
assert.equal((await tool('list')).jobs.length, 1);
const id = created.jobs[0].id;
await tool('update', { id, prompt: '提醒用户取快递' });
assert.equal(store.data.scheduled.jobs[0].prompt, '提醒用户取快递');
assert.equal((await tool('cancel', { id })).jobs[0].status, 'cancelled');
await assert.rejects(tool('cancel', { id }), /只能取消/);

service.claim({ agent, turn: 2, message: { source: { kind: 'user', rpcId: rpc('weixin') } } });
const wxCreated = await tool('create', { at: at(), prompt: '提醒用户喝水' });
assert.equal(wxCreated.jobs[0].botId, 'wx-a');
assert.equal((await tool('list')).jobs.length, 1);
service.claim({ agent, turn: 3, message: { source: { kind: 'user', rpcId: 'web-01234567-89ab-4cde-8f01-23456789abcd' } } });
await assert.rejects(tool('create', { at: at(), prompt: '不能来自 Web' }), /当前轮不是/);
service.claim({ agent, turn: 4, message: { source: { kind: 'user', rpcId: 'qq-proactive-01234567-89ab-4cde-8f01-23456789abcd' } } });
await assert.rejects(tool('create', { at: at(), prompt: '不能来自内部唤醒' }), /当前轮不是/);
service.claim({ agent, turn: 5, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
bindings.push({ ...qq, botId: 'qq-b', key: 'c2c:user3', conversationKey: 'c2c:user3', route: { userOpenId: 'user3' } });
conversations.bots = async () => [{ channel: 'qq', botId: 'qq-a' }, { channel: 'qq', botId: 'qq-b' }, { channel: 'weixin', botId: 'wx-a' }];
await assert.rejects(tool('create', { at: at(), prompt: '歧义拒绝' }), /多个聊天/);
bindings.pop();
bindings[0] = { ...bindings[0], kind: 'group', key: 'group:group1', conversationKey: 'group:group1' };
await assert.rejects(tool('create', { at: at(), prompt: '群聊拒绝' }), /群聊不可预约/);
bindings[0] = { ...qq, key: qq.conversationKey, kind: 'user', route: { userOpenId: 'user1' }, label: 'QQ 私聊' };
service.end(session, { type: 'turn/end', data: { turn: 5 } });
await assert.rejects(tool('create', { at: at(), prompt: '结束轮次不能重用' }), /当前轮不是/);

service.claim({ agent, turn: 6, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
const queued = await tool('create', { at: at(), prompt: '提醒用户晾衣服' });
store.data.scheduled.jobs.find((job) => job.id === queued.jobs[0].id).scheduledAt = Date.now() - 1;
store.data.scheduled.jobs.find((job) => job.id === wxCreated.jobs[0].id).status = 'cancelled';
await service._tick();
assert.equal(store.data.scheduled.jobs.find((job) => job.id === queued.jobs[0].id).status, 'sent');
assert.equal(calls.filter((call) => Array.isArray(call) && call[0] === 'prompt').length, 1);
assert.equal(calls.filter((call) => Array.isArray(call) && call[0] === 'send').length, 2);
assert.equal(calls.find((call) => Array.isArray(call) && call[0] === 'target')[1], 'qq-a');
assert.equal(calls.find((call) => Array.isArray(call) && call[0] === 'target')[3], 'user');
// 取消最后一个授权也必须成功：空授权是合法状态。
await service.setAuthorization({ enabled: true, allowedBots: [] });
assert.equal(store.data.scheduled.allowedBots.length, 0);
assert.equal(store.data.scheduled.allowedPrivateChats.length, 0);
assert.equal(store.data.scheduled.enabled, true);

// 两个 QQ bot 各自绑不同会话：每条预约锁死自己的 bot，投递不会串到对方。
const bind2 = [
  { key: 'c2c:userA', kind: 'user', route: { userOpenId: 'userA' }, label: 'QQ A', channel: 'qq', botId: 'qq-a', sessionId: 'sA' },
  { key: 'c2c:userB', kind: 'user', route: { userOpenId: 'userB' }, label: 'QQ B', channel: 'qq', botId: 'qq-b', sessionId: 'sB' },
];
const calls2 = [];
const store2 = {
  data: normalizeSettings({ scheduled: { enabled: true, allowedBots: [{ channel: 'qq', botId: 'qq-a' }, { channel: 'qq', botId: 'qq-b' }] } }),
  persist() {},
  flush() {},
};
const svc2 = createScheduledService({ ctx: {}, store: store2,
  conversations: {
    async bots() { return [{ channel: 'qq', botId: 'qq-a' }, { channel: 'qq', botId: 'qq-b' }]; },
    conversationsFor(bot) { return bind2.filter((item) => item.botId === bot.botId); },
  },
  context: { async promptSession() {}, async waitForTurn() { return '好的'; } },
  ensureTarget: async (botId) => { calls2.push(['target', botId]); return `tid-${botId}`; },
  sendText: async (botId) => { calls2.push(['send', botId]); },
  log: () => {} });
const agentA = { session: { id: 'sA' } };
const agentB = { session: { id: 'sB' } };
svc2.claim({ agent: agentA, turn: 1, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
svc2.claim({ agent: agentB, turn: 1, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
const jobA = await svc2._execute({ action: 'create', at: at(), prompt: 'A 的提醒' }, { agent: agentA });
const jobB = await svc2._execute({ action: 'create', at: at(), prompt: 'B 的提醒' }, { agent: agentB });
assert.equal(jobA.jobs[0].botId, 'qq-a');
assert.equal(jobB.jobs[0].botId, 'qq-b');
for (const job of store2.data.scheduled.jobs) job.scheduledAt = Date.now() - 1;
await svc2._tick();
assert.deepEqual(calls2.filter((call) => call[0] === 'target').map((call) => call[1]).sort(), ['qq-a', 'qq-b']);
assert.deepEqual(calls2.filter((call) => call[0] === 'send').map((call) => call[1]).sort(), ['qq-a', 'qq-b']);
assert.equal(store2.data.scheduled.jobs.filter((job) => job.status === 'sent').length, 2);

const testDir = mkdtempSync(join(tmpdir(), 'dsh-im-companion-scheduled-'));
try {
  const path = join(testDir, 'settings.json');
  const diskStore = new SettingsStore(path);
  const diskService = createScheduledService({ ctx: {}, store: diskStore, conversations,
    context: { promptSession: async () => {}, waitForTurn: async () => '完成' },
    ensureTarget: async () => 'target', sendText: async () => {}, log: () => {} });
  await diskService.setAuthorization({ enabled: true, allowedPrivateChats: [qq] });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).scheduled.allowedPrivateChats.length, 1);
  diskService.claim({ agent, turn: 7, message: { source: { kind: 'user', rpcId: rpc('qq') } } });
  const persisted = await diskService._execute({ action: 'create', at: at(), prompt: '取快递' }, { agent });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).scheduled.jobs[0].id, persisted.jobs[0].id);
  diskService.cancelFromPanel(persisted.jobs[0].id);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).scheduled.jobs[0].status, 'cancelled');
  await assert.rejects(diskService._execute({ action: 'create', at: '2026-12-10T18:00:00', prompt: '无时区' }, { agent }), /发送时间/);
  diskStore.dispose();
} finally {
  const resolved = realpathSync(testDir);
  assert.ok(resolved.startsWith(`${realpathSync(tmpdir())}/dsh-im-companion-scheduled-`));
  rmSync(resolved, { recursive: true });
}
console.log('scheduled tests ALL PASS');
