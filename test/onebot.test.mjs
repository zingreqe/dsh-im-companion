import assert from 'node:assert/strict';
import { chatIdFromSessionId, sessionIdFromChatId, createOnebotService } from '../src/onebot.mjs';

assert.equal(chatIdFromSessionId('onebot-private-123456'), 'private:123456');
assert.equal(chatIdFromSessionId('onebot-group-987654'), 'group:987654');
assert.equal(chatIdFromSessionId('onebot-private-123456789-mw0l4rfk'), 'private:123456789');
assert.equal(chatIdFromSessionId('onebot-group-987654-a1b2c3'), 'group:987654');
assert.equal(chatIdFromSessionId('session-abc'), null);
assert.equal(sessionIdFromChatId('private:123456'), 'onebot-private-123456');
assert.equal(sessionIdFromChatId('group:987654'), 'onebot-group-987654');
assert.equal(sessionIdFromChatId('123456'), 'onebot-private-123456');

const live = [
  { id: 'onebot-private-111', header: { updatedAt: 200 } },
  { id: 'onebot-group-222', header: { updatedAt: 100 } },
  { id: 'session-web', header: { updatedAt: 300 } },
];
const ctx = {
  get(name) {
    if (name === 'sessions') return { list: () => live, get: () => undefined };
    if (name === 'workspaceRegistry') return { archivedSessionIds: ['onebot-group-222'] };
    return undefined;
  },
};
const service = createOnebotService({ ctx, log: () => {}, getSettings: () => ({ segment: { enabled: true } }) });
assert.equal(service.available(), true);
const sessions = service.sessions();
assert.equal(sessions.length, 1);
assert.equal(sessions[0].sessionId, 'onebot-private-111');
assert.equal(sessions[0].chatId, 'private:111');
assert.equal(sessions[0].kind, 'private');
assert.equal(sessions[0].label, 'QQ 私聊 111');

// Several Sessions for one chat (canonical + fresh-session suffix) collapse to
// the newest Session under one chat key.
const forked = [
  { id: 'onebot-private-111', header: { updatedAt: 100 } },
  { id: 'onebot-private-111-mw0l4rfk', header: { updatedAt: 200 } },
];
const forkService = createOnebotService({
  ctx: { get: (name) => (name === 'sessions' ? { list: () => forked } : undefined) },
  log: () => {},
  getSettings: () => ({}),
});
const uniq = forkService.sessions();
assert.equal(uniq.length, 1);
assert.equal(uniq[0].sessionId, 'onebot-private-111-mw0l4rfk');
assert.equal(uniq[0].chatId, 'private:111');

const emptyCtx = { get: () => undefined };
const empty = createOnebotService({ ctx: emptyCtx, log: () => {}, getSettings: () => ({ segment: { enabled: true } }) });
assert.equal(empty.available(), false);
assert.equal(empty.sessions().length, 0);

// Fallback chunking: pieces over the tool's 500-char limit are split further
const batches = [];
const toolCtx = {
  get(name) {
    if (name === 'sessions') return { list: () => live };
    if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
    if (name === 'tools') return {
      get: (tool) => (tool === 'qq_send_segments'
        ? { execute: async (args) => { batches.push(args); } }
        : undefined),
    };
    return undefined;
  },
};
const withTools = createOnebotService({ ctx: toolCtx, log: () => {}, getSettings: () => ({}) });
const long = '长'.repeat(1200);
await withTools.sendSegments('private:111', ['短句', long]);
const sent = batches.flatMap((batch) => batch.segments);
assert.ok(sent.every((piece) => piece.length <= 500), 'every tool segment stays <= 500 chars');
assert.ok(sent.join('') === '短句' + long, 'chunking keeps every character exactly once');
assert.ok(batches.every((batch) => batch.segments.length <= 9));

const noTools = createOnebotService({ ctx: { get: () => undefined }, log: () => {}, getSettings: () => ({}) });
await assert.rejects(() => noTools.sendSegments('private:111', ['x']), /发送通道不可用/);

console.log('onebot tests ALL PASS');
