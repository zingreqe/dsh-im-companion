import { join } from 'node:path';
import { dshHome, optionalService } from './src/util.mjs';
import { SettingsStore } from './src/settings.mjs';
import { createConversationService } from './src/conversations.mjs';
import { createTargetService } from './src/targets.mjs';
import { createSegmenter } from './src/segmenter.mjs';
import { createAutoMessenger } from './src/auto.mjs';
import { createTopicService } from './src/topics.mjs';
import { createScheduledService } from './src/scheduled.mjs';
import { createContextReader } from './src/context.mjs';
import { createOnebotService } from './src/onebot.mjs';
import { bindRoutes, createLogBuffer } from './src/http.mjs';

export const inject = ['dshIm'];

const GATEWAY_FLAG = '__dshImCompanionHooked';

function isImPageRequest(request) {
  if (!request || request.namespace !== 'session' || request.method !== 'page') return false;
  if (request.peer?.interactions !== 'none') return false;
  const address = request.args?.request?.address;
  return address?.kind === 'session' && typeof address.sessionId === 'string';
}

/**
 * Wrap the in-process typert gateway so dsh-im's history polling can be
 * rewritten. Only `session.page` calls made by dsh-im's owner peer (which uses
 * `interactions: 'none'`) are touched; the Web UI transport is untouched.
 */
function installGatewayHook(gateway, handler, log) {
  if (!gateway || typeof gateway.invoke !== 'function') {
    log.warn('typertGateway 不可用，分段发送未启用');
    return () => {};
  }
  const original = gateway.invoke;
  if (original[GATEWAY_FLAG]) return () => {};

  const wrapped = async function invoke(request) {
    const result = await original.call(this, request);
    if (!isImPageRequest(request)) return result;
    try {
      return await handler(request, result);
    } catch (error) {
      log.warn(`分段拦截失败，本轮原样发送：${error?.message ?? error}`);
      return result;
    }
  };
  Object.defineProperty(wrapped, GATEWAY_FLAG, { value: true });

  try {
    Object.defineProperty(gateway, 'invoke', {
      configurable: true,
      writable: true,
      value: wrapped,
    });
  } catch (error) {
    log.warn(`无法包装 typertGateway.invoke：${error?.message ?? error}`);
    return () => {};
  }

  log.info('分段发送已接入 dsh-im 历史读取链路');
  return () => {
    try {
      if (gateway.invoke === wrapped) delete gateway.invoke;
    } catch {
      // ignore restore failure
    }
  };
}

export function apply(ctx) {
  const log = createLogBuffer();
  const store = new SettingsStore(join(dshHome(), 'dsh-im-companion.json'));
  const onebot = createOnebotService({
    ctx,
    log: (level, message) => log[level === 'warn' ? 'warn' : 'info'](message),
    getSettings: () => store.data,
  });
  const conversations = createConversationService({
    listBots: () => {
      const dshIm = optionalService(ctx, 'dshIm');
      if (!dshIm) throw new Error('dsh-im 服务暂时不可用');
      return dshIm.listBots();
    },
    listTargets: (botId) => {
      const dshIm = optionalService(ctx, 'dshIm');
      if (!dshIm?.listTargets) throw new Error('dsh-im 投递目标接口不可用');
      return dshIm.listTargets(botId);
    },
    describeConversationSync: (sessionId) => optionalService(ctx, 'dshIm')?.describeConversationSync?.(sessionId) ?? null,
    log: (level, message) => log[level === 'warn' ? 'warn' : 'info'](message),
    ctx,
    onebot,
  });
  const targets = createTargetService({ dshIm: () => optionalService(ctx, 'dshIm'), log });
  const topics = createTopicService({ ctx, store, log });
  const contextReader = createContextReader({ ctx, log });

  const segmenter = createSegmenter({
    getSettings: () => store.data,
    log: (level, message) => log[level === 'warn' ? 'warn' : 'info'](message),
    resolveConversation: (channel, sessionId) => conversations.resolveBySession(channel, sessionId),
    ensureTarget: targets.ensureTarget,
    sendText: targets.sendText,
    onReplyFinalized: (info) => auto.noteReply(info),
  });

  const auto = createAutoMessenger({
    ctx,
    store,
    log,
    ensureTarget: targets.ensureTarget,
    sendText: targets.sendText,
    conversations,
    context: contextReader,
    topics,
    onebot,
  });
  const scheduled = createScheduledService({
    ctx, store, conversations, context: contextReader,
    ensureTarget: targets.ensureTarget, sendText: targets.sendText, log,
  });
  ctx.on('agent/inbox/claimed', (payload) => scheduled.claim(payload), { global: true });
  ctx.on('session/event', (session, event) => scheduled.end(session, event), { global: true });

  ctx.inject(['typertGateway'], (scope) => {
    scope.effect(
      () => installGatewayHook(scope.typertGateway, segmenter.handlePage, log),
      'dsh-im-companion: gateway hook',
    );
  });

  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () => bindRoutes(scope.connection, {
        store,
        conversations,
        auto,
        topics,
        scheduled,
        log,
        stats: segmenter.stats,
      }),
      'dsh-im-companion: routes',
    );
  });

  ctx.inject(['tools'], (scope) => {
    scope.effect(() => {
      topics.setTools(scope.tools);
      scheduled.setTools(scope.tools);
      return () => { topics.setTools(null); scheduled.setTools(null); };
    }, 'dsh-im-companion: topics tool');
  });

  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => {
      topics.installPromptSection();
      return () => {};
    }, 'dsh-im-companion: topics prompt');
  });

  auto.start();
  scheduled.start();
  topics.start();
  onebot.start();
  onebot.install().catch((error) => log.warn(`QQ 分段接管失败：${error?.message ?? error}`));
  ctx.effect(() => () => {
    auto.stop();
    scheduled.stop();
    onebot.stop();
    onebot.dispose();
    topics.dispose();
    contextReader.dispose();
    store.dispose();
  }, 'dsh-im-companion: lifecycle');

  log.info(`已启动（设置文件：${store.path}）`);
}