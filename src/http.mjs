import { formatTime } from './util.mjs';
import { normalizeBotConfig } from './settings.mjs';

const STATE_ROUTE = '/api/dsh-im-companion/state';
const SAVE_ROUTE = '/api/dsh-im-companion/save';
const TEST_ROUTE = '/api/dsh-im-companion/test';
const AUTH_ROUTE = '/api/dsh-im-companion/scheduled/authorization';
const CANCEL_ROUTE = '/api/dsh-im-companion/scheduled/cancel';

const CHANNEL_LABEL = {
  weixin: '微信',
  qq: 'QQ',
  feishu: '飞书',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  dingtalk: '钉钉',
  wecom: '企业微信',
  wecomapp: '企业微信应用',
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return null;
  }
}

export function createLogBuffer(limit = 80) {
  const entries = [];
  function push(level, message) {
    const entry = {
      at: Date.now(),
      time: formatTime(Date.now()),
      level,
      message: String(message ?? ''),
    };
    entries.unshift(entry);
    while (entries.length > limit) entries.pop();
    const prefix = '[dsh-im-companion]';
    if (level === 'warn') console.warn(prefix, entry.message);
    else console.log(prefix, entry.message);
  }
  const log = (level, message) => push(level === 'warn' ? 'warn' : 'info', message);
  log.info = (message) => push('info', message);
  log.warn = (message) => push('warn', message);
  log.list = () => entries.slice();
  return log;
}

function botLabel(bot) {
  const channel = CHANNEL_LABEL[bot.channel] ?? bot.channel;
  return `${channel} · ${bot.botId}`;
}

async function buildState(deps) {
  const { store, conversations, auto, topics, stats } = deps;
  const settings = store.data;
  const units = await conversations.entities();
  const runtime = auto.snapshot();
  const items = units.map((entity) => ({
    botId: entity.entityId,
    entityId: entity.entityId,
    chatId: entity.chatId ?? '',
    channel: entity.channel,
    label: entity.label ?? entity.botId,
    botLabel: entity.botLabel ?? null,
    conversations: entity.conversations ?? [],
    sessions: entity.sessions ?? [],
    targets: entity.targets ?? [],
    config: settings.auto.bots[entity.entityId] ?? null,
    runtime: runtime[entity.entityId] ?? null,
  }));
  return {
    state: {
      settingsFile: store.path,
      segment: settings.segment,
      autoEnabled: settings.auto.enabled,
      prompt: settings.auto.prompt,
      bots: items,
      topics: {
        sensitivity: settings.topics.sensitivity,
        forgetDays: settings.topics.forgetDays,
        items: topics.list(),
      },
      scheduled: deps.scheduled.snapshot(),
      logs: deps.log.list(),
      stats: stats?.() ?? null,
    },
  };
}

/**
 * Bind the panel's HTTP endpoints on the Connection fetch surface (same-origin,
 * owner-only). Routed requests inherit the Harness Host/Origin fence.
 */
export function bindRoutes(connection, deps) {
  const { store, conversations, auto, topics, scheduled, log } = deps;
  const registered = [];

  registered.push(connection.fetch.register({
    path: STATE_ROUTE,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async () => {
      try {
        return jsonResponse(200, await buildState(deps));
      } catch (error) {
        log.warn(`读取状态失败：${error?.message ?? error}`);
        return jsonResponse(500, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }));

  registered.push(connection.fetch.register({
    path: SAVE_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readJsonBody(request);
      if (!body) return jsonResponse(400, { ok: false, error: '请求体不是合法 JSON' });
      try {
        const current = store.data;
        const segment = body.segment && typeof body.segment === 'object' ? body.segment : current.segment;
        const autoBody = body.auto && typeof body.auto === 'object' ? body.auto : {};
        const bots = autoBody.bots && typeof autoBody.bots === 'object' ? autoBody.bots : current.auto.bots;
        const enabled = typeof autoBody.enabled === 'boolean' ? autoBody.enabled : current.auto.enabled;
        const prompt = typeof autoBody.prompt === 'string' ? autoBody.prompt : current.auto.prompt;
        const topicsBody = body.topics && typeof body.topics === 'object' ? body.topics : current.topics;
        store.replace({
          segment,
          auto: { enabled, prompt, bots },
          state: current.state,
          topics: topicsBody,
          scheduled: current.scheduled,
        });
        topics.syncTool();
        topics.prune();
        conversations.invalidate();
        log.info('设置已保存');
        return jsonResponse(200, await buildState(deps));
      } catch (error) {
        log.warn(`保存设置失败：${error?.message ?? error}`);
        return jsonResponse(500, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }));

  registered.push(connection.fetch.register({
    path: TEST_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readJsonBody(request);
      if (!body || typeof body.botId !== 'string' || !body.botId) {
        return jsonResponse(400, { ok: false, error: '缺少 botId' });
      }
      try {
        const override = body.config && typeof body.config === 'object'
          ? normalizeBotConfig(body.config)
          : null;
        const result = await auto.sendNow(body.botId, override);
        return jsonResponse(200, { ok: true, ...result });
      } catch (error) {
        log.warn(`测试发送失败：${error?.message ?? error}`);
        return jsonResponse(502, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }));

  registered.push(connection.fetch.register({
    path: AUTH_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readJsonBody(request);
      if (!body) return jsonResponse(400, { ok: false, error: '请求体不是合法 JSON' });
      try {
        return jsonResponse(200, { ok: true, authorization: await scheduled.setAuthorization(body) });
      } catch (error) {
        return jsonResponse(400, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }));
  registered.push(connection.fetch.register({
    path: CANCEL_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readJsonBody(request);
      if (!body || typeof body.id !== 'string') return jsonResponse(400, { ok: false, error: '缺少预约 ID' });
      try {
        return jsonResponse(200, { ok: true, job: scheduled.cancelFromPanel(body.id) });
      } catch (error) {
        return jsonResponse(400, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }));

  return () => {
    for (const off of registered) {
      try {
        if (typeof off === 'function') off();
        else off?.off?.();
      } catch {
        // ignore cleanup failure
      }
    }
  };
}