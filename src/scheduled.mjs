import { randomUUID } from 'node:crypto';
import { normalizeScheduled } from './settings.mjs';
import { splitParagraphs } from './splitter.mjs';
import { deliverDshImPieces } from './auto.mjs';

const CHANNELS = new Set(['qq', 'weixin', 'feishu', 'telegram', 'discord', 'slack', 'dingtalk', 'wecom', 'wecomapp', 'wecom-app', 'matrix', 'imessage', 'whatsapp']);
const UNSUPPORTED = new Set(['email', 'office', 'onebot']);
const TICK_MS = 10_000;
const MAX_PENDING = 100;
const MAX_BUBBLES = 6;
const MIN_DELAY_MS = 15_000;
const MAX_DELAY_MS = 365 * 24 * 60 * 60_000;
const PRIVATE_KEY = { qq: 'c2c:', weixin: 'p2p:' };
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i;
function parseTime(value) { return typeof value === 'string' && ZONED_TIME.test(value) ? Date.parse(value) : NaN; }

/** A claimed inbox message identifies this turn; a session binding alone does not. */
export function createScheduledService({ ctx, store, conversations, context, ensureTarget, sendText, log }) {
  const origins = new WeakMap();
  const activeBySession = new Map();
  let toolsRef = null;
  let toolDisposer = null;
  let timer = null;
  let running = false;
  let stopped = false;
  const settings = () => store.data.scheduled;
  function persistNow() { store.persist(); store.flush(); }
  const publicJob = (job) => ({ ...job });
  const snapshot = () => ({ enabled: settings().enabled,
    allowedBots: settings().allowedBots.map((entry) => ({ ...entry })),
    allowedPrivateChats: settings().allowedPrivateChats.map((entry) => ({ ...entry })),
    jobs: settings().jobs.slice().sort((a, b) => a.scheduledAt - b.scheduledAt).map(publicJob) });

  // The DSH agent/inbox/claimed event is emitted for the message belonging to
  // the live turn, including Web steering. Never infer the source from the last
  // binding of a Session, the model's text, or the rpcId prefix alone.
  function claim({ agent, message, turn }) {
    if (!agent || !Number.isSafeInteger(turn)) return;
    const rpcId = message?.source?.kind === 'user' ? message.source.rpcId : null;
    const prefix = typeof rpcId === 'string' ? rpcId.slice(0, rpcId.indexOf('-')) : '';
    const channel = typeof rpcId === 'string' && CHANNELS.has(prefix)
      && new RegExp(`^${prefix}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, 'i').test(rpcId)
      ? prefix : null;
    origins.set(agent, { turn, channel: CHANNELS.has(channel) ? channel : null });
    if (agent.session?.id) activeBySession.set(agent.session.id, agent);
  }
  function end(session, event) {
    if (event?.type !== 'turn/end') return;
    // The tool body only accepts an origin while this turn remains open.
    // The entry is overwritten by every subsequent claimed input.
    const agent = activeBySession.get(session.id);
    if (agent && origins.get(agent)?.turn === event.data?.turn) {
      origins.delete(agent);
      activeBySession.delete(session.id);
    }
  }

  function routeValues(route) {
    if (!route || typeof route !== 'object') return [];
    return Object.values(route).flatMap((value) => typeof value === 'string' ? [value] : []);
  }
  function matchesDescription(target, described) {
    const wanted = [described?.chatId, described?.senderId].filter((value) => typeof value === 'string' && value);
    const values = routeValues(target.route);
    return wanted.length > 0 && values.some((value) => wanted.includes(value));
  }
  async function genericOrigin(agent, origin) {
    const described = conversations.describeConversationSync?.(agent.session.id);
    if (!described || described.channel !== origin.channel || !described.botId) throw new Error('无法确认本轮平台和机器人来源，不能预约');
    const chatType = String(described.chatType ?? '').toLowerCase();
    if (chatType && !['direct', 'private', 'user', 'c2c', 'p2p'].some((part) => chatType.includes(part))) {
      throw new Error('仅允许私聊预约，群聊、频道和话题不可预约');
    }
    const bot = (await conversations.bots()).find((item) => item.channel === origin.channel && item.botId === described.botId);
    const targets = bot ? await conversations.targetsFor(bot) : [];
    const matches = targets.filter((target) => target.kind === 'user' && matchesDescription(target, described));
    if (matches.length !== 1) throw new Error('本轮私聊投递目标无法唯一确认，已拒绝预约');
    const target = matches[0];
    if (!settings().allowedBots.some((entry) => entry.channel === origin.channel && entry.botId === described.botId)) {
      throw new Error('当前机器人尚未获得主动发送权限');
    }
    return { channel: origin.channel, botId: described.botId, conversationKey: described.conversationKey ?? '',
      targetId: target.targetId, sessionId: agent.session.id, kind: 'user', route: target.route,
      chatLabel: target.name ?? `${origin.channel} · 私聊` };
  }
  async function uniqueOrigin(agent) {
    const origin = agent && origins.get(agent);
    if (!origin?.channel || !agent?.session?.id || UNSUPPORTED.has(origin.channel)) throw new Error('当前轮不是已识别的支持平台私聊消息，不能预约');
    if (!['qq', 'weixin'].includes(origin.channel)) return genericOrigin(agent, origin);
    const candidates = [];
    for (const bot of await conversations.bots()) {
      if (bot.channel !== origin.channel) continue;
      for (const item of conversations.conversationsFor(bot, { force: true })) {
        if (item.sessionId === agent.session.id) candidates.push({
          channel: bot.channel, botId: bot.botId, conversationKey: item.key,
          sessionId: agent.session.id, kind: item.kind, route: item.route,
          chatLabel: item.label,
        });
      }
    }
    if (candidates.length !== 1) throw new Error('本轮平台在该会话绑定了多个聊天或没有绑定，无法确认私聊来源');
    const target = candidates[0];
    if (target.kind !== 'user' || !target.conversationKey.startsWith(PRIVATE_KEY[target.channel])) throw new Error('仅允许私聊预约，群聊不可预约');
    if (!settings().enabled || !(settings().allowedBots.some((entry) => entry.channel === target.channel && entry.botId === target.botId)
      || settings().allowedPrivateChats.some((entry) => entry.channel === target.channel && entry.botId === target.botId
      && entry.conversationKey === target.conversationKey && entry.sessionId === target.sessionId))) throw new Error('当前机器人尚未获得主动发送权限');
    return target;
  }

  async function execute(args, exec) {
    const action = args.action;
    const target = await uniqueOrigin(exec?.agent);
    const own = (job) => job && job.channel === target.channel && job.botId === target.botId
      && job.sessionId === target.sessionId && (target.targetId ? job.targetId === target.targetId : job.conversationKey === target.conversationKey);
    if (action === 'list') return { ok: true, message: '当前私聊预约', jobs: settings().jobs.filter(own).slice(-30).map(publicJob) };
    if (action === 'create') {
      const scheduledAt = parseTime(args.at);
      const prompt = String(args.prompt ?? '').trim();
      if (!Number.isFinite(scheduledAt) || scheduledAt < Date.now() + MIN_DELAY_MS
        || scheduledAt > Date.now() + MAX_DELAY_MS) throw new Error('发送时间须为带时区 ISO 时间，至少 15 秒后、最多一年内');
      if (!prompt || prompt.length > 2000) throw new Error('提醒提示词须为 1–2000 字');
      if (settings().jobs.filter((job) => job.status === 'queued').length >= MAX_PENDING) throw new Error('待发送队列已满');
      const job = { id: `sm_${randomUUID()}`, channel: target.channel, botId: target.botId,
        conversationKey: target.conversationKey, targetId: target.targetId ?? '', route: target.route ?? null,
        sessionId: target.sessionId, chatLabel: target.chatLabel, scheduledAt, prompt, createdAt: Date.now(),
        status: 'queued', error: '', sentAt: null };
      settings().jobs.push(job);
      persistNow();
      return { ok: true, message: '预约成功', jobs: [publicJob(job)] };
    }
    const job = settings().jobs.find((entry) => entry.id === args.id && own(entry));
    if (!job) throw new Error('当前私聊找不到该预约');
    if (action === 'cancel') {
      if (job.status !== 'queued') throw new Error('只能取消尚未开始发送的预约');
      job.status = 'cancelled';
    } else if (action === 'update') {
      if (job.status !== 'queued') throw new Error('只能修改尚未开始发送的预约');
      if (args.at !== undefined) {
        const at = parseTime(args.at);
        if (!Number.isFinite(at) || at < Date.now() + MIN_DELAY_MS || at > Date.now() + MAX_DELAY_MS) throw new Error('发送时间无效');
        job.scheduledAt = at;
      }
      if (args.prompt !== undefined) {
        const prompt = String(args.prompt).trim();
        if (!prompt || prompt.length > 2000) throw new Error('提醒提示词须为 1–2000 字');
        job.prompt = prompt;
      }
      if (args.at === undefined && args.prompt === undefined) throw new Error('请提供新时间或提示词');
    } else throw new Error('未知操作');
    persistNow();
    return { ok: true, message: action === 'cancel' ? '已取消' : '已修改', jobs: [publicJob(job)] };
  }

  function toolDefinition() {
    return {
      name: 'scheduled_private_message',
      description: '在当前 IM 私聊预约一条主动消息（到点由你按提示词生成并发出）。只有已授权、且本轮来源能唯一确定的私聊可操作；收件人由本轮来源锁定，不接受目标参数。',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['create', 'list', 'update', 'cancel'] },
        id: { type: 'string', description: '修改或取消的预约 ID' },
        at: { type: 'string', description: '发送时间，带时区 ISO 8601，如 2026-12-09T18:30:00+08:00' },
        prompt: { type: 'string', description: '到点时给模型的提醒提示词，模型会在原会话生成消息' },
      }, required: ['action'], additionalProperties: false },
      output: { schema: { type: 'object', properties: {
        ok: { type: 'boolean' }, message: { type: 'string' },
        jobs: { type: 'array', items: { type: 'object', additionalProperties: true } },
      }, required: ['ok', 'message'], additionalProperties: false },
      render(_args, value) { return [{ type: 'text', text: `${value.message}${value.jobs?.length ? `：${value.jobs.map((j) => `${j.id} ${j.status} ${new Date(j.scheduledAt).toISOString()}`).join('；')}` : ''}` }]; } },
      execute,
    };
  }
  function syncTool() {
    if (settings().enabled && toolsRef && !toolDisposer) toolDisposer = toolsRef.register(toolDefinition());
    else if ((!settings().enabled || !toolsRef) && toolDisposer) { toolDisposer(); toolDisposer = null; }
  }
  function setTools(tools) { if (toolDisposer) { toolDisposer(); toolDisposer = null; } toolsRef = tools; syncTool(); }

  async function verifyTarget(job) {
    const bots = await conversations.bots();
    const bot = bots.find((item) => item.botId === job.botId && item.channel === job.channel);
    if (!bot) throw new Error('机器人已下线，已停止投递');
    if (!['qq', 'weixin'].includes(job.channel)) {
      const targets = await conversations.targetsFor(bot);
      const target = targets.find((item) => item.targetId === job.targetId && item.kind === 'user');
      if (!target || JSON.stringify(target.route) !== JSON.stringify(job.route)) throw new Error('原私聊投递目标已变更，已停止投递');
      if (!settings().enabled || !settings().allowedBots.some((item) => item.channel === job.channel && item.botId === job.botId)) throw new Error('机器人主动发送权限已撤销');
      return target;
    }
    const bound = conversations.conversationsFor(bot, { force: true }).find((item) => item.key === job.conversationKey);
    if (!bound || bound.sessionId !== job.sessionId || bound.kind !== 'user'
      || !bound.key.startsWith(PRIVATE_KEY[job.channel])) throw new Error('原私聊绑定已变更，已停止投递');
    if (!settings().enabled || !(settings().allowedBots.some((item) => item.channel === job.channel && item.botId === job.botId)
      || settings().allowedPrivateChats.some((item) => item.channel === job.channel
      && item.botId === job.botId && item.conversationKey === job.conversationKey && item.sessionId === job.sessionId))) throw new Error('私聊主动发送权限已撤销');
    return bound;
  }
  async function deliver(job) {
    const bound = await verifyTarget(job);
    const requestId = `${job.channel}-proactive-${randomUUID()}`;
    await context.promptSession(job.sessionId, requestId,
      `（预约主动消息）当前时间 ${new Date().toISOString()}。${job.prompt}\n请根据这段会话及你的角色自然地发给用户，不要照抄这条提示。`);
    const text = await context.waitForTurn(job.sessionId, requestId);
    const pieces = splitParagraphs(text, { maxBubbles: MAX_BUBBLES });
    if (!pieces.length) throw new Error('模型没有生成可发送的消息');
    let sentPieces = 0;
    try {
      await deliverDshImPieces({ botId: job.botId, channel: job.channel,
        conversation: bound, pieces, ensureTarget, sendText, segment: store.data.segment,
        beforeSend: async () => { await verifyTarget(job); }, afterSend: () => { sentPieces += 1; }, });
    } catch (error) {
      if (sentPieces) throw new Error(`已有 ${sentPieces} 段送出，结果可能部分完成；请核对聊天记录：${error?.message ?? error}`);
      throw error;
    }
  }
  async function tick() {
    if (running || stopped || !settings().enabled) return;
    running = true;
    try {
      for (const job of settings().jobs.filter((j) => j.status === 'queued' && j.scheduledAt <= Date.now())) {
        job.status = 'sending';
        persistNow(); // A restart must not repeat a possibly delivered message.
        try { await deliver(job); job.status = 'sent'; job.sentAt = Date.now(); job.error = ''; }
        catch (error) { job.status = 'failed'; job.error = String(error?.message ?? error).slice(0, 500); log('warn', `预约 ${job.id} 发送失败：${job.error}`); }
        const history = settings().jobs.filter((entry) => !['queued', 'sending'].includes(entry.status));
        if (history.length > 400) {
          const stale = new Set(history.slice(0, history.length - 400).map((entry) => entry.id));
          settings().jobs = settings().jobs.filter((entry) => !stale.has(entry.id));
        }
        persistNow();
      }
    } finally { running = false; }
  }
  async function setAuthorization(input) {
    const normalized = normalizeScheduled({ enabled: input?.enabled, allowedBots: input?.allowedBots, allowedPrivateChats: input?.allowedPrivateChats });
    if (!Array.isArray(input?.allowedBots) && !Array.isArray(input?.allowedPrivateChats)) throw new Error('授权数据不完整');
    const requestedBots = normalized.allowedBots;
    const bots = await conversations.bots();
    for (const entry of requestedBots) {
      const bot = bots.find((item) => item.channel === entry.channel && item.botId === entry.botId);
      if (!bot || UNSUPPORTED.has(entry.channel)) throw new Error('授权列表中有不支持的平台');
      if (!['qq', 'weixin'].includes(entry.channel)) {
        const targets = await conversations.targetsFor(bot);
        if (!targets.some((target) => target.kind === 'user')) throw new Error('该机器人没有可用的私聊投递目标');
      } else if (!normalized.allowedPrivateChats.some((item) => item.channel === entry.channel && item.botId === entry.botId)) {
        throw new Error('QQ/微信授权需要至少一个已绑定私聊');
      }
    }
    settings().enabled = input.enabled;
    settings().allowedBots = requestedBots;
    settings().allowedPrivateChats = normalized.allowedPrivateChats;
    persistNow();
    syncTool();
    return snapshot();
  }
  function cancelFromPanel(id) {
    const job = settings().jobs.find((item) => item.id === id);
    if (!job || job.status !== 'queued') throw new Error('预约不存在或已开始发送');
    job.status = 'cancelled';
    persistNow();
    return publicJob(job);
  }
  function start() {
    stopped = false;
    for (const job of settings().jobs) {
      if (job.status === 'sending') {
        job.status = 'failed';
        job.error = '上次发送中断，结果未知，请核对聊天记录';
        persistNow();
      }
    }
    if (!timer) { timer = setInterval(() => { void tick(); }, TICK_MS); timer.unref?.(); void tick(); }
  }
  function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; setTools(null); }
  return { claim, end, start, stop, setTools, syncTool, snapshot, setAuthorization, cancelFromPanel,
    _execute: execute, _tick: tick };
}
