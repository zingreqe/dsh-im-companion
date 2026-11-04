import assert from 'node:assert/strict';
import { buildPrompt, renderPrompt } from '../src/auto.mjs';

// --- renderPrompt ---
const rendered = renderPrompt('现在是 {{time}}（{{weekday}}）。\n{{topic}}\n{{topics}}\n{{lastTexts}}', {
  time: '2026-11-02 18:27',
  weekday: '周一',
  topic: '这次可以聊的方向：泰拉瑞亚',
  topics: '游戏 / 泰拉瑞亚：已经打过史莱姆王',
  lastTexts: '你最近主动发过这些内容，换点新的，不要重复：\n1. 在忙吗',
});
assert(rendered.includes('2026-11-02 18:27'), 'time placeholder filled');
assert(rendered.includes('周一'), 'weekday placeholder filled');
assert(rendered.includes('泰拉瑞亚：已经打过史莱姆王'), 'topics placeholder filled');
assert(!rendered.includes('{{'), 'no placeholder left unfilled');
assert(!rendered.includes('\n\n\n'), 'blank runs collapse');

const unknown = renderPrompt('a {{nope}} b', {});
assert(unknown === 'a  b', 'unknown placeholder becomes empty text');

// --- buildPrompt uses the custom template ---
const custom = buildPrompt({
  cfg: { topic: '问问今天的工作' },
  state: { lastTexts: ['在忙吗'] },
  topicHint: '用户最近在关注：穿搭',
  time: '2026-11-02 18:27',
  weekday: '周一',
  prompt: 'CUSTOM {{time}} / {{topic}} / {{topics}} / {{topicHints}} / {{lastTexts}}',
  topics: [
    { category: '穿搭', subcategory: '裙子', summary: '喜欢水色短裙', pinned: true },
    { category: '游戏', subcategory: '泰拉瑞亚', summary: '打过了史莱姆王' },
  ],
});
assert(custom.startsWith('CUSTOM 2026-11-02 18:27'), 'custom template keeps its own opening');
assert(custom.includes('这次可以聊的方向：问问今天的工作'), 'topic placeholder filled');
assert(custom.includes('穿搭 / 裙子：喜欢水色短裙'), 'topics list rendered with category and summary');
assert(custom.includes('★ 穿搭 / 裙子'), 'pinned topic marked');
assert(custom.includes('用户最近在关注：穿搭'), 'topicHints filled');
assert(custom.includes('1. 在忙吗'), 'lastTexts filled');

// --- defaults still work without a custom template ---
const fallback = buildPrompt({
  cfg: {},
  state: {},
  topicHint: '',
  time: '2026-11-02 18:27',
  weekday: '周一',
});
assert(fallback.includes('2026-11-02 18:27'), 'default template fills the time');
assert(fallback.includes('如果你想分成几条发'), 'default template keeps the paragraph instruction');
assert(!fallback.includes('{{'), 'default template has no raw placeholders');

console.log('prompt tests: ALL PASS');