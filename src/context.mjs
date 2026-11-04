const MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);
import { optionalService } from './util.mjs';
const MAX_MESSAGE_CHARS = 600;
const MAX_TOTAL_CHARS = 4000;
const PROMPT_TIMEOUT_MS = 180_000;
const PROMPT_POLL_MS = 350;

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function messageText(event) {
  const data = event?.data;
  if (event?.type === 'user/message') return textOfContent(data?.content);
  if (event?.type === 'assistant/message') return textOfContent(data?.message?.content);
  return '';
}

/**
 * Read a Session's recent dialogue through the in-process gateway without
 * activating an Agent. Used to keep proactive messages in the same context as
 * the conversation they are sent to.
 */
export function createContextReader({ ctx, log }) {
  let peer = null;
  const controller = optionalService(ctx, 'sessionController');
  const hasCommandLayer = typeof controller?.commands?.prompt === 'function';
  log('info', hasCommandLayer
    ? '主动消息将通过会话命令层发起（不会触发会话同步回显）'
    : '主动消息每次发送时会自动解析会话命令层，缺失则退回 RPC');

  function getPeer() {
    if (peer) return peer;
    const connection = optionalService(ctx, 'connection');
    if (!connection?.createPeer) return null;
    try {
      peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
    } catch (error) {
      log('warn', `创建会话读取 peer 失败：${error?.message ?? error}`);
      peer = null;
    }
    return peer;
  }

  /**
   * Open the controller's `session.follow` stream and return its opening
   * snapshot. `session.page` needs a concrete `throughSeq`; the snapshot is the
   * only cheap way to learn the current cursor without replaying the log.
   */
  async function snapshotEvents(sessionId, maxMessages = 120) {
    if (typeof sessionId !== 'string' || !sessionId) return [];
    const gateway = optionalService(ctx, 'typertGateway');
    if (!gateway?.stream) return [];
    const caller = getPeer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const stream = await gateway.stream({
      namespace: 'session',
      method: 'follow',
      args: {
        request: {
          address: { kind: 'session', sessionId },
          maxMessages: Math.max(10, Math.min(200, maxMessages)),
        },
      },
      peer: caller ?? undefined,
      signal: controller.signal,
    });
    try {
      const first = await stream.next();
      if (first?.done || first?.value?.type !== 'snapshot') return [];
      const records = Array.isArray(first.value.records) ? first.value.records : [];
      return records
        .filter((record) => record?.type === 'event' && record.event && typeof record.event === 'object')
        .map((record) => record.event);
    } catch (error) {
      log('warn', `读取会话快照失败（${sessionId}）：${error?.message ?? error}`);
      return [];
    } finally {
      controller.abort();
      clearTimeout(timer);
      try { await stream.return?.(); } catch { /* closed while aborting */ }
    }
  }

  async function recentMessages(sessionId, { limit = 10, maxMessages = 60 } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return [];
    try {
      const events = await snapshotEvents(sessionId, maxMessages);
      const messages = [];
      let total = 0;
      for (let index = events.length - 1; index >= 0 && messages.length < limit; index -= 1) {
        const event = events[index];
        if (!MESSAGE_TYPES.has(event.type)) continue;
        let text = messageText(event).trim();
        if (!text) continue;
        if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS)}…`;
        if (total + text.length > MAX_TOTAL_CHARS) break;
        total += text.length;
        messages.push({ role: event.type === 'user/message' ? 'user' : 'assistant', text });
      }
      return messages.reverse();
    } catch (error) {
      log('warn', `读取会话上下文失败（${sessionId}）：${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * Run a real agent turn inside the target Session. The Agent sees the same
   * system prompt, plugin context injections, memory, and history as a normal
   * conversation turn in that Session, so this appends rather than replaces
   * context.
   *
   * The prompt is submitted through the session controller's command layer with
   * a non-`user` source kind. dsh-im's Session-sync only mirrors `user`-kind
   * input, so the trigger text is neither echoed into the chat nor followed by a
   * duplicate of the reply; the companion plugin delivers the reply itself.
   */
  async function promptSession(sessionId, requestId, text) {
    const request = {
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    };
    const controller = optionalService(ctx, 'sessionController');
    const commands = controller?.commands;
    if (commands && typeof commands.prompt === 'function') {
      try {
        await commands.prompt(request, { kind: 'im-proactive', rpcId: requestId });
        return;
      } catch (error) {
        // Same requestId: the RPC path deduplicates, so a partial command-layer
        // attempt cannot open a second turn.
        log('warn', `命令层发起主动消息失败，退回 RPC：${error?.message ?? error}`);
      }
    }
    const gateway = optionalService(ctx, 'typertGateway');
    if (!gateway?.invoke) throw new Error('会话服务不可用，无法发起主动消息');
    const caller = getPeer();
    await gateway.invoke({
      namespace: 'session',
      method: 'prompt',
      args: { request },
      peer: caller ?? undefined,
      signal: AbortSignal.timeout(30_000),
    });
    log('warn', '会话命令层不可用，已退回 RPC 发起主动消息（可能被 dsh-im 同步回显）');
  }

  function turnKey(turn) {
    return Number.isSafeInteger(turn) ? turn : null;
  }

  /**
   * Follow a Session page window until the turn opened by `requestId` ends and
   * return its final assistant text. The page window always reads the newest
   * events, which is enough for a turn we just opened; earlier events of this
   * turn are re-read on every poll.
   */
  async function waitForTurn(sessionId, requestId, { timeoutMs = PROMPT_TIMEOUT_MS } = {}) {
    const deadline = Date.now() + Math.max(10_000, timeoutMs);
    const steps = new Map();
    let turn = null;
    let ended = false;
    let endReason = null;
    let lastStart = null;
    let transportError = null;

    const gateway = optionalService(ctx, 'typertGateway');
    if (!gateway?.stream) throw new Error('会话服务不可用，无法读取回复');
    const caller = getPeer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(10_000, timeoutMs));
    const stream = await gateway.stream({
      namespace: 'session',
      method: 'follow',
      args: {
        request: {
          address: { kind: 'session', sessionId },
          maxMessages: 160,
        },
      },
      peer: caller ?? undefined,
      signal: controller.signal,
    });

    const scan = (event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
        lastStart = { seq: event.seq, turn: event.data.turn };
      }
      if (turn === null && event.type === 'user/message'
        && event.data?.source?.rpcId === requestId
        && lastStart && (event.seq === undefined || lastStart.seq < event.seq)) {
        turn = lastStart.turn;
      }
      if (turn === null) return;
      if (event.type === 'assistant/message' && event.data?.turn === turn) {
        const text = messageText(event).trim();
        if (text) {
          const step = Number.isSafeInteger(event.data?.step) ? event.data.step : steps.size;
          steps.set(step, text);
        }
      }
      if (event.type === 'turn/end' && event.data?.turn === turn) {
        ended = true;
        endReason = event.data?.reason ?? null;
      }
    };

    try {
      for await (const frame of stream) {
        if (!frame) continue;
        if (frame.type === 'snapshot') {
          for (const record of Array.isArray(frame.records) ? frame.records : []) {
            if (record?.type === 'event') scan(record.event);
          }
        } else if (frame.type === 'event') {
          scan(frame.event);
        } else if (frame.type === 'chunks' && frame.event) {
          // packed streaming chunks are not canonical text; ignore.
        }
        if (ended) break;
        if (Date.now() > deadline) break;
      }
    } catch (error) {
      if (!controller.signal.aborted) transportError = error;
    } finally {
      controller.abort();
      clearTimeout(timer);
      try { await stream.return?.(); } catch { /* closed while aborting */ }
    }

    if (turn === null) throw transportError ?? new Error('会话没有接受这条主动消息');
    if (endReason?.kind === 'error') {
      const detail = endReason.error?.message ?? endReason.error?.code ?? '未知错误';
      throw new Error(`模型调用失败：${detail}`);
    }
    if (endReason?.kind === 'aborted') throw new Error('模型调用被中止');
    if (!steps.size) throw new Error('模型没有产生可发送的内容');
    const ordered = [...steps.entries()].sort((left, right) => left[0] - right[0]);
    const finalText = ordered[ordered.length - 1][1].trim();
    if (!finalText) throw new Error('模型没有产生可发送的内容');
    return finalText;
  }

  function dispose() {
    try {
      peer?.dispose?.();
    } catch {
      // ignore
    }
    peer = null;
  }

  return { recentMessages, promptSession, waitForTurn, dispose };
}