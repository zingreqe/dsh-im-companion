import { randomUUID } from 'node:crypto';
import { optionalService } from './util.mjs';

const TOOL_NAME = 'topic_library';
const PROMPT_SECTION = 'dsh-im-companion:topics';
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function sortTopics(items) {
  return items.slice().sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return right.updatedAt - left.updatedAt;
  });
}

function sameText(left, right) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function topicLabel(topic) {
  return `[${topic.category}${topic.subcategory ? `/${topic.subcategory}` : ''}] ${topic.summary}`;
}

function guidanceFor(sensitivity) {
  if (sensitivity <= 3) {
    return '只在用户明确表达、或反复主动提起某个兴趣、经历、偏好时收录；拿不准就不要收录。';
  }
  if (sensitivity <= 6) {
    return '用户明显透露兴趣、偏好、经历或计划时收录；一次提到也可以，但不要凭空猜测。';
  }
  return '尽量收录用户提到的、可能与之后聊天有关的任何信息，哪怕只是顺口一提。';
}

/**
 * 话题库：模型工具 + 系统提示段 + 遗忘清理。
 * The tool is registered only while sensitivity > 0, so at 0 it also leaves
 * the model's tool catalog (not just the prompt text).
 */
export function createTopicService({ ctx, store, log }) {
  let toolDisposer = null;
  let toolsRef = null;
  let promptDisposer = null;
  let pruneTimer = null;
  let started = false;

  const settings = () => store.data.topics;

  function persist() {
    store.persist();
  }

  function items() {
    return settings().items;
  }

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return items().find((topic) => topic.id === id) ?? null;
  }

  function findByCategory(category, subcategory) {
    const wantedSub = (subcategory ?? '').trim();
    return items().find((topic) => (
      sameText(topic.category, category) && sameText(topic.subcategory ?? '', wantedSub)
    )) ?? null;
  }

  function save({ category, subcategory = '', summary, pinned }) {
    const cat = String(category ?? '').trim();
    const sub = String(subcategory ?? '').trim();
    const text = String(summary ?? '').trim();
    if (!cat) throw new Error('缺少一级分类');
    if (!text) throw new Error('缺少话题描述');
    const now = Date.now();
    const existing = findByCategory(cat, sub);
    if (existing) {
      existing.category = cat.slice(0, 40);
      existing.subcategory = sub.slice(0, 40);
      existing.summary = text.slice(0, 500);
      existing.updatedAt = now;
      if (typeof pinned === 'boolean') existing.pinned = pinned;
      persist();
      return { topic: existing, created: false };
    }
    const topic = {
      id: `tp_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      category: cat.slice(0, 40),
      subcategory: sub.slice(0, 40),
      summary: text.slice(0, 500),
      pinned: pinned === true,
      createdAt: now,
      updatedAt: now,
    };
    items().push(topic);
    persist();
    return { topic, created: true };
  }

  function remove({ id, category, subcategory }) {
    const target = findById(id)
      ?? (category ? findByCategory(category, subcategory ?? '') : null);
    if (!target) return null;
    const index = items().indexOf(target);
    if (index < 0) return null;
    items().splice(index, 1);
    persist();
    return target;
  }

  function setPinned(id, pinned) {
    const topic = findById(id);
    if (!topic) return null;
    topic.pinned = pinned === true;
    topic.updatedAt = Date.now();
    persist();
    return topic;
  }

  function list() {
    return sortTopics(items());
  }

  function prune() {
    const days = settings().forgetDays;
    if (!Number.isFinite(days) || days <= 0) return [];
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const removed = [];
    const kept = [];
    for (const topic of items()) {
      if (!topic.pinned && topic.updatedAt < cutoff) removed.push(topic);
      else kept.push(topic);
    }
    if (removed.length) {
      items().splice(0, items().length, ...kept);
      persist();
      log('info', `话题库遗忘 ${removed.length} 条超过 ${days} 天未更新的话题`);
    }
    return removed;
  }

  function promptText() {
    const sensitivity = settings().sensitivity;
    if (!sensitivity) return '';
    const lines = [
      '## 话题库',
      `你有 ${TOOL_NAME} 工具，用来维护一份关于用户的话题与偏好库（一级分类 / 二级分类 / 描述）。`,
      `收录敏感度：${sensitivity}/10。${guidanceFor(sensitivity)}`,
      '同一分类下已有该话题时用 save 更新描述，不要新建重复项；用户明确表示不再提某话题时用 delete 删除；用户说“记住这个”“一直记得”时用 pin 固定，固定的话题不会被遗忘。',
    ];
    const shown = list().slice(0, 60);
    if (shown.length) {
      lines.push('已有话题（最近更新优先）：');
      for (const topic of shown) lines.push(`- ${topicLabel(topic)}${topic.pinned ? '（固定）' : ''}`);
    }
    return lines.join('\n');
  }

  function autoHint() {
    const shown = list().slice(0, 6);
    if (!shown.length) return '';
    return `用户最近关注：${shown.map((topic) => topic.summary).join('；')}`;
  }

  function executeTool(args) {
    const action = String(args?.action ?? '').trim();
    if (action === 'save') {
      const { topic, created } = save(args);
      return {
        ok: true,
        message: created ? `已收录话题：${topicLabel(topic)}` : `已更新话题：${topicLabel(topic)}`,
        topics: list().slice(0, 40),
      };
    }
    if (action === 'delete') {
      const topic = remove(args);
      return {
        ok: Boolean(topic),
        message: topic ? `已删除话题：${topicLabel(topic)}` : '没有找到要删除的话题',
        topics: list().slice(0, 40),
      };
    }
    if (action === 'pin' || action === 'unpin') {
      const topic = setPinned(args?.id, action === 'pin');
      return {
        ok: Boolean(topic),
        message: topic
          ? `${action === 'pin' ? '已固定' : '已取消固定'}：${topicLabel(topic)}`
          : '没有找到该话题',
        topics: list().slice(0, 40),
      };
    }
    if (action === 'list') {
      return { ok: true, message: `共 ${items().length} 条话题`, topics: list().slice(0, 80) };
    }
    throw new Error(`未知的 action：${action || '(空)'}`);
  }

  function toolDefinition() {
    return {
      name: TOOL_NAME,
      description: '维护用户的话题库：按一级分类 / 二级分类记录用户聊到的话题、兴趣与偏好，并更新描述。同一话题已存在时更新而不是重复新建；用户明确不再提时删除；用户要求长期记住时固定。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['save', 'delete', 'pin', 'unpin', 'list'],
            description: 'save=收录或更新；delete=删除；pin=固定；unpin=取消固定；list=列出',
          },
          category: { type: 'string', description: '一级分类，如 穿搭、游戏、工作、饮食' },
          subcategory: { type: 'string', description: '二级分类，如 穿搭、读书、加班' },
          summary: { type: 'string', description: '一句话描述用户在这件事上的情况、偏好或进展' },
          id: { type: 'string', description: '话题 id（delete/pin/unpin 时可用；也可用分类匹配）' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            topics: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  category: { type: 'string' },
                  subcategory: { type: 'string' },
                  summary: { type: 'string' },
                  pinned: { type: 'boolean' },
                  createdAt: { type: 'number' },
                  updatedAt: { type: 'number' },
                },
                required: ['id', 'category', 'summary', 'updatedAt'],
                additionalProperties: false,
              },
            },
          },
          required: ['ok', 'message'],
          additionalProperties: false,
        },
        render(_args, value) {
          const lines = [String(value?.message ?? '')];
          for (const topic of Array.isArray(value?.topics) ? value.topics.slice(0, 40) : []) {
            lines.push(`- ${topicLabel(topic)}${topic.pinned ? '（固定）' : ''}`);
          }
          return [{ type: 'text', text: lines.filter(Boolean).join('\n') }];
        },
      },
      execute: async (args) => executeTool(args),
    };
  }

  function setTools(tools) {
    toolsRef = tools ?? null;
    syncTool();
  }

  function syncTool() {
    const tools = toolsRef ?? optionalService(ctx, 'tools');
    const wanted = settings().sensitivity > 0;
    if (wanted && !toolDisposer && tools?.register) {
      try {
        toolDisposer = tools.register(toolDefinition());
        log('info', `话题库工具已启用（敏感度 ${settings().sensitivity}/10）`);
      } catch (error) {
        log('warn', `注册话题库工具失败：${error?.message ?? error}`);
        toolDisposer = null;
      }
    } else if (!wanted && toolDisposer) {
      try {
        toolDisposer();
      } catch {
        // ignore
      }
      toolDisposer = null;
      log('info', '敏感度为 0，话题库工具已从上下文移除');
    }
  }

  function installPromptSection() {
    const systemPrompt = optionalService(ctx, 'systemPrompt');
    if (!systemPrompt?.section || promptDisposer) return;
    try {
      promptDisposer = systemPrompt.section({
        name: PROMPT_SECTION,
        order: 640,
        text: () => promptText(),
      });
    } catch (error) {
      log('warn', `注册话题库提示段失败：${error?.message ?? error}`);
    }
  }

  function start() {
    if (started) return;
    started = true;
    installPromptSection();
    syncTool();
    prune();
    pruneTimer = setInterval(() => {
      try {
        prune();
      } catch (error) {
        log('warn', `话题库清理失败：${error?.message ?? error}`);
      }
    }, PRUNE_INTERVAL_MS);
    pruneTimer.unref?.();
  }

  function dispose() {
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    if (toolDisposer) {
      try {
        toolDisposer();
      } catch {
        // ignore
      }
      toolDisposer = null;
    }
    if (promptDisposer) {
      try {
        promptDisposer();
      } catch {
        // ignore
      }
      promptDisposer = null;
    }
    started = false;
  }

  return {
    setTools,
    start,
    dispose,
    syncTool,
    installPromptSection,
    prune,
    list,
    save,
    remove,
    setPinned,
    promptText,
    autoHint,
    // exposed for tests
    _save: save,
  };
}