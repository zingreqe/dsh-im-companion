import { createHash } from 'node:crypto';

function stable(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const ordered = {};
  for (const key of Object.keys(value).sort()) ordered[key] = value[key];
  return JSON.stringify(ordered);
}

/**
 * Resolve the dsh-im delivery target for one conversation, creating the
 * (deterministic) target row the first time. dsh-im requires a saved target
 * before `send` accepts a bot/target pair.
 */
export function createTargetService({ dshIm, log }) {
  const cache = new Map();
  const api = () => {
    const resolved = typeof dshIm === 'function' ? dshIm() : dshIm;
    if (!resolved) throw new Error('dsh-im 服务暂时不可用');
    return resolved;
  };

  async function ensureTarget(botId, channel, kind, route) {
    if (typeof botId !== 'string' || !botId) throw new Error('缺少 botId');
    const fingerprint = `${botId}|${channel}|${kind}|${stable(route)}`;
    const cached = cache.get(fingerprint);
    if (cached) return cached;

    const targetId = `tgt_comp_${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`;
    let existing = [];
    try {
      const listed = await api().listTargets(botId);
      // dsh-im returns `{ botId, channel, targets }`; tolerate a bare array too.
      existing = Array.isArray(listed) ? listed : Array.isArray(listed?.targets) ? listed.targets : [];
    } catch (error) {
      log('warn', `读取投递目标失败：${error?.message ?? error}`);
    }
    const match = (Array.isArray(existing) ? existing : []).find((target) => (
      target && (target.targetId === targetId
        || (target.kind === kind && stable(target.route) === stable(route)))
    ));
    if (match?.targetId) {
      cache.set(fingerprint, match.targetId);
      return match.targetId;
    }

    const name = `${kind === 'group' ? '群聊' : '私聊'} · 主动消息`.slice(0, 80);
    await api().createTarget(botId, { targetId, kind, route, name });
    cache.set(fingerprint, targetId);
    log('info', `已创建投递目标 ${targetId}（${channel}/${botId}）`);
    return targetId;
  }

  async function sendText(botId, targetId, text, format = 'markdown') {
    if (typeof text !== 'string' || !text.trim()) throw new Error('消息为空');
    const wanted = format === 'plain' ? 'plain' : 'markdown';
    if (wanted === 'plain') {
      await api().send(botId, targetId, text, { format: 'plain' });
      return;
    }
    try {
      await api().send(botId, targetId, text, { format: 'markdown' });
    } catch (error) {
      // 渠道不支持 markdown（例如机器人没有对应权限）时退回纯文本，不静默丢消息。
      log('warn', `markdown 发送失败，退回纯文本：${error?.message ?? error}`);
      await api().send(botId, targetId, text, { format: 'plain' });
    }
  }

  return { ensureTarget, sendText, clear: () => cache.clear() };
}