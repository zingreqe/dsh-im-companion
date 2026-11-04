import assert from 'node:assert/strict';
import { createContextReader } from '../src/context.mjs';

const logs = [];
const log = (level, message) => logs.push(`${level}:${message}`);

function streamOf(frames) {
  let index = 0;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (index >= frames.length) return { done: true, value: undefined };
      return { done: false, value: frames[index++] };
    },
    async return() { index = frames.length; return { done: true, value: undefined }; },
  };
}

function makeCtx(frames) {
  const gateway = {
    calls: [],
    stream(request) {
      this.calls.push(request);
      return streamOf(frames);
    },
    async invoke() { throw new Error('page RPC should not be used'); },
  };
  const controller = { commands: { prompt: async () => {} } };
  const connection = { createPeer: () => ({ dispose() {} }) };
  const ctx = {
    get(name) {
      if (name === 'typertGateway') return gateway;
      if (name === 'sessionController') return controller;
      if (name === 'connection') return connection;
      return undefined;
    },
  };
  return { ctx, gateway };
}

const record = (type, seq, data) => ({ type: 'event', event: { type, seq, data } });
const snapshot = (records) => ({ type: 'snapshot', cursor: 44, records, hasMore: false });

// A proactive turn: turn/start precedes the user message, and the user message
// carries no turn number. waitForTurn must attribute it to the last turn start.
{
  const frames = [snapshot([
    record('turn/start', 36, { turn: 3 }),
    record('user/message', 39, { source: { kind: 'im-proactive', rpcId: 'weixin-proactive-abc' }, content: [{ type: 'text', text: '（主动消息）' }] }),
    record('assistant/message', 42, { turn: 3, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: '第一条\n\n第二条' }] } }),
    record('turn/end', 44, { turn: 3 }),
  ])];
  const { ctx } = makeCtx(frames);
  const reader = createContextReader({ ctx, log });
  const text = await reader.waitForTurn('session-1', 'weixin-proactive-abc', { timeoutMs: 10_000 });
  assert.equal(text, '第一条\n\n第二条');
  reader.dispose();
}

// A live follow stream may deliver the snapshot and then individual events.
{
  const frames = [
    snapshot([
      record('turn/start', 5, { turn: 1 }),
      record('user/message', 6, { source: { rpcId: 'qq-proactive-xyz' }, content: [{ type: 'text', text: 'hi' }] }),
    ]),
    { type: 'event', event: { type: 'assistant/message', seq: 7, data: { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: '来了' }] } } } },
    { type: 'event', event: { type: 'turn/end', seq: 8, data: { turn: 1 } } },
  ];
  const { ctx } = makeCtx(frames);
  const reader = createContextReader({ ctx, log });
  assert.equal(await reader.waitForTurn('session-2', 'qq-proactive-xyz', { timeoutMs: 10_000 }), '来了');
  reader.dispose();
}

// A turn that ends with a provider error reports the provider message instead
// of the misleading empty-response condition.
{
  const frames = [snapshot([
    record('turn/start', 62, { turn: 5 }),
    record('user/message', 66, { source: { kind: 'im-proactive', rpcId: 'weixin-proactive-err' }, content: [{ type: 'text', text: '（主动消息）' }] }),
    record('turn/end', 73, { turn: 5, reason: { kind: 'error', error: { message: 'DeepSeek Messages request failed (400)', code: 'INVALID_REQUEST' } } }),
  ])];
  const { ctx } = makeCtx(frames);
  const reader = createContextReader({ ctx, log });
  await assert.rejects(
    reader.waitForTurn('session-5', 'weixin-proactive-err', { timeoutMs: 10_000 }),
    /模型调用失败：DeepSeek Messages request failed \(400\)/,
  );
  reader.dispose();
}

// A turn that ends without assistant text still terminates quickly and reports
// the empty-response condition instead of hanging.
{
  const frames = [snapshot([
    record('turn/start', 10, { turn: 1 }),
    record('user/message', 11, { source: { rpcId: 'qq-proactive-xyz' }, content: [{ type: 'text', text: 'hi' }] }),
    record('turn/end', 12, { turn: 1 }),
  ])];
  const { ctx } = makeCtx(frames);
  const reader = createContextReader({ ctx, log });
  await assert.rejects(
    reader.waitForTurn('session-3', 'qq-proactive-xyz', { timeoutMs: 10_000 }),
    /模型没有产生可发送的内容/,
  );
  reader.dispose();
}

// recentMessages keeps dialogue order and prefers assistant text from the
// canonical assistant/message payload.
{
  const frames = [snapshot([
    record('user/message', 1, { content: [{ type: 'text', text: '在吗' }] }),
    record('assistant/message', 2, { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: '在的' }] } }),
  ])];
  const { ctx } = makeCtx(frames);
  const reader = createContextReader({ ctx, log });
  const messages = await reader.recentMessages('session-4', { limit: 4 });
  assert.deepEqual(messages, [
    { role: 'user', text: '在吗' },
    { role: 'assistant', text: '在的' },
  ]);
  reader.dispose();
}

console.log('context tests ALL PASS');