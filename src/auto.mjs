import { randomUUID } from 'node:crypto';
import { clampInt, formatTime, sleep } from './util.mjs';
import { pacingDelayMs, splitParagraphs } from './splitter.mjs';
import { DEFAULT_PROMPT } from './settings.mjs';
import { chatIdFromSessionId } from './onebot.mjs';

const TICK_MS = 30_000;
const SHUTDOWN = new Set(['bot-not-connected', 'unknown-bot', 'delivery-failed']);
const MAX_BUBBLES = 6;

/** Shared dsh-im delivery path for automatic and model-scheduled messages. */
export async function deliverDshImPieces({ botId, channel, conversation, pieces, ensureTarget, sendText, segment, beforeSend, afterSend }) {
  const targetId = await ensureTarget(botId, channel, conversation.kind, conversation.route);
  for (let index = 0; index < pieces.length; index += 1) {
    if (beforeSend) await beforeSend();
    await sendText(botId, targetId, pieces[index]);
    if (afterSend) afterSend();
    if (index < pieces.length - 1) {
      const delay = Math.min(1500, pacingDelayMs(pieces[index], segment));
      if (delay > 0) await sleep(delay);
    }
  }
}

function minutesOf(hhmm) {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

function zonedNow(nowMs, timeZone) {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = {};
    for (const part of formatter.formatToParts(new Date(nowMs))) parts[part.type] = part.value;
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      minutes: Number(parts.hour) * 60 + Number(parts.minute),
    };
  } catch {
    const date = new Date(nowMs);
    return {
      day: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
      minutes: date.getHours() * 60 + date.getMinutes(),
    };
  }
}

export function inWindow(windows, minutes) {
  for (const window of Array.isArray(windows) ? windows : []) {
    if (!window || typeof window.start !== 'string' || typeof window.end !== 'string') continue;
    const start = minutesOf(window.start);
    const end = minutesOf(window.end);
    if (start <= end) {
      if (minutes >= start && minutes < end) return true;
    } else if (minutes >= start || minutes < end) {
      return true;
    }
  }
  return false;
}

export function nextWindowDelayMs(windows, minutes) {
  let best = 24 * 60;
  for (const window of Array.isArray(windows) ? windows : []) {
    if (!window?.start) continue;
    const start = minutesOf(window.start);
    const delta = (start - minutes + 24 * 60) % (24 * 60);
    best = Math.min(best, delta === 0 ? 24 * 60 : delta);
  }
  return best * 60_000;
}

/**
 * Map randomness 0..10 onto an interval factor:
 *   0  -> [0, 2]    fully random
 *   10 -> [1, 1]    fixed interval
 */
export function randomIntervalMinutes(intervalMinutes, randomness) {
  const value = clampInt(randomness, 0, 10, 5);
  const spread = (10 - value) / 10;
  const noise = Math.random() * 2 - 1;
  const factor = 1 + spread * noise;
  return Math.max(1, Math.round(Number(intervalMinutes) * factor));
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function weekdayOf(timeZone, nowMs = Date.now()) {
  try {
    const name = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || undefined, weekday: 'short' }).format(new Date(nowMs));
    const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
    return index >= 0 ? WEEKDAYS[index] : '';
  } catch {
    return WEEKDAYS[new Date(nowMs).getDay()];
  }
}

function formatTopics(items) {
  const list = Array.isArray(items) ? items.slice(0, 40) : [];
  if (!list.length) return '';
  const lines = list.map((item) => {
    const category = [item.category, item.subcategory].filter(Boolean).join(' / ');
    return `${item.pinned ? '★ ' : ''}${category}${category ? '：' : ''}${item.summary}`;
  });
  return `话题库里记着这些内容，必要时可以参考，不要硬塞进来：\n${lines.join('\n')}`;
}

function formatLastTexts(state) {
  if (!Array.isArray(state?.lastTexts) || !state.lastTexts.length) return '';
  const lines = state.lastTexts.slice(0, 3).map((text, index) => `${index + 1}. ${text}`);
  return `你最近主动发过这些内容，换点新的，不要重复：\n${lines.join('\n')}`;
}

/** Fill the user's prompt template; unknown placeholders are dropped. */
export function renderPrompt(template, vars) {
  const text = typeof template === 'string' && template.trim() ? template : DEFAULT_PROMPT;
  return text
    .replace(/\{\{\s*([a-zA-Z][\w]*)\s*\}\}/g, (_match, name) => {
      const value = vars?.[name];
      return typeof value === 'string' ? value : '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The trigger is an ordinary prompt inside the target Session: the Agent runs
 * with its real system prompt, memory, and every other plugin's context
 * injection, then the assistant reply naturally belongs to that conversation.
 */
export function buildPrompt({ cfg, state, topicHint, time, weekday, date, prompt, topics }) {
  return renderPrompt(prompt, {
    time,
    weekday: weekday ?? '',
    date: date ?? '',
    topic: cfg?.topic ? `这次可以聊的方向：${cfg.topic}` : '',
    topics: formatTopics(topics),
    topicHints: typeof topicHint === 'string' ? topicHint : '',
    lastTexts: formatLastTexts(state),
  });
}

export function createAutoMessenger({
  ctx,
  store,
  log,
  ensureTarget,
  sendText,
  conversations,
  context,
  topics,
  onebot,
}) {
  let timer = null;
  let ticking = false;
  const sending = new Set();

  const settings = () => store.data;

  function stateFor(botId) {
    const state = settings().state.bots;
    if (!state[botId]) {
      state[botId] = {
        nextDueAt: 0,
        lastSentAt: 0,
        lastReplyAt: 0,
        dayKey: '',
        sentToday: 0,
        lastTexts: [],
        lastError: '',
      };
    }
    return state[botId];
  }

  /**
   * Prefer the chosen Session, otherwise the latest unarchived Session bound to
   * this bot. Delivery only targets a real Session, because the proactive turn
   * must run inside that conversation.
   */
  async function resolveDelivery(entity, cfg) {
    if (entity.chatId) {
      const sessions = Array.isArray(entity.sessions) ? entity.sessions : [];
      const preferred = cfg.sessionId
        ? sessions.find((item) => item.sessionId === cfg.sessionId)
        : null;
      const chosen = preferred ?? sessions[0];
      if (!chosen) return null;
      return {
        conversation: {
          key: chosen.key,
          kind: chosen.kind,
          route: chosen.route,
          label: chosen.label,
        },
        sessionId: chosen.sessionId,
        archived: Boolean(chosen.archived),
      };
    }
    const selected = await conversations.selectSession(entity, cfg.sessionId);
    if (!selected) return null;
    return {
      conversation: {
        key: selected.key,
        kind: selected.kind,
        route: selected.route,
        label: selected.label,
      },
      sessionId: selected.sessionId,
      archived: Boolean(selected.archived),
    };
  }

  /**
   * In a live onebot chat the bridge delivers the turn's final text itself,
   * using our patched outbound pipeline for the paragraph split. Only when it
   * stayed silent (no outbound call observed) do we push through its own
   * qq_send_segments tool, so the same message never ships twice.
   */
  async function deliverViaOnebot(delivery, text, pieces) {
    const chatId = delivery?.conversation?.route?.chatId ?? delivery?.conversation?.key;
    if (!chatId) throw new Error('没有可用的 QQ 会话');
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      if (onebot?.deliveredRecently?.(chatId, text)) return;
      await sleep(400);
    }
    const rejection = onebot?.lastRejection?.(chatId);
    if (rejection) {
      throw new Error(`QQ 发送失败：${rejection?.message ?? rejection}`);
    }
    log('info', `QQ bridge 没有投递这条主动消息，改用 bridge 兜底发送（${chatId}）`);
    await onebot.sendSegments(chatId, pieces);
  }

  async function dispatch(entity, cfg, st, delivery) {
    if (!delivery?.conversation?.route) throw new Error('还没有选择发送目标');
    if (!delivery.sessionId) throw new Error('没有可用的对话会话');

    const now = Date.now();
    const zoned = zonedNow(now, cfg.timezone);
    const time = formatTime(now) || new Date(now).toISOString();
    const prompt = buildPrompt({
      cfg,
      state: st,
      topicHint: topics?.autoHint?.(),
      time,
      weekday: weekdayOf(cfg.timezone, now),
      date: zoned.day,
      prompt: settings().auto.prompt,
      topics: topics?.list?.(),
    });
    // The channel prefix makes dsh-im treat this prompt as IM-originated, so
    // its Session mirror skips the reply instead of delivering a duplicate.
    const requestId = `${entity.channel || 'im'}-proactive-${randomUUID()}`;
    await context.promptSession(delivery.sessionId, requestId, prompt);
    const text = await context.waitForTurn(delivery.sessionId, requestId);
    const pieces = splitParagraphs(text, { maxBubbles: MAX_BUBBLES });
    if (!pieces.length) throw new Error('消息为空');

    if (entity.channel === 'onebot') {
      await deliverViaOnebot(delivery, text, pieces);
    } else {
      await deliverDshImPieces({
        botId: entity.botId, channel: entity.channel, conversation: delivery.conversation,
        pieces, ensureTarget, sendText, segment: settings().segment,
      });
    }

    if (st.dayKey !== zoned.day) {
      st.dayKey = zoned.day;
      st.sentToday = 0;
    }
    st.lastSentAt = now;
    st.sentToday += 1;
    st.lastTexts = [text, ...(st.lastTexts ?? [])].slice(0, 5);
    st.lastError = '';
    const minutes = randomIntervalMinutes(cfg.intervalMinutes, cfg.randomness);
    st.nextDueAt = now + minutes * 60_000;
    store.persist();
    log('info', `主动消息已发送（${entity.label ?? entity.entityId}，${pieces.length} 段，下次约 ${minutes} 分钟后）`);
    return { text, pieces: pieces.length, nextDueAt: st.nextDueAt, sessionId: delivery.sessionId };
  }

  async function maybeSend(entity, cfg) {
    const st = stateFor(entity.entityId);
    const now = Date.now();
    if (st.nextDueAt && now < st.nextDueAt) return null;

    const zoned = zonedNow(now, cfg.timezone);
    if (st.dayKey !== zoned.day) {
      st.dayKey = zoned.day;
      st.sentToday = 0;
    }

    if (!inWindow(cfg.windows, zoned.minutes)) {
      st.nextDueAt = now + nextWindowDelayMs(cfg.windows, zoned.minutes);
      store.persist();
      return null;
    }
    if (cfg.dailyLimit > 0 && st.sentToday >= cfg.dailyLimit) {
      st.nextDueAt = now + nextWindowDelayMs(cfg.windows, zoned.minutes);
      store.persist();
      return null;
    }
    if (cfg.quietAfterReplyMinutes > 0 && st.lastReplyAt > 0
      && now - st.lastReplyAt < cfg.quietAfterReplyMinutes * 60_000) {
      st.nextDueAt = now + 10 * 60_000;
      store.persist();
      return null;
    }
    const delivery = await resolveDelivery(entity, cfg);
    if (!delivery) {
      st.nextDueAt = now + 30 * 60_000;
      store.persist();
      return null;
    }
    if (sending.has(entity.entityId)) return null;
    sending.add(entity.entityId);
    try {
      return await dispatch(entity, cfg, st, delivery);
    } catch (error) {
      const code = error?.code ?? '';
      st.lastError = `${code ? `${code}: ` : ''}${error?.message ?? error}`.slice(0, 300);
      st.nextDueAt = Date.now() + (SHUTDOWN.has(code) ? 30 * 60_000 : 5 * 60_000);
      store.persist();
      log('warn', `主动消息发送失败（${entity.label ?? entity.entityId}）：${st.lastError}`);
      return null;
    } finally {
      sending.delete(entity.entityId);
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      if (!settings().auto.enabled) return;
      migrateLegacyOnebot();
      const units = await conversations.entities();
      for (const entity of units) {
        const cfg = settings().auto.bots[entity.entityId];
        if (!cfg?.enabled) continue;
        try {
          await maybeSend(entity, cfg);
        } catch (error) {
          log('warn', `调度失败（${entity.label ?? entity.entityId}）：${error?.message ?? error}`);
        }
      }
    } finally {
      ticking = false;
    }
  }

  async function sendNow(entityId, override = null) {
    migrateLegacyOnebot();
    const units = await conversations.entities();
    const entity = units.find((item) => item.entityId === entityId)
      ?? units.find((item) => item.botId === entityId);
    if (!entity) throw new Error('机器人或 QQ 会话不存在或未连接');
    const cfg = override ?? settings().auto.bots[entity.entityId];
    if (!cfg) throw new Error('这个机器人还没有自动发送配置');
    const delivery = await resolveDelivery(entity, cfg);
    if (!delivery) {
      throw new Error(entity.channel === 'onebot'
        ? '这个 QQ 私聊还没有会话，先给 QQ 机器人发一句话让它建立会话'
        : '还没有可发送的会话，先在 dsh-im 里和这个机器人聊一句');
    }
    const st = stateFor(entity.entityId);
    if (sending.has(entity.entityId)) throw new Error('这个会话正在发送，请稍候');
    sending.add(entity.entityId);
    try {
      return await dispatch(entity, cfg, st, delivery);
    } catch (error) {
      st.lastError = `${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}`.slice(0, 300);
      store.persist();
      throw error;
    } finally {
      sending.delete(entity.entityId);
    }
  }

  async function noteReply({ channel, sessionId }) {
    try {
      const conversation = await conversations.resolveBySession(channel, sessionId);
      if (!conversation) return;
      const st = stateFor(conversation.entityId ?? conversation.botId);
      st.lastReplyAt = Date.now();
      if (st.nextDueAt && st.nextDueAt < st.lastReplyAt) st.nextDueAt = 0;
      store.persist();
    } catch {
      // bookkeeping only
    }
  }

  /** Move the old single-QQ-bot config onto its per-chat card. */
  function migrateLegacyOnebot() {
    const legacy = settings().auto.bots?.onebot;
    if (!legacy) return;
    const chatId = legacy.sessionId ? chatIdFromSessionId(legacy.sessionId) : null;
    if (chatId) {
      const key = `onebot:${chatId}`;
      if (!settings().auto.bots[key]) settings().auto.bots[key] = { ...legacy };
      if (settings().state.bots.onebot && !settings().state.bots[key]) {
        settings().state.bots[key] = { ...settings().state.bots.onebot };
      }
    }
    delete settings().auto.bots.onebot;
    store.persist();
  }

  function start() {
    if (timer) return;
    migrateLegacyOnebot();
    timer = setInterval(() => { void tick(); }, TICK_MS);
    timer.unref?.();
    setTimeout(() => { void tick(); }, 6_000).unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function snapshot() {
    const bots = settings().auto.bots;
    const out = {};
    for (const [botId, cfg] of Object.entries(bots)) {
      const st = settings().state.bots[botId] ?? {};
      out[botId] = {
        nextDueAt: st.nextDueAt ?? 0,
        lastSentAt: st.lastSentAt ?? 0,
        lastReplyAt: st.lastReplyAt ?? 0,
        sentToday: st.sentToday ?? 0,
        dayKey: st.dayKey ?? '',
        lastError: st.lastError ?? '',
        lastTexts: Array.isArray(st.lastTexts) ? st.lastTexts : [],
      };
    }
    return out;
  }

  return { start, stop, tick, sendNow, noteReply, snapshot };
}