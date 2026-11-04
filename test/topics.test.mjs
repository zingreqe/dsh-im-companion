import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSettings, SettingsStore } from '../src/settings.mjs';
import { createTopicService } from '../src/topics.mjs';

function assert(cond, message) {
  if (!cond) throw new Error(`FAIL: ${message}`);
  console.log(`ok: ${message}`);
}

const normalized = normalizeSettings({
  topics: {
    sensitivity: 99,
    forgetDays: 99999,
    items: [
      { id: 'a', category: '游戏', subcategory: '泰拉瑞亚', summary: '打过史莱姆王', updatedAt: 100 },
      { id: 'a', category: '重复', summary: '应被去重', updatedAt: 200 },
      { category: '穿搭', subcategory: '裙子', summary: '喜欢水色短裙', updatedAt: 300, pinned: true },
      { category: '', summary: '没有分类', updatedAt: 400 },
    ],
  },
});
assert(normalized.topics.sensitivity === 10, 'sensitivity clamped');
assert(normalized.topics.forgetDays === 3650, 'forgetDays clamped');
assert(normalized.topics.items.length === 2, 'duplicate id and empty category dropped');
assert(normalized.topics.items[0].category === '穿搭', 'items sorted by updatedAt desc');

const dir = mkdtempSync(join(tmpdir(), 'dsh-topic-'));
const store = new SettingsStore(join(dir, 'settings.json'));
store.replace({ topics: { sensitivity: 5, forgetDays: 30, items: [] } });

let registered = null;
let disposes = 0;
const sections = [];
const ctx = {
  get(name) {
    if (name === 'tools') {
      return {
        register(definition) {
          registered = definition;
          return () => { disposes += 1; registered = null; };
        },
      };
    }
    if (name === 'systemPrompt') {
      return {
        section(section) {
          sections.push(section);
          return () => { sections.pop(); };
        },
      };
    }
    return undefined;
  },
};

const topics = createTopicService({ ctx, store, log: () => {} });
topics.start();
assert(registered?.name === 'topic_library', 'tool registered while sensitivity > 0');
assert(sections.length === 1 && sections[0].order === 640, 'prompt section installed');

const saved = topics.save({ category: '游戏', subcategory: '泰拉瑞亚', summary: '打过史莱姆王' });
assert(saved.created === true, 'topic created');
const updated = topics.save({ category: '游戏', subcategory: '泰拉瑞亚', summary: '打过了史莱姆王，还没推进' });
assert(updated.created === false && topics.list().length === 1, 'same category updates instead of duplicating');

topics.setPinned(updated.topic.id, true);
assert(topics.list()[0].pinned === true, 'topic pinned');
assert(topics.list()[0].summary.includes('还没推进'), 'summary updated');

const prompt = topics.promptText();
assert(prompt.includes('话题库') && prompt.includes('泰拉瑞亚'), 'prompt lists existing topics');

const result = await registered.execute({ action: 'list' });
assert(result.ok === true && result.topics.length === 1, 'tool list action returns canonical value');

const rendered = registered.output.render({ action: 'list' }, result);
assert(Array.isArray(rendered) && rendered[0].type === 'text', 'tool renders text content');

// sensitivity 0 removes the tool and prompt text.
store.data.topics.sensitivity = 0;
topics.syncTool();
assert(registered === null && disposes === 1, 'tool disposed at sensitivity 0');
assert(topics.promptText() === '', 'prompt empty at sensitivity 0');

// forgetting: stale unpinned removed, pinned kept.
const now = Date.now();
store.replace({
  topics: {
    sensitivity: 4,
    forgetDays: 1,
    items: [
      { id: 'old', category: '旧', summary: '旧话题', pinned: false, updatedAt: now - 10 * 86400000 },
      { id: 'pinned', category: '固定', summary: '固定话题', pinned: true, updatedAt: now - 10 * 86400000 },
      { id: 'fresh', category: '新', summary: '新话题', pinned: false, updatedAt: now },
    ],
  },
});
const removed = topics.prune();
assert(removed.length === 1 && removed[0].id === 'old', 'stale unpinned topic forgotten');
assert(topics.list().some((topic) => topic.id === 'pinned'), 'pinned topic survives');
assert(topics.list().some((topic) => topic.id === 'fresh'), 'fresh topic survives');

topics.remove({ id: 'pinned' });
assert(!topics.list().some((topic) => topic.id === 'pinned'), 'topic deleted by id');

topics.dispose();
assert(registered === null, 'dispose unregisters');
store.dispose();
rmSync(dir, { recursive: true, force: true });

console.log('\nALL PASS');