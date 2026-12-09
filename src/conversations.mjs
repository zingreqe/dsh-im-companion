import { join } from 'node:path';
import { dshHome, readJsonSync, shortId } from './util.mjs';

const LAYOUT = {
  weixin: { dir: 'integrations/dsh-weixin', group: 'accounts' },
  qq: { dir: 'integrations/dsh-qq', group: 'bots' },
};

const CACHE_TTL_MS = 10_000;
const CHANNEL_LABELS = {
  weixin: '微信',
  qq: 'QQ',
  feishu: '飞书',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  dingtalk: '钉钉',
  wecom: '企业微信',
  'wecom-app': '企业微信应用',
  matrix: 'Matrix',
  imessage: 'iMessage',
  email: '邮件',
  onebot: 'QQ（dsh-onebot-qq）',
};

function botDisplayLabel(bot) {
  const channel = CHANNEL_LABELS[bot.channel] ?? bot.channel;
  return bot.label ?? `${channel} · ${bot.botId}`;
}

function statePath(botId, channel) {
  const layout = LAYOUT[channel];
  if (!layout) return null;
  return join(dshHome(), layout.dir, layout.group, botId, 'state.json');
}

function configPath(channel) {
  const layout = LAYOUT[channel];
  if (!layout) return null;
  return join(dshHome(), layout.dir, 'config.json');
}

/**
 * Turn one channel session key into a delivery conversation.
 * weixin: `p2p:<openid>@im.wechat` -> kind user, route {toUserId}
 * qq:     `c2c:<openid>` / `group:<groupOpenId>` -> kind user/group
 */
export function conversationFromKey(channel, key) {
  if (typeof channel !== 'string' || typeof key !== 'string') return null;
  if (channel === 'weixin') {
    const match = /^p2p:(.+)$/.exec(key);
    if (!match) return null;
    return {
      key,
      kind: 'user',
      route: { toUserId: match[1] },
      label: `微信 · 私聊 ${shortId(match[1])}`,
    };
  }
  if (channel === 'qq') {
    const user = /^c2c:(.+)$/.exec(key);
    if (user) {
      return {
        key,
        kind: 'user',
        route: { userOpenId: user[1] },
        label: `QQ · 私聊 ${shortId(user[1])}`,
      };
    }
    const group = /^group:(.+)$/.exec(key);
    if (group) {
      return {
        key,
        kind: 'group',
        route: { groupOpenId: group[1] },
        label: `QQ · 群 ${shortId(group[1])}`,
      };
    }
  }
  return null;
}

/** Fallback conversation for the verified bot owner, from channel config. */
function ownerFallback(botId, channel) {
  const config = readJsonSafe(configPath(channel));
  if (!config) return null;
  if (channel === 'weixin') {
    const account = (Array.isArray(config.accounts) ? config.accounts : [])
      .find((item) => item?.botId === botId);
    const owner = typeof account?.ownerUserId === 'string' ? account.ownerUserId.trim() : '';
    if (!owner) return null;
    return {
      key: `p2p:${owner}`,
      kind: 'user',
      route: { toUserId: owner },
      label: '微信 · 默认私聊',
    };
  }
  if (channel === 'qq') {
    const bot = (Array.isArray(config.bots) ? config.bots : [])
      .find((item) => item?.botId === botId);
    const owner = typeof bot?.ownerUserOpenid === 'string' ? bot.ownerUserOpenid.trim() : '';
    if (!owner) return null;
    return {
      key: `c2c:${owner}`,
      kind: 'user',
      route: { userOpenId: owner },
      label: 'QQ · 默认私聊',
    };
  }
  return null;
}

function readJsonSafe(path) {
  if (!path) return null;
  return readJsonSync(path);
}

function summaryTime(summary) {
  const candidates = [
    summary?.updatedAt,
    summary?.header?.lastActivityAt,
    summary?.header?.updatedAt,
    summary?.header?.createdAt,
    summary?.projections?.values?.lastActivityAt,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

export function createConversationService({ listBots, listTargets, describeConversationSync, log, ctx, onebot }) {
  const cache = new Map();
  let cachedBots = { at: 0, bots: [] };
  let cachedSessions = { at: 0, map: new Map() };

  async function bots() {
    if (Date.now() - cachedBots.at < CACHE_TTL_MS) return cachedBots.bots;
    try {
      const list = await listBots();
      const merged = Array.isArray(list)
        ? list.filter((bot) => bot && typeof bot.botId === 'string' && typeof bot.channel === 'string')
        : [];
      try {
        if (onebot?.available?.()) {
          merged.push({ botId: 'onebot', channel: 'onebot', label: 'QQ（dsh-onebot-qq）' });
        }
      } catch {
        // onebot is optional; ignore its failures
      }
      cachedBots = { at: Date.now(), bots: merged };
    } catch (error) {
      log('warn', `读取机器人列表失败：${error?.message ?? error}`);
      return cachedBots.bots;
    }
    return cachedBots.bots;
  }

  async function targetsFor(bot) {
    if (bot.channel === 'onebot' || !listTargets) return [];
    try {
      const result = await listTargets(bot.botId);
      const targets = Array.isArray(result) ? result : result?.targets;
      return Array.isArray(targets) ? targets.filter((target) => target?.kind === 'user' && target?.targetId && target?.route) : [];
    } catch (error) {
      log('warn', `读取 ${bot.channel}/${bot.botId} 投递目标失败：${error?.message ?? error}`);
      return [];
    }
  }

  function invalidate() {
    cache.clear();
    cachedBots = { at: 0, bots: [] };
    cachedSessions = { at: 0, map: new Map() };
  }

  function readState(botId, channel) {
    return readJsonSafe(statePath(botId, channel));
  }

  function conversationsFor(bot, { force = false } = {}) {
    const key = `${bot.channel}:${bot.botId}`;
    if (bot.channel === 'onebot') {
      const hit = cache.get(key);
      if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.list;
      let list = [];
      try {
        list = (onebot?.sessions?.() ?? []).map((session) => ({
          key: session.chatId,
          kind: session.kind === 'group' ? 'group' : 'user',
          route: { chatId: session.chatId },
          label: session.label,
          sessionId: session.sessionId,
        }));
      } catch {
        list = [];
      }
      cache.set(key, { at: Date.now(), list });
      return list;
    }
    const hit = cache.get(key);
    if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.list;
    const out = new Map();
    const state = readState(bot.botId, bot.channel);
    const sessions = state && typeof state.sessions === 'object' && state.sessions ? state.sessions : {};
    for (const sessionKey of Object.keys(sessions)) {
      const conversation = conversationFromKey(bot.channel, sessionKey);
      if (!conversation) continue;
      const stored = { ...conversation, sessionId: typeof sessions[sessionKey] === 'string' ? sessions[sessionKey] : '' };
      if (!out.has(stored.key)) out.set(stored.key, stored);
    }
    const fallback = ownerFallback(bot.botId, bot.channel);
    if (fallback && !out.has(fallback.key)) out.set(fallback.key, { ...fallback, sessionId: '' });
    const list = [...out.values()];
    cache.set(key, { at: Date.now(), list });
    return list;
  }

  /** Session id -> { updatedAt, archived } for every visible top-level session. */
  async function sessionSnapshot() {
    if (Date.now() - cachedSessions.at < CACHE_TTL_MS) return cachedSessions.map;
    const map = new Map();
    try {
      const archived = new Set(
        ctx?.get?.('workspaceRegistry')?.archivedSessionIds
        ?? ctx?.get?.('workspaces')?.archivedSessionIds
        ?? [],
      );
      const controller = ctx?.get?.('sessionController');
      let summaries = null;
      if (controller?.list) summaries = await controller.list();
      if (!summaries) {
        const store = ctx?.get?.('sessions');
        summaries = (store?.list?.() ?? []).map((session) => ({
          sessionId: session.id,
          updatedAt: typeof session.header?.updatedAt === 'number' ? session.header.updatedAt : 0,
        }));
      }
      for (const summary of Array.isArray(summaries) ? summaries : []) {
        const sessionId = summary?.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) continue;
        if (summary.origin === 'subagent') continue;
        map.set(sessionId, {
          updatedAt: summaryTime(summary),
          archived: archived.has(sessionId),
          blank: summary.blank === true,
        });
      }
    } catch (error) {
      log('warn', `读取会话列表失败：${error?.message ?? error}`);
    }
    cachedSessions = { at: Date.now(), map };
    return map;
  }

  /** Bot-bound IM conversations enriched with Session activity / archive state. */
  async function sessionsFor(bot, { force = false } = {}) {
    const snapshot = await sessionSnapshot();
    const list = conversationsFor(bot, { force }).filter((item) => item.sessionId);
    const out = [];
    for (const conversation of list) {
      const meta = snapshot.get(conversation.sessionId);
      if (meta?.blank) continue;
      out.push({
        sessionId: conversation.sessionId,
        key: conversation.key,
        kind: conversation.kind,
        route: conversation.route,
        label: conversation.label,
        updatedAt: meta?.updatedAt ?? 0,
        archived: meta?.archived ?? false,
      });
    }
    out.sort((left, right) => right.updatedAt - left.updatedAt);
    return out;
  }

  /**
   * Resolve the Session a proactive message should continue: an explicit
   * non-archived choice, else the most recently active non-archived bound
   * Session, else the configured conversation / owner fallback.
   */
  async function selectSession(bot, preferredSessionId) {
    const sessions = await sessionsFor(bot);
    const open = sessions.filter((item) => !item.archived);
    if (preferredSessionId) {
      const preferred = sessions.find((item) => item.sessionId === preferredSessionId);
      if (preferred) return { ...preferred, source: 'explicit' };
    }
    if (open.length) return { ...open[0], source: 'latest' };
    const anyBound = sessions[0];
    if (anyBound) return { ...anyBound, source: 'latest', archived: true };
    return null;
  }

  /**
   * Dispatch units: one card per dsh-im bot, but one card per QQ chat for the
   * onebot bridge, so several private chats can run their own schedule.
   */
  async function entities() {
    const list = await bots();
    const out = [];
    for (const bot of list) {
      if (bot.channel === 'onebot') {
        const chats = conversationsFor(bot);
        let sessions = [];
        try {
          sessions = await sessionsFor(bot);
        } catch {
          sessions = [];
        }
        for (const chat of chats) {
          out.push({
            entityId: `onebot:${chat.key}`,
            chatId: chat.key,
            botId: bot.botId,
            channel: 'onebot',
            label: chat.label,
            botLabel: bot.label,
            conversations: [chat],
            sessions: sessions.filter((item) => item.key === chat.key),
          });
        }
        continue;
      }
      out.push({
        entityId: bot.botId,
        chatId: '',
        botId: bot.botId,
        channel: bot.channel,
        label: botDisplayLabel(bot),
        botLabel: botDisplayLabel(bot),
        conversations: conversationsFor(bot),
        sessions: await sessionsFor(bot),
        targets: await targetsFor(bot),
      });
    }
    return out;
  }

  async function resolveBySession(channel, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    if (channel === 'onebot') {
      let hit = null;
      try {
        hit = (onebot?.sessions?.() ?? []).find((session) => session.sessionId === sessionId) ?? null;
      } catch {
        hit = null;
      }
      if (!hit) return null;
      return {
        botId: 'onebot',
        channel: 'onebot',
        entityId: `onebot:${hit.chatId}`,
        key: hit.chatId,
        kind: hit.kind === 'group' ? 'group' : 'user',
        route: { chatId: hit.chatId },
        label: hit.label,
      };
    }
    const candidates = (await bots()).filter((bot) => bot.channel === channel);
    for (const bot of candidates) {
      const state = readState(bot.botId, bot.channel);
      const sessions = state && typeof state.sessions === 'object' && state.sessions ? state.sessions : {};
      for (const [sessionKey, value] of Object.entries(sessions)) {
        if (value !== sessionId) continue;
        const conversation = conversationFromKey(bot.channel, sessionKey);
        if (conversation) {
          return { botId: bot.botId, channel: bot.channel, entityId: bot.botId, ...conversation };
        }
      }
    }
    return null;
  }

  return {
    bots,
    entities,
    invalidate,
    conversationsFor,
    sessionsFor,
    targetsFor,
    describeConversationSync,
    selectSession,
    resolveBySession,
  };
}