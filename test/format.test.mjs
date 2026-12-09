import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/settings.mjs';
import { createTargetService } from '../src/targets.mjs';

// 默认跟 dsh-im 的最终回复一样走 markdown，显式 plain 可以退回。
assert.equal(normalizeSettings({}).segment.format, 'markdown');
assert.equal(normalizeSettings({ segment: { format: 'plain' } }).segment.format, 'plain');
assert.equal(normalizeSettings({ segment: { format: 'html' } }).segment.format, 'markdown');
assert.equal(normalizeSettings({ segment: { format: null } }).segment.format, 'markdown');

// 渠道不支持 markdown 时退回纯文本，不能把这条消息丢掉。
const calls = [];
const dshIm = {
  async listTargets() { return { targets: [] }; },
  async createTarget() {},
  async send(botId, targetId, text, options) {
    calls.push(options?.format ?? 'plain');
    if (options?.format === 'markdown') throw new Error('markdown not supported');
  },
};
const targets = createTargetService({ dshIm, log: () => {} });
await targets.sendText('bot-1', 'tgt-1', '**加粗**', 'markdown');
assert.deepEqual(calls, ['markdown', 'plain']);

calls.length = 0;
const plainOnly = createTargetService({
  dshIm: { ...dshIm, async send(botId, targetId, text, options) { calls.push(options?.format ?? 'plain'); } },
  log: () => {},
});
await plainOnly.sendText('bot-1', 'tgt-1', '普通', 'plain');
assert.deepEqual(calls, ['plain']);

console.log('format tests ALL PASS');
