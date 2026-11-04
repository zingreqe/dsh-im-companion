/**
 * dsh-onebot-qq bridge.
 *
 * That plugin keeps its bridge, chats and outbound pipeline to itself: no Host
 * service, no HTTP route, no send RPC. Two seams are still available:
 *
 *  - its outbound pipeline module is importable, so wrapping
 *    `OutboundPipeline.prototype.sendToChat` makes every final reply split at
 *    the model's own paragraph boundaries (the same rule used for dsh-im);
 *  - every QQ chat's Session is named `onebot-<kind>-<target>`, so proactive
 *    turns can run through the ordinary session command layer. For a live chat
 *    the bridge itself delivers the turn's final text, so we only step in with
 *    the `qq_send_segments` tool when the bridge stayed silent.
 *
 * Everything here is best-effort and reversible; a missing onebot package just
 * leaves the QQ integration off.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshHome, sleep } from './util.mjs';
import { pacingDelayMs, splitParagraphs, splitReply } from './splitter.mjs';

const SESSION_RE = /^onebot-(private|group)-(.+)$/;
const QQ_TARGET_RE = /^(\d+)(?:-[A-Za-z0-9]+)?$/;
const MAX_RECENT = 60;

/**
 * `onebot-group-123` -> `group:123`. A chat may own several Sessions: DSH
 * names a fresh Session for the same chat with a random suffix
 * (`onebot-private-123-mw0l4rfk`), so the numeric QQ target is the chat key and
 * the suffix is dropped — otherwise the bridge rejects `private:123-mw0l4rfk`
 * as an invalid target.
 */
export function chatIdFromSessionId(sessionId) {
  const match = SESSION_RE.exec(String(sessionId ?? ''));
  if (!match) return null;
  const kind = match[1];
  const remainder = match[2];
  const numeric = QQ_TARGET_RE.exec(remainder);
  return `${kind}:${numeric ? numeric[1] : remainder}`;
}

/** `group:123` -> `onebot-group-123`. */
export function sessionIdFromChatId(chatId) {
  const text = String(chatId ?? '');
  const index = text.indexOf(':');
  if (index <= 0) return `onebot-private-${text}`;
  return `onebot-${text.slice(0, index)}-${text.slice(index + 1)}`;
}

function chatLabel(kind, target) {
  return kind === 'group' ? `QQ 群 ${target}` : `QQ 私聊 ${target}`;
}

export function createOnebotService({ ctx, log, getSettings }) {
  let patched = null;
  let pipeline = null;
  let loading = null;
  let installTried = false;
  let coldCache = [];
  let refreshTimer = null;
  let bridge = null;
  let bridgePatch = null;
  const recent = [];
  const rejections = new Map();

  function optional(name) {
    try {
      return ctx?.get?.(name);
    } catch {
      return undefined;
    }
  }

  function describe(sessionId, chatId, updatedAt) {
    const index = chatId.indexOf(':');
    const kind = index > 0 ? chatId.slice(0, index) : 'private';
    const target = index > 0 ? chatId.slice(index + 1) : chatId;
    return {
      sessionId,
      chatId,
      kind,
      label: chatLabel(kind, target),
      archived: false,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    };
  }

  /** Onebot chat Sessions: live ones plus a cached view of cold ones. */
  function sessions() {
    const archived = new Set(optional('workspaceRegistry')?.archivedSessionIds ?? []);
    const byChat = new Map();
    const offer = (item) => {
      const current = byChat.get(item.chatId);
      if (!current || item.updatedAt > current.updatedAt) byChat.set(item.chatId, item);
    };
    try {
      for (const session of optional('sessions')?.list?.() ?? []) {
        const id = typeof session?.id === 'string' ? session.id : '';
        if (archived.has(id)) continue;
        const chatId = chatIdFromSessionId(id);
        if (!chatId) continue;
        offer(describe(id, chatId, session.header?.updatedAt));
      }
    } catch {
      // live store is optional
    }
    for (const item of coldCache) {
      if (archived.has(item.sessionId)) continue;
      offer(item);
    }
    const out = [...byChat.values()];
    out.sort((left, right) => right.updatedAt - left.updatedAt);
    return out;
  }

  /** Cold Sessions are not in the live store; refresh their index periodically. */
  async function refreshCold() {
    try {
      const controller = optional('sessionController');
      let summaries = null;
      if (controller?.list) summaries = await controller.list();
      if (!summaries) {
        summaries = (optional('sessions')?.list?.() ?? []).map((session) => ({
          sessionId: session.id,
          updatedAt: session.header?.updatedAt,
        }));
      }
      const archived = new Set(optional('workspaceRegistry')?.archivedSessionIds ?? []);
      const byChat = new Map();
      for (const summary of Array.isArray(summaries) ? summaries : []) {
        const id = typeof summary?.sessionId === 'string' ? summary.sessionId : '';
        if (archived.has(id) || summary?.origin === 'subagent') continue;
        const chatId = chatIdFromSessionId(id);
        if (!chatId) continue;
        const item = describe(id, chatId, summary.updatedAt);
        const current = byChat.get(chatId);
        if (!current || item.updatedAt > current.updatedAt) byChat.set(chatId, item);
      }
      const out = [...byChat.values()];
      out.sort((left, right) => right.updatedAt - left.updatedAt);
      coldCache = out;
    } catch (error) {
      log('warn', `读取 QQ 会话列表失败：${error?.message ?? error}`);
    }
  }

  function start() {
    if (refreshTimer) return;
    void refreshCold();
    refreshTimer = setInterval(() => { void refreshCold(); }, 30_000);
    refreshTimer.unref?.();
  }

  function stop() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    coldCache = [];
  }

  function available() {
    return sessions().length > 0;
  }

  function profileModule(relative) {
    return join(dshHome(), 'profiles', process.env.DSH_PROFILE || 'web', 'node_modules', 'dsh-onebot-qq', relative);
  }

  async function importModule(relative) {
    const candidates = [profileModule(relative), `dsh-onebot-qq/${relative.replace(/^lib\//, 'lib/')}`];
    for (const candidate of candidates) {
      try {
        const specifier = candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate;
        return await import(specifier);
      } catch {
        // Try the next resolution route.
      }
    }
    return null;
  }

  async function loadPipeline() {
    if (pipeline) return pipeline;
    if (loading) return loading;
    loading = (async () => {
      const mod = await importModule('lib/outbound.js');
      if (mod && typeof mod?.OutboundPipeline?.prototype?.sendToChat === 'function') return mod;
      return null;
    })();
    try {
      pipeline = await loading;
    } finally {
      loading = null;
    }
    return pipeline;
  }

  /**
   * The bridge instance is private to dsh-onebot-qq, but its session-event
   * listener runs for every host session event, so wrapping that prototype
   * method both proves the bridge exists and captures it. With the instance in
   * hand we can deliver through its own outbound gate even for a chat that has
   * no inbound mapping yet (the cold-chat case).
   */
  async function captureBridge() {
    if (bridge) return true;
    const mod = await importModule('lib/bridge.js');
    const prototype = mod?.ChatBridge?.prototype;
    if (!prototype || typeof prototype.onSessionEvent !== 'function') return false;
    if (!bridgePatch || bridgePatch.prototype !== prototype) {
      const original = prototype.onSessionEvent;
      const wrapped = function onSessionEvent(...args) {
        bridge = this;
        return original.apply(this, args);
      };
      Object.defineProperty(wrapped, '__dshImCompanionOnebotBridge', { value: true });
      prototype.onSessionEvent = wrapped;
      bridgePatch = { prototype, original, wrapped };
    }
    return true;
  }

  function diag(message) {
    try {
      appendFileSync(join(dshHome(), 'dsh-im-companion-diag.log'), `${new Date().toISOString()} ${message}\n`);
    } catch {
      // diagnostics are best-effort
    }
  }

  /** Record a text only after the bridge really produced message ids. */
  function rememberSent(chatId, text, ids) {
    if (Array.isArray(ids) && ids.length > 0) remember(chatId, text);
    else diag(`sendToChat returned no message ids chat=${chatId}`);
  }

  function noteRejection(chatId, error) {
    rejections.set(chatId, { at: Date.now(), error });
    diag(`send rejected chat=${chatId}: ${error?.message ?? error}`);
  }

  /** The latest send rejection for a chat, if it is still recent. */
  function lastRejection(chatId, withinMs = 20_000) {
    const hit = rejections.get(chatId);
    if (!hit) return null;
    if (Date.now() - hit.at > withinMs) return null;
    return hit.error;
  }

  function remember(chatId, text) {
    if (typeof text !== 'string' || !text) return;
    recent.push({ chatId, text, at: Date.now() });
    if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
  }

  /** Whether the bridge has already pushed this text out for that chat. */
  function deliveredRecently(chatId, text, withinMs = 20_000) {
    if (typeof text !== 'string' || !text) return false;
    const now = Date.now();
    return recent.some((entry) => entry.chatId === chatId
      && now - entry.at <= withinMs
      && (entry.text === text || entry.text.includes(text) || text.includes(entry.text)));
  }

  /**
   * Take over the first paragraph of every outbound text: the bridge still owns
   * transport, quoting, t2i and queueing, we only decide how many bubbles a
   * final reply becomes.
   */
  async function install() {
    if (patched) return true;
    if (installTried && !pipeline) return false;
    installTried = true;
    const mod = await loadPipeline();
    if (!mod) {
      log('info', '未找到 dsh-onebot-qq 出站模块，QQ 分段保持原样（自动发送仍可用）');
      return false;
    }
    if (patched) return true;
    const prototype = mod.OutboundPipeline.prototype;
    const original = prototype.sendToChat;
    const wrapped = function sendToChat(chatId, text, options = {}) {
      let connected = 'n/a';
      try {
        connected = String(this?.ctx?.connected?.());
      } catch {
        connected = 'err';
      }
      diag(`sendToChat chat=${chatId} connected=${connected} chars=${typeof text === 'string' ? text.length : -1}`);
      let pieces = null;
      const segment = getSettings?.()?.segment;
      if (segment?.enabled && typeof text === 'string' && !text.includes('[[qq_forward]]')) {
        try {
          pieces = splitParagraphs(text, { maxBubbles: 8 });
        } catch {
          pieces = null;
        }
      }
      if (!pieces || pieces.length < 2) {
        return Promise.resolve(original.call(this, chatId, text, options)).then(
          (ids) => {
            rememberSent(chatId, text, ids);
            return ids;
          },
          (error) => {
            noteRejection(chatId, error);
            throw error;
          },
        );
      }
      const first = options;
      const rest = options?.replyTo ? { ...options, replyTo: undefined } : options;
      return (async () => {
        const ids = [];
        for (let index = 0; index < pieces.length; index += 1) {
          const got = await original.call(this, chatId, pieces[index], index === 0 ? first : rest);
          if (Array.isArray(got)) ids.push(...got);
          else if (got !== undefined) ids.push(got);
          if (index < pieces.length - 1) {
            const delay = Math.min(1500, pacingDelayMs(pieces[index], segment));
            if (delay > 0) await sleep(delay);
          }
        }
        rememberSent(chatId, text, ids);
        return ids;
      })();
    };
    Object.defineProperty(wrapped, '__dshImCompanionOnebot', { value: true });
    prototype.sendToChat = wrapped;
    patched = { prototype, original, wrapped };
    await captureBridge();
    log('info', '已接管 dsh-onebot-qq 出站分段：按空行拆成多条气泡');
    return true;
  }

  /**
   * Fallback delivery through onebot's own qq_send_segments tool. The tool
   * refuses pieces over 500 chars and more than 9 at a time, so split further
   * and send in batches; a rejected tool call surfaces its own Chinese reason.
   */
  async function sendSegments(chatId, pieces) {
    const chunks = [];
    for (const piece of Array.isArray(pieces) ? pieces : []) {
      for (const part of splitReply(String(piece ?? ''), 500)) {
        const text = part.trim();
        if (text) chunks.push(text);
      }
    }
    if (!chunks.length) throw new Error('QQ 消息为空');
    if (!bridge) {
      try {
        await captureBridge();
      } catch {
        // keep the tool fallback below
      }
    }
    if (bridge?.sendSegments) {
      diag(`fallback bridge.sendSegments chat=${chatId} chunks=${chunks.length}`);
      for (let index = 0; index < chunks.length; index += 9) {
        const batch = chunks.slice(index, index + 9).map((text) => ({ type: 'text', data: { text } }));
        try {
          await bridge.sendSegments(chatId, batch);
        } catch (error) {
          noteRejection(chatId, error);
          throw error;
        }
        if (index + 9 < chunks.length) await sleep(600);
      }
      return true;
    }
    const tools = optional('tools');
    const definition = tools?.get?.('qq_send_segments');
    if (!definition?.execute) {
      throw new Error('dsh-onebot-qq 的发送通道不可用（bridge 未捕获，qq_send_segments 工具也不可见）');
    }
    for (let index = 0; index < chunks.length; index += 9) {
      const batch = chunks.slice(index, index + 9);
      await definition.execute(
        { segments: batch, chat_id: chatId, intervalMs: 0 },
        { signal: AbortSignal.timeout(30_000) },
      );
      if (index + 9 < chunks.length) await sleep(600);
    }
    return true;
  }

  function dispose() {
    if (patched && patched.prototype.sendToChat === patched.wrapped) {
      patched.prototype.sendToChat = patched.original;
    }
    if (bridgePatch && bridgePatch.prototype.onSessionEvent === bridgePatch.wrapped) {
      bridgePatch.prototype.onSessionEvent = bridgePatch.original;
    }
    patched = null;
    bridgePatch = null;
    bridge = null;
    recent.length = 0;
  }

  return {
    sessions,
    available,
    start,
    stop,
    install,
    sendSegments,
    deliveredRecently,
    lastRejection,
    dispose,
  };
}
