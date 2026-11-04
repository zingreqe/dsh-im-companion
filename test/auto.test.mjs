import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSettings, SettingsStore } from '../src/settings.mjs';
import { inWindow, nextWindowDelayMs, randomIntervalMinutes, createAutoMessenger } from '../src/auto.mjs';
import { createConversationService } from '../src/conversations.mjs';

function assert(cond, message) {
  if (!cond) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

// --- settings ---
const normalized = normalizeSettings({
  segment: { enabled: true, maxChars: 9999, minDelayMs: 9000, maxDelayMs: 100, charsPerSecond: 0 },
  auto: { enabled: true, bots: { qq_1: { intervalMinutes: 1, randomness: 99, windows: [{ start: '22:00', end: '02:00' }], conversation: { kind: 'user', route: { userOpenId: 'u' } } } } },
  state: { bots: { qq_1: { sentToday: 3, nextDueAt: 5 } } },
});
assert(normalized.segment.maxChars === 1800, 'maxChars clamped to 1800');
assert(normalized.segment.minDelayMs === 9000, 'min delay kept');
assert(normalized.segment.maxDelayMs === 9000, 'max delay raised to min');
assert(normalized.segment.charsPerSecond === 1, 'charsPerSecond clamped to 1');
assert(normalized.auto.bots.qq_1.intervalMinutes === 5, 'interval clamped to 5');
assert(normalized.auto.bots.qq_1.randomness === 10, 'randomness clamped to 10');
assert(normalized.auto.bots.qq_1.windows[0].start === '22:00', 'window preserved');
assert(normalized.state.bots.qq_1.sentToday === 3, 'runtime state preserved');

const dir = mkdtempSync(join(tmpdir(), 'dsh-im-companion-'));
const file = join(dir, 'settings.json');
const store = new SettingsStore(file);
store.replace({ segment: { maxChars: 300 }, auto: { enabled: true, bots: {} }, state: { bots: {} } });
store.flush();
const onDisk = JSON.parse(readFileSync(file, 'utf8'));
assert(onDisk.segment.maxChars === 300, 'settings flushed to disk');
assert(onDisk.auto.enabled === true, 'auto flag persisted');
store.replace({ segment: { maxChars: 320 }, auto: { enabled: false, bots: {} }, state: onDisk.state });
assert(store.data.segment.maxChars === 320, 'replace mutates shared object in place');
store.dispose();
rmSync(dir, { recursive: true, force: true });

// --- windows ---
assert(inWindow([{ start: '09:00', end: '12:00' }], 9 * 60), 'window start inclusive');
assert(!inWindow([{ start: '09:00', end: '12:00' }], 12 * 60), 'window end exclusive');
assert(inWindow([{ start: '22:00', end: '02:00' }], 23 * 60), 'cross-midnight window inside');
assert(inWindow([{ start: '22:00', end: '02:00' }], 1 * 60), 'cross-midnight window after midnight');
assert(!inWindow([{ start: '22:00', end: '02:00' }], 12 * 60), 'cross-midnight window outside');
assert(nextWindowDelayMs([{ start: '10:00', end: '11:00' }], 9 * 60) === 60 * 60_000, 'next window delay');
assert(randomIntervalMinutes(90, 10) === 90, 'randomness 10 gives fixed interval');
const samples = new Set();
for (let i = 0; i < 40; i += 1) samples.add(randomIntervalMinutes(60, 0));
assert(samples.size > 5, 'randomness 0 varies widely');

// --- conversation parsing ---
const wx = createConversationService({ listBots: async () => [], log: () => {} });
const wxConv = wx.conversationsFor({ channel: 'weixin', botId: 'wx_missing' });
assert(Array.isArray(wxConv), 'conversation list is an array even without state files');
const mod = await import('../src/conversations.mjs');
assert(mod.conversationFromKey('weixin', 'p2p:abc@im.wechat').route.toUserId === 'abc@im.wechat', 'weixin key parsed');
assert(mod.conversationFromKey('qq', 'c2c:ABC').kind === 'user', 'qq c2c parsed');
assert(mod.conversationFromKey('qq', 'group:ABC').kind === 'group', 'qq group parsed');
assert(mod.conversationFromKey('qq', 'garbage') === null, 'unknown key ignored');

// --- auto messenger ---
const sent = [];
const prompts = [];
let waitCalls = 0;
const ctx = { get: () => undefined };

const now = new Date();
const todayStore = new SettingsStore(join(tmpdir(), `dsh-im-companion-${process.pid}.json`));
todayStore.replace({
  segment: { enabled: true, maxChars: 480 },
  auto: {
    enabled: true,
    bots: {
      wx_test: {
        enabled: true,
        sessionId: '',
        windows: [{ start: '00:00', end: '23:59' }],
        intervalMinutes: 5,
        randomness: 10,
      },
    },
  },
  state: { bots: {} },
});
const auto = createAutoMessenger({
  ctx,
  store: todayStore,
  log: (level, message) => { if (level === 'warn') console.log('warn:', message); },
  ensureTarget: async () => 'tgt_comp_test',
  sendText: async (botId, targetId, text) => { sent.push({ botId, targetId, text }); },
  conversations: {
    bots: async () => [{ botId: 'wx_test', channel: 'weixin' }],
    entities: async () => [{
      entityId: 'wx_test',
      botId: 'wx_test',
      channel: 'weixin',
      label: '微信 · 测试',
      chatId: '',
      conversations: [],
      sessions: [],
    }],
    selectSession: async (_bot, preferred) => {
      assert(preferred === '', 'empty preference selects the automatic session');
      return {
        sessionId: 'session-1',
        key: 'p2p:u1',
        kind: 'user',
        route: { toUserId: 'u1' },
        label: '微信 · 私聊',
        archived: false,
      };
    },
    resolveBySession: async () => null,
  },
  context: {
    promptSession: async (sessionId, requestId, text) => {
      prompts.push({ sessionId, requestId, text });
    },
    waitForTurn: async (sessionId, requestId) => {
      waitCalls += 1;
      assert(sessionId === 'session-1', 'turn waited inside the selected session');
      assert(requestId === prompts[0].requestId, 'turn matched by proactive request id');
      return '今天下午记得起来活动一下，\n\n别一直坐着。';
    },
  },
  topics: { autoHint: () => '用户最近在关注：泰拉瑞亚' },
});
const outcome = await auto.sendNow('wx_test');
assert(prompts.length === 1, 'prompt submitted once');
assert(prompts[0].sessionId === 'session-1', 'prompt submitted into the real session');
assert(prompts[0].requestId.startsWith('weixin-proactive-'), 'proactive request id carries the channel prefix');
assert(prompts[0].text.includes('泰拉瑞亚'), 'prompt appends the topic hint');
assert(waitCalls === 1, 'waited for the session turn');
assert(outcome.pieces === 2, 'reply split at the model paragraph boundaries');
assert(sent.length === 2, 'both bubbles sent');
assert(sent[0].targetId === 'tgt_comp_test', 'delivery target used');
assert(sent[0].text.includes('今天下午'), 'first bubble is the first paragraph');
assert(sent[1].text.includes('别一直坐着'), 'second bubble is the second paragraph');
const st = todayStore.data.state.bots.wx_test;
assert(st.sentToday === 1, 'daily counter incremented');
assert(st.nextDueAt > Date.now(), 'next due scheduled');
assert(st.lastTexts[0].includes('别一直坐着'), 'last proactive text remembered');
const snap = auto.snapshot();
assert(snap.wx_test.sentToday === 1, 'snapshot exposes runtime');

const failing = createAutoMessenger({
  ctx,
  store: todayStore,
  log: () => {},
  ensureTarget: async () => 'tgt_comp_test',
  sendText: async () => {},
  conversations: {
    bots: async () => [{ botId: 'wx_test', channel: 'weixin' }],
    entities: async () => [{
      entityId: 'wx_test',
      botId: 'wx_test',
      channel: 'weixin',
      label: '微信 · 测试',
      chatId: '',
      conversations: [],
      sessions: [],
    }],
    selectSession: async () => null,
    resolveBySession: async () => null,
  },
  context: { promptSession: async () => {}, waitForTurn: async () => '' },
  topics: { autoHint: () => '' },
});
let missingSession = '';
try {
  await failing.sendNow('wx_test');
} catch (error) {
  missingSession = error.message;
}
assert(missingSession.includes('会话'), 'missing session reports a clear error');

// --- onebot: several private chats each get their own schedule ---
const multiStore = new SettingsStore(join(tmpdir(), `dsh-im-companion-onebot-${process.pid}.json`));
multiStore.replace({
  segment: { enabled: true },
  auto: {
    enabled: true,
    bots: {
      'onebot:private:111': {
        enabled: true,
        sessionId: '',
        windows: [{ start: '00:00', end: '23:59' }],
        intervalMinutes: 5,
        randomness: 10,
      },
      'onebot:private:222': {
        enabled: true,
        sessionId: '',
        windows: [{ start: '00:00', end: '23:59' }],
        intervalMinutes: 9,
        randomness: 10,
      },
    },
  },
  state: { bots: {} },
});
const multiPrompts = [];
const multi = createAutoMessenger({
  ctx,
  store: multiStore,
  log: () => {},
  ensureTarget: async () => 'unused',
  sendText: async () => {},
  conversations: {
    bots: async () => [{ botId: 'onebot', channel: 'onebot' }],
    entities: async () => [
      {
        entityId: 'onebot:private:111',
        botId: 'onebot',
        channel: 'onebot',
        label: 'QQ 私聊 111',
        chatId: 'private:111',
        conversations: [{ key: 'private:111', kind: 'user', route: { chatId: 'private:111' }, label: 'QQ 私聊 111' }],
        sessions: [{ sessionId: 'onebot-private-111-a', key: 'private:111', kind: 'user', route: { chatId: 'private:111' }, label: 'QQ 私聊 111', updatedAt: 2, archived: false }],
      },
      {
        entityId: 'onebot:private:222',
        botId: 'onebot',
        channel: 'onebot',
        label: 'QQ 私聊 222',
        chatId: 'private:222',
        conversations: [{ key: 'private:222', kind: 'user', route: { chatId: 'private:222' }, label: 'QQ 私聊 222' }],
        sessions: [{ sessionId: 'onebot-private-222-b', key: 'private:222', kind: 'user', route: { chatId: 'private:222' }, label: 'QQ 私聊 222', updatedAt: 1, archived: false }],
      },
    ],
    selectSession: async () => null,
    resolveBySession: async () => null,
  },
  context: {
    promptSession: async (sessionId, requestId, text) => { multiPrompts.push({ sessionId, requestId, text }); },
    waitForTurn: async () => '先做正事，\n\n再摸鱼。',
  },
  topics: { autoHint: () => '' },
  onebot: { deliveredRecently: () => true, lastRejection: () => null, sendSegments: async () => {} },
});
const first = await multi.sendNow('onebot:private:111');
const second = await multi.sendNow('onebot:private:222');
assert(multiPrompts.length === 2, 'each QQ chat prompts its own session');
assert(multiPrompts[0].sessionId === 'onebot-private-111-a', 'first chat used its session');
assert(multiPrompts[1].sessionId === 'onebot-private-222-b', 'second chat used its session');
assert(first.pieces === 2 && second.pieces === 2, 'each chat reply split independently');
assert(multiStore.data.state.bots['onebot:private:111'].sentToday === 1, 'first chat state isolated');
assert(multiStore.data.state.bots['onebot:private:222'].sentToday === 1, 'second chat state isolated');
assert(multiStore.data.auto.bots['onebot:private:111'].intervalMinutes === 5
  && multiStore.data.auto.bots['onebot:private:222'].intervalMinutes === 9, 'per-chat interval kept');
multiStore.dispose();
rmSync(multiStore.path, { force: true });

todayStore.dispose();
rmSync(todayStore.path, { force: true });

console.log('\nALL PASS');
