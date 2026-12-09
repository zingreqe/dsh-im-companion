import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { asBool, asString, clampInt, clampNumber, objectOrNull } from './util.mjs';

export const SETTINGS_VERSION = 1;

export const DEFAULT_WINDOWS = Object.freeze([
  Object.freeze({ start: '09:00', end: '12:00' }),
  Object.freeze({ start: '14:00', end: '22:00' }),
]);

/**
 * The trigger prompt for one automatic message. Placeholders are filled at
 * send time: {{time}}, {{weekday}}, {{date}}, {{topic}}, {{topics}},
 * {{topicHints}}, {{lastTexts}}. Empty placeholders collapse away.
 */
export const DEFAULT_PROMPT = [
  '（主动消息）现在是 {{time}}（{{weekday}}）。用户这段时间没有主动说话，请你结合你们之前的聊天，主动发一条消息给他。',
  '{{topic}}',
  '{{topics}}',
  '{{topicHints}}',
  '{{lastTexts}}',
  '用你平时说话的语气，自然、简短；如果你想分成几条发，就写成几个自然段（用空行隔开），每个自然段会单独作为一条消息发出去。不要提到这条提示。',
].join('\n');

export const PROMPT_PLACEHOLDERS = Object.freeze([
  'time',
  'weekday',
  'date',
  'topic',
  'topics',
  'topicHints',
  'lastTexts',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  version: SETTINGS_VERSION,
  segment: Object.freeze({
    enabled: true,
    maxChars: 480,
    minDelayMs: 500,
    maxDelayMs: 2600,
    charsPerSecond: 12,
  }),
  auto: Object.freeze({
    enabled: false,
    prompt: DEFAULT_PROMPT,
    bots: Object.freeze({}),
  }),
  state: Object.freeze({
    bots: Object.freeze({}),
  }),
  topics: Object.freeze({
    sensitivity: 4,
    forgetDays: 30,
    items: Object.freeze([]),
  }),
  scheduled: Object.freeze({
    enabled: false,
    allowedPrivateChats: Object.freeze([]),
    allowedBots: Object.freeze([]),
    jobs: Object.freeze([]),
  }),
});

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isHhmm(value) {
  return typeof value === 'string' && HHMM.test(value);
}

export function normalizeWindows(raw) {
  if (!Array.isArray(raw)) return DEFAULT_WINDOWS.map((w) => ({ ...w }));
  const windows = [];
  for (const item of raw.slice(0, 8)) {
    const source = objectOrNull(item);
    if (!source) continue;
    if (!isHhmm(source.start) || !isHhmm(source.end)) continue;
    if (source.start === source.end) continue;
    windows.push({ start: source.start, end: source.end });
  }
  return windows;
}

function normalizeConversation(raw) {
  const source = objectOrNull(raw);
  if (!source) return null;
  const route = objectOrNull(source.route);
  if (!route) return null;
  const kind = source.kind === 'group' ? 'group' : 'user';
  const key = asString(source.key).trim();
  const label = asString(source.label).trim().slice(0, 80);
  const cleanRoute = {};
  for (const [name, value] of Object.entries(route)) {
    if (typeof value === 'string' && value.trim()) cleanRoute[name] = value.trim();
  }
  if (!Object.keys(cleanRoute).length) return null;
  return {
    key: key || `${kind}:${JSON.stringify(cleanRoute)}`,
    kind,
    route: cleanRoute,
    label: label || key || '会话',
  };
}

export function normalizeBotConfig(raw) {
  const source = objectOrNull(raw) ?? {};
  return {
    enabled: asBool(source.enabled, false),
    conversation: normalizeConversation(source.conversation),
    sessionId: asString(source.sessionId).trim().slice(0, 200),
    windows: normalizeWindows(source.windows),
    intervalMinutes: clampInt(source.intervalMinutes, 5, 1440, 90),
    randomness: clampInt(source.randomness, 0, 10, 5),
    dailyLimit: clampInt(source.dailyLimit, 0, 100, 6),
    quietAfterReplyMinutes: clampInt(source.quietAfterReplyMinutes, 0, 720, 15),
    topic: asString(source.topic).slice(0, 500),
    timezone: asString(source.timezone).trim().slice(0, 64),
  };
}

/** One 话题库 entry: 一级分类 / 二级分类 / 描述. */
export function normalizeTopic(raw, now = Date.now()) {
  const source = objectOrNull(raw);
  if (!source) return null;
  const category = asString(source.category).trim().slice(0, 40);
  const subcategory = asString(source.subcategory).trim().slice(0, 40);
  const summary = asString(source.summary).trim().slice(0, 500);
  if (!category || !summary) return null;
  const id = asString(source.id).trim().replace(/[^\w-]/g, '').slice(0, 48)
    || `tp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const createdAtValue = Number.isFinite(source.createdAt) && source.createdAt > 0 ? source.createdAt : null;
  const updatedAtValue = Number.isFinite(source.updatedAt) && source.updatedAt > 0 ? source.updatedAt : null;
  const createdAt = createdAtValue ?? updatedAtValue ?? now;
  const updatedAt = Math.max(createdAt, updatedAtValue ?? createdAt);
  return {
    id,
    category,
    subcategory,
    summary,
    pinned: asBool(source.pinned, false),
    createdAt,
    updatedAt: Math.max(createdAt, updatedAt),
  };
}

export function normalizeTopics(raw) {
  const source = objectOrNull(raw) ?? {};
  const now = Date.now();
  const seen = new Set();
  const items = [];
  for (const value of Array.isArray(source.items) ? source.items.slice(0, 2000) : []) {
    const topic = normalizeTopic(value, now);
    if (!topic || seen.has(topic.id)) continue;
    seen.add(topic.id);
    items.push(topic);
  }
  items.sort((left, right) => right.updatedAt - left.updatedAt);
  return {
    sensitivity: clampInt(source.sensitivity, 0, 10, DEFAULT_SETTINGS.topics.sensitivity),
    forgetDays: clampInt(source.forgetDays, 0, 3650, DEFAULT_SETTINGS.topics.forgetDays),
    items,
  };
}

export function normalizeScheduled(raw) {
  const source = objectOrNull(raw) ?? {};
  const allowedPrivateChats = [];
  const allowedBots = [];
  const seen = new Set();
  const botSeen = new Set();
  for (const value of Array.isArray(source.allowedBots) ? source.allowedBots.slice(0, 200) : []) {
    const item = objectOrNull(value);
    const channel = asString(item?.channel).trim().slice(0, 40);
    const botId = asString(item?.botId).trim().slice(0, 128);
    if (!channel || !botId || botSeen.has(`${channel}\0${botId}`)) continue;
    botSeen.add(`${channel}\0${botId}`);
    allowedBots.push({ channel, botId });
  }
  for (const value of Array.isArray(source.allowedPrivateChats) ? source.allowedPrivateChats.slice(0, 200) : []) {
    const item = objectOrNull(value);
    if (!item || !['qq', 'weixin'].includes(item.channel)) continue;
    const botId = asString(item.botId).trim().slice(0, 128);
    const conversationKey = asString(item.conversationKey).trim().slice(0, 256);
    const sessionId = asString(item.sessionId).trim().slice(0, 200);
    if (!botId || !sessionId || !(item.channel === 'qq' ? conversationKey.startsWith('c2c:') : conversationKey.startsWith('p2p:'))) continue;
    const identity = `${item.channel}\0${botId}\0${conversationKey}\0${sessionId}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    allowedPrivateChats.push({ channel: item.channel, botId, conversationKey, sessionId });
    if (!botSeen.has(`${item.channel}\0${botId}`)) {
      botSeen.add(`${item.channel}\0${botId}`);
      allowedBots.push({ channel: item.channel, botId });
    }
  }
  const jobs = [];
  const jobIds = new Set();
  for (const value of Array.isArray(source.jobs) ? source.jobs : []) {
    const item = objectOrNull(value);
    if (!item || typeof item.channel !== 'string' || !item.channel || item.channel === 'email') continue;
    const id = asString(item.id).trim().slice(0, 80);
    const botId = asString(item.botId).trim().slice(0, 128);
    const conversationKey = asString(item.conversationKey).trim().slice(0, 256);
    const targetId = asString(item.targetId).trim().slice(0, 128);
    const sessionId = asString(item.sessionId).trim().slice(0, 200);
    const route = objectOrNull(item.route);
    const prompt = asString(item.prompt).trim().slice(0, 2000);
    const status = ['queued', 'sending', 'sent', 'failed', 'cancelled'].includes(item.status) ? item.status : 'failed';
    const legacyPrivate = item.channel === 'qq' ? conversationKey.startsWith('c2c:') : item.channel === 'weixin' && conversationKey.startsWith('p2p:');
    if (!id || jobIds.has(id) || !botId || !sessionId || !prompt || !Number.isFinite(item.scheduledAt)
      || (!legacyPrivate && (!targetId || !route))) continue;
    jobIds.add(id);
    jobs.push({ id, channel: item.channel, botId, conversationKey, targetId, route, sessionId, prompt,
      chatLabel: asString(item.chatLabel).slice(0, 100), scheduledAt: item.scheduledAt,
      status,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      sentAt: Number.isFinite(item.sentAt) ? item.sentAt : null,
      error: asString(item.error).slice(0, 500),
    });
  }
  const keptHistory = jobs.filter((job) => !['queued', 'sending'].includes(job.status)).slice(-400);
  const active = jobs.filter((job) => ['queued', 'sending'].includes(job.status));
  return { enabled: asBool(source.enabled, false), allowedPrivateChats, allowedBots,
    jobs: [...keptHistory, ...active].sort((a, b) => a.createdAt - b.createdAt) };
}

function normalizeBotStates(raw) {
  const source = objectOrNull(raw) ?? {};
  const bots = {};
  for (const [botId, value] of Object.entries(source)) {
    const item = objectOrNull(value);
    if (!item) continue;
    bots[botId] = {
      nextDueAt: Number.isFinite(item.nextDueAt) ? item.nextDueAt : 0,
      lastSentAt: Number.isFinite(item.lastSentAt) ? item.lastSentAt : 0,
      lastReplyAt: Number.isFinite(item.lastReplyAt) ? item.lastReplyAt : 0,
      dayKey: asString(item.dayKey),
      sentToday: clampInt(item.sentToday, 0, 1000, 0),
      lastTexts: Array.isArray(item.lastTexts)
        ? item.lastTexts.filter((t) => typeof t === 'string').slice(0, 5)
        : [],
      lastError: asString(item.lastError).slice(0, 300),
    };
  }
  return bots;
}

export function normalizeSettings(raw) {
  const source = objectOrNull(raw) ?? {};
  const segmentSource = objectOrNull(source.segment) ?? {};
  const autoSource = objectOrNull(source.auto) ?? {};
  const stateSource = objectOrNull(source.state) ?? {};
  const segment = {
    enabled: asBool(segmentSource.enabled, DEFAULT_SETTINGS.segment.enabled),
    maxChars: clampInt(segmentSource.maxChars, 120, 1800, DEFAULT_SETTINGS.segment.maxChars),
    minDelayMs: clampInt(segmentSource.minDelayMs, 0, 15000, DEFAULT_SETTINGS.segment.minDelayMs),
    maxDelayMs: clampInt(segmentSource.maxDelayMs, 0, 15000, DEFAULT_SETTINGS.segment.maxDelayMs),
    charsPerSecond: clampNumber(segmentSource.charsPerSecond, 1, 40, DEFAULT_SETTINGS.segment.charsPerSecond),
  };
  if (segment.maxDelayMs < segment.minDelayMs) segment.maxDelayMs = segment.minDelayMs;

  const botsIn = objectOrNull(autoSource.bots) ?? {};
  const bots = {};
  for (const [botId, value] of Object.entries(botsIn)) {
    if (typeof botId !== 'string' || !botId) continue;
    bots[botId] = normalizeBotConfig(value);
  }

  return {
    version: SETTINGS_VERSION,
    segment,
    auto: {
      enabled: asBool(autoSource.enabled, DEFAULT_SETTINGS.auto.enabled),
      prompt: asString(autoSource.prompt).trim().slice(0, 4000) || DEFAULT_PROMPT,
      bots,
    },
    state: {
      bots: normalizeBotStates(stateSource.bots),
    },
    topics: normalizeTopics(source.topics),
    scheduled: normalizeScheduled(source.scheduled),
  };
}

/**
 * Persistent settings document. `data` is a live object shared with the
 * segmenter and scheduler; `replace` mutates it in place so those readers
 * never hold a stale reference.
 */
export class SettingsStore {
  #path;
  #timer = null;
  #writing = false;
  #dirty = false;

  constructor(path) {
    this.#path = path;
    this.data = normalizeSettings(readJsonSync(path));
  }

  get path() {
    return this.#path;
  }

  replace(raw) {
    const next = normalizeSettings(raw);
    Object.assign(this.data, next);
    this.#dirty = true;
    this.persist();
    return this.data;
  }

  /** Schedule an atomic write; coalesces bursts into one file operation. */
  persist() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, 350);
    this.#timer.unref?.();
  }

  flush() {
    if (this.#writing || !this.#dirty) return;
    this.#writing = true;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.#path);
      this.#dirty = false;
    } catch (error) {
      console.warn('[dsh-im-companion] 保存设置失败：', error?.message ?? error);
    } finally {
      this.#writing = false;
    }
  }

  dispose() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.flush();
  }
}

export function readJsonSync(path) {
  try {
    const text = readFileSync(path, 'utf8');
    return text.trim() ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}