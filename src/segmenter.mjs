import { sleep } from './util.mjs';
import { pacingDelayMs, splitParagraphs } from './splitter.mjs';

const ZWSP = '\u200B';
const MAX_FINALIZED = 512;
const PACING_BUDGET_MS = 5_500;

/** Prefixes used by dsh-im channel harness clients in `source.rpcId`. */
const IM_PREFIXES = new Set([
  'weixin', 'qq', 'feishu', 'telegram', 'discord', 'slack',
  'dingtalk', 'wecom', 'wecomapp', 'matrix', 'imessage', 'email',
]);

export function imPrefixOfRpcId(rpcId) {
  if (typeof rpcId !== 'string' || !rpcId) return null;
  const dash = rpcId.indexOf('-');
  if (dash <= 0) return null;
  const prefix = rpcId.slice(0, dash);
  return IM_PREFIXES.has(prefix) ? prefix : null;
}

export function textOfContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function eventOfRecord(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.type === 'event' && record.event && typeof record.event === 'object') return record.event;
  return null;
}

function emptyTurn(turn, prefix) {
  return {
    turn,
    prefix,
    steps: new Map(),
    deltas: new Map(),
    legacy: '',
  };
}

function orderedTextSteps(turnState) {
  const numbers = new Set([...turnState.steps.keys(), ...turnState.deltas.keys()]);
  const out = [];
  for (const step of [...numbers].sort((left, right) => left - right)) {
    if (turnState.steps.has(step)) {
      const text = turnState.steps.get(step);
      if (typeof text === 'string' && text.trim()) out.push(step);
      continue;
    }
    const parts = turnState.deltas.get(step);
    if (!parts) continue;
    const text = [...parts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value)
      .join('')
      .trim();
    if (text) out.push(step);
  }
  return out;
}

function fullTextOf(turnState) {
  if (turnState.legacy) return turnState.legacy;
  const parts = [];
  for (const [step, text] of [...turnState.steps.entries()].sort(([left], [right]) => left - right)) {
    if (typeof text === 'string' && text.trim()) parts.push(text.trim());
  }
  if (!parts.length) {
    for (const step of orderedTextSteps(turnState)) {
      if (turnState.steps.has(step)) continue;
      const delta = turnState.deltas.get(step);
      const text = [...delta.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, value]) => value)
        .join('')
        .trim();
      if (text) parts.push(text);
    }
  }
  return parts.join('\n\n').trim();
}

export function createSegmenter({
  getSettings,
  log,
  resolveConversation,
  ensureTarget,
  sendText,
  onReplyFinalized,
}) {
  const sessions = new Map();
  const finalized = new Map();
  const running = new Set();

  function sessionState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { turn: null, turns: new Map(), runningTurns: new Map(), lastSeq: -1 };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function rememberFinalized(key) {
    finalized.set(key, Date.now());
    while (finalized.size > MAX_FINALIZED) {
      const oldest = finalized.keys().next().value;
      finalized.delete(oldest);
    }
  }

  function recordEvent(sessionId, event) {
    const data = event.data;
    const state = sessionState(sessionId);

    if (event.type === 'turn/start') {
      if (Number.isSafeInteger(data?.turn)) state.turn = data.turn;
      return null;
    }

    if (event.type === 'user/message') {
      const turn = Number.isSafeInteger(data?.turn) ? data.turn : state.turn;
      if (!Number.isSafeInteger(turn)) return null;
      const rpcId = data?.source?.rpcId;
      // Companion-originated proactive turns are delivered by the plugin itself,
      // never by dsh-im: skip them so a concurrent IM poll cannot send again.
      if (typeof rpcId === 'string' && rpcId.includes('-proactive-')) return null;
      const prefix = imPrefixOfRpcId(rpcId);
      if (!prefix) return null;
      state.turn = turn;
      state.turns.set(turn, emptyTurn(turn, prefix));
      if (state.turns.size > 12) {
        for (const key of state.turns.keys()) {
          if (key !== turn) {
            state.turns.delete(key);
            break;
          }
        }
      }
      return null;
    }

    if (event.type === 'assistant/chunk') {
      const turn = Number.isSafeInteger(data?.turn) ? data.turn : state.turn;
      const turnState = state.turns.get(turn);
      if (!turnState || data?.chunk?.type !== 'text-delta') return null;
      const step = Number.isSafeInteger(data.step) ? data.step : 0;
      const index = Number.isSafeInteger(data.chunk.index) ? data.chunk.index : 0;
      const parts = turnState.deltas.get(step) ?? new Map();
      parts.set(index, (parts.get(index) ?? '') + (typeof data.chunk.text === 'string' ? data.chunk.text : ''));
      turnState.deltas.set(step, parts);
      return null;
    }

    if (event.type === 'assistant/message') {
      const turn = Number.isSafeInteger(data?.turn) ? data.turn : state.turn;
      const turnState = state.turns.get(turn);
      if (!turnState) return null;
      const text = textOfContent(data?.message?.content);
      if (!text) return null;
      const step = Number.isSafeInteger(data?.step) ? data.step : null;
      if (step === null) {
        turnState.steps.clear();
        turnState.deltas.clear();
        turnState.legacy = text;
      } else {
        turnState.legacy = '';
        turnState.steps.set(step, text);
        turnState.deltas.delete(step);
      }
      return null;
    }

    if (event.type === 'turn/end') {
      const turn = Number.isSafeInteger(data?.turn) ? data.turn : state.turn;
      const turnState = state.turns.get(turn);
      if (!turnState) return null;
      return { turnState, turnEndSeq: Number.isFinite(event.seq) ? event.seq : null };
    }

    return null;
  }

  async function finalizeTurn(sessionId, turnState, turnEndSeq) {
    const settings = getSettings();
    if (!settings.segment.enabled) return null;
    const full = fullTextOf(turnState);
    if (!full) return null;
    const segments = splitParagraphs(full);
    if (segments.length < 2) return null;
    const turnEnd = Number.isSafeInteger(turnEndSeq) ? turnEndSeq : null;
    if (turnEnd === null) return null;

    let conversation;
    try {
      conversation = await resolveConversation(turnState.prefix, sessionId);
    } catch (error) {
      conversation = null;
      log('warn', `解析会话失败：${error?.message ?? error}`);
    }
    if (!conversation) {
      log('warn', `找不到 ${turnState.prefix} 会话 ${sessionId} 对应的投递目标，本轮原样发送`);
      return null;
    }

    let targetId;
    try {
      targetId = await ensureTarget(
        conversation.botId,
        conversation.channel,
        conversation.kind,
        conversation.route,
      );
    } catch (error) {
      log('warn', `创建投递目标失败：${error?.message ?? error}`);
      return null;
    }

    const delays = [];
    for (let index = 0; index < segments.length - 2; index += 1) {
      delays.push(pacingDelayMs(segments[index], settings.segment));
    }
    const totalDelay = delays.reduce((sum, value) => sum + value, 0);
    const scale = totalDelay > PACING_BUDGET_MS ? PACING_BUDGET_MS / totalDelay : 1;

    let sent = 0;
    for (let index = 0; index < segments.length - 1; index += 1) {
      try {
        await sendText(conversation.botId, targetId, segments[index]);
      } catch (error) {
        log('warn', `分段 ${index + 1}/${segments.length} 发送失败：${error?.message ?? error}`);
        break;
      }
      sent += 1;
      if (index < segments.length - 2) {
        const delay = Math.round(delays[index] * scale);
        if (delay > 0) await sleep(delay);
      }
    }

    if (sent === 0) {
      log('warn', '首段发送失败，本轮改为整段发送');
      return null;
    }

    // Let the last bubble land before dsh-im sends the tail.
    await sleep(Math.min(900, Math.max(220, Math.round(settings.segment.minDelayMs * 0.6))));

    const remaining = segments.slice(sent).join('\n\n');
    if (!remaining) return null;

    const steps = orderedTextSteps(turnState);
    const carrySteps = steps.length ? steps : [0];
    const count = carrySteps.length;
    const events = carrySteps.map((step, index) => ({
      type: 'assistant/message',
      seq: turnEnd - 1 + (index + 1) / (count + 1),
      time: Date.now(),
      data: {
        turn: turnState.turn,
        step,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: index === 0 ? remaining : ZWSP }],
        },
      },
    }));

    log('info', `已分段发送 ${sent}/${segments.length} 段，末段交给 dsh-im（${sessionId.slice(0, 12)}…）`);
    return events;
  }

  async function handlePage(request, result) {
    if (!result || !Array.isArray(result.records)) return result;
    const sessionId = request?.args?.request?.address?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return result;

    const records = result.records;
    const injections = [];
    const state = sessionState(sessionId);

    for (let index = 0; index < records.length; index += 1) {
      const event = eventOfRecord(records[index]);
      if (!event) continue;
      // dsh-im re-reads an overlapping window every 300ms; skip events we have
      // already folded in and ignore the fractional transient chunk seqs.
      if (!Number.isSafeInteger(event.seq) || event.seq <= state.lastSeq) continue;
      state.lastSeq = event.seq;
      let outcome;
      try {
        outcome = recordEvent(sessionId, event);
      } catch {
        continue;
      }
      if (!outcome) continue;

      const { turnState, turnEndSeq } = outcome;
      const key = `${sessionId}:${turnState.turn}`;
      if (finalized.has(key) || running.has(key)) continue;
      running.add(key);
      state.runningTurns.set(turnState.turn, key);
      try {
        try {
          const notified = onReplyFinalized?.({ channel: turnState.prefix, sessionId });
          if (notified && typeof notified.catch === 'function') notified.catch(() => {});
        } catch {
          // bookkeeping only
        }
        const events = await finalizeTurn(sessionId, turnState, turnEndSeq);
        if (events && events.length) injections.push({ index, events });
      } finally {
        running.delete(key);
        state.runningTurns.delete(turnState.turn);
        rememberFinalized(key);
        sessionState(sessionId).turns.delete(turnState.turn);
      }
    }

    const byIndex = new Map(injections.map((item) => [item.index, item.events]));
    if (!injections.length && state.runningTurns.size === 0) return result;

    const rewritten = [];
    records.forEach((record, index) => {
      const event = eventOfRecord(record);
      const turn = Number.isSafeInteger(event?.data?.turn) ? event.data.turn : null;
      // Another overlapping poll is still sending this turn's leading segments.
      // Hide the turn's records here, or that poll would hand dsh-im the whole
      // original answer and let it re-send everything as duplicates.
      if (!byIndex.has(index) && turn !== null && state.runningTurns.has(turn)) return;
      const extra = byIndex.get(index);
      if (extra) {
        for (const event of extra) rewritten.push({ type: 'event', event });
      }
      rewritten.push(record);
    });
    return { ...result, records: rewritten };
  }

  return {
    handlePage,
    stats: () => ({
      sessions: sessions.size,
      finalized: finalized.size,
      running: running.size,
    }),
  };
}