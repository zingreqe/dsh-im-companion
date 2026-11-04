import { splitReply, pacingDelayMs } from '../src/splitter.mjs';
import { createSegmenter, textOfContent } from '../src/segmenter.mjs';

function assert(cond, message) {
  if (!cond) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

// --- splitter ---
const long = [
  '第一段，讲一件事情的起因。'.repeat(10),
  '第二段，说说我的看法，顺便啰嗦几句。'.repeat(9),
  '第三段收个尾。'.repeat(6),
].join('\n\n');
const pieces = splitReply(long, 200);
assert(pieces.length >= 3, `long reply splits into multiple pieces (${pieces.length})`);
assert(pieces.every((piece) => piece.length <= 210), `each piece respects the limit (max ${Math.max(...pieces.map((p) => p.length))})`);
assert(pieces.some((piece) => piece.includes('第一段')), 'first piece keeps the opening');
assert(pieces.join('').includes('收个尾'), 'all content preserved');
const fenced = '前言\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\n后记';
const fencePieces = splitReply(fenced, 24);
assert(fencePieces.length >= 2, 'fenced block splits at all');
const delay = pacingDelayMs('字'.repeat(120), { minDelayMs: 500, maxDelayMs: 2600, charsPerSecond: 12 });
assert(delay >= 500 && delay <= 2600, `pacing delay clamped (${delay})`);

// --- segmenter ---
const sent = [];
const seg = createSegmenter({
  getSettings: () => ({ segment: { enabled: true, maxChars: 60, minDelayMs: 0, maxDelayMs: 0, charsPerSecond: 40 } }),
  log: () => {},
  resolveConversation: async (channel, sessionId) => ({ botId: 'wx_test', channel, kind: 'user', route: { toUserId: 'u1' } }),
  ensureTarget: async () => 'tgt_comp_test',
  sendText: async (botId, targetId, text) => { sent.push({ botId, targetId, text }); },
  onReplyFinalized: () => {},
});

const reply = [
  '早上好啊主人，今天天气不错，适合出门走走。顺便说一句，昨晚上那个报错我看了，是端口占用。',
  '',
  '先把占用进程杀掉，然后重启服务就行。如果还不行，把日志发我，我再看看是不是别的问题。',
  '',
  '对了，你上次说的那本书我找到了电子版，回头传给你。',
].join('\n\n');

const events = [
  { type: 'turn/start', seq: 10, data: { turn: 3 } },
  { type: 'user/message', seq: 11, data: { turn: 3, source: { kind: 'user', rpcId: 'weixin-abc123' }, message: { role: 'user', content: [{ type: 'text', text: '你好' }] } } },
  { type: 'assistant/chunk', seq: 12, data: { turn: 3, step: 0, chunk: { type: 'text-delta', index: 0, text: reply.slice(0, 80) } } },
  { type: 'assistant/message', seq: 13, data: { turn: 3, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: reply.slice(0, 120) }] } } },
  { type: 'assistant/chunk', seq: 14, data: { turn: 3, step: 1, chunk: { type: 'text-delta', index: 0, text: reply.slice(120) } } },
  { type: 'assistant/message', seq: 15, data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: reply.slice(120) }] } } },
  { type: 'turn/end', seq: 16, data: { turn: 3, reason: 'completed' } },
];

const result = { records: events.map((event) => ({ type: 'event', event })) };
const rewritten = await seg.handlePage({ args: { request: { address: { kind: 'session', sessionId: 'session-test' } } } }, result);
assert(sent.length >= 2, `prefix segments sent proactively (${sent.length})`);
assert(rewritten.records.length > result.records.length, 'injected synthetic events');

// Re-play exactly like dsh-im's tracker: canonical text per step.
const steps = new Map();
const sorted = rewritten.records
  .map((record) => record.event)
  .sort((a, b) => a.seq - b.seq);
let finished = false;
for (const event of sorted) {
  if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'text-delta') {
    const step = event.data.step ?? 0;
    if (!steps.has(step)) steps.set(step, new Map());
    const parts = steps.get(step);
    const index = event.data.chunk.index ?? 0;
    parts.set(index, (parts.get(index) ?? '') + event.data.chunk.text);
  }
  if (event.type === 'assistant/message') {
    const text = textOfContent(event.data?.message?.content);
    if (text) steps.set(event.data.step, new Map([[0, text]]));
  }
  if (event.type === 'turn/end') finished = true;
}
const answer = [...steps.entries()]
  .sort(([a], [b]) => a - b)
  .map(([, parts]) => [...parts.values()].join('\n').trim())
  .filter(Boolean)
  .join('\n\n');
assert(finished, 'turn/end still present');
assert(answer.replace(/\u200B/g, '').trim().length > 0, 'final answer is not empty');
const allSegments = splitReply(reply, 60);
assert(allSegments.length === sent.length + 1, `sent segments = all but the tail (${allSegments.length} -> ${sent.length + 1})`);
assert(!answer.includes(reply.slice(0, 30)) || sent.length === 0, 'tail no longer repeats the head');
console.log('--- final answer sent by dsh-im ---');
console.log(JSON.stringify(answer.slice(0, 200)));

// Duplicate page polling must not double-send.
const again = await seg.handlePage({ args: { request: { address: { kind: 'session', sessionId: 'session-test' } } } }, result);
assert(sent.length === allSegments.length - 1, 're-polling the same page sends nothing new');
assert(again.records.length === result.records.length, 're-polling leaves records untouched');

// Non-IM sessions are ignored.
const webEvents = events.map((event) => {
  if (event.type !== 'user/message') return { ...event, seq: event.seq + 100 };
  return { ...event, seq: event.seq + 100, data: { ...event.data, source: { kind: 'user', rpcId: 'web-abc123' } } };
});
await seg.handlePage(
  { args: { request: { address: { kind: 'session', sessionId: 'session-web' } } } },
  { records: webEvents.map((event) => ({ type: 'event', event })) },
);
assert(sent.length === allSegments.length - 1, 'web session untouched');

console.log('\nALL PASS');