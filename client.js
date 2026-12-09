window.__ModuleLoader__.load({
  id: '@jiang_li/dsh-im-companion',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PANEL_ID = 'dsh-im-companion';
    const API = '/api/dsh-im-companion';

    const C = {
      text: 'var(--dsw-alias-label-primary, #e8eaed)',
      muted: 'var(--dsw-alias-label-secondary, #a8adb8)',
      faint: 'var(--dsw-alias-label-tertiary, #7c828e)',
      border: 'var(--dsw-alias-border-l2, rgba(255,255,255,.12))',
      input: 'var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.06))',
      accent: 'var(--dsw-alias-state-business-primary, #4c8dff)',
      danger: 'var(--dsw-alias-state-error-primary, #ff6b6b)',
      ok: 'var(--dsw-alias-state-success-primary, #43c59e)',
      radius: 'var(--dsw-radius-lg, 12px)',
    };

    const DEFAULT_SEGMENT = {
      enabled: true,
      maxChars: 480,
      minDelayMs: 500,
      maxDelayMs: 2600,
      charsPerSecond: 12,
    };

    const DEFAULT_BOT = {
      enabled: false,
      conversation: null,
      sessionId: '',
      windows: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '22:00' }],
      intervalMinutes: 90,
      randomness: 5,
      dailyLimit: 6,
      quietAfterReplyMinutes: 15,
      topic: '',
      timezone: '',
    };

    const DEFAULT_TOPICS = {
      sensitivity: 4,
      forgetDays: 30,
      items: [],
    };

    const DEFAULT_PROMPT = [
      '（主动消息）现在是 {{time}}（{{weekday}}）。用户这段时间没有主动说话，请你结合你们之前的聊天，主动发一条消息给他。',
      '{{topic}}',
      '{{topics}}',
      '{{topicHints}}',
      '{{lastTexts}}',
      '用你平时说话的语气，自然、简短；如果你想分成几条发，就写成几个自然段（用空行隔开），每个自然段会单独作为一条消息发出去。不要提到这条提示。',
    ].join('\n');

    const PROMPT_TOKENS = [
      ['{{time}}', '时间'],
      ['{{weekday}}', '星期'],
      ['{{date}}', '日期'],
      ['{{topic}}', '话题提示'],
      ['{{topics}}', '话题库摘要'],
      ['{{topicHints}}', '最近关注'],
      ['{{lastTexts}}', '上次自动消息'],
    ];

    function PanelIcon({ size = 18, active }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.82 },
      },
        h('path', { d: 'M4 6.5h10a2.5 2.5 0 0 1 2.5 2.5v4a2.5 2.5 0 0 1-2.5 2.5H8.6L5 18v-3.2A2.5 2.5 0 0 1 3.5 12.4V9A2.5 2.5 0 0 1 4 6.5Z' }),
        h('path', { d: 'M13 12.5h6.5A2.5 2.5 0 0 0 22 10V7.5A2.5 2.5 0 0 0 19.5 5H13' }),
        h('circle', { cx: 7, cy: 11.5, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 10.5, cy: 11.5, r: 0.9, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 14, cy: 11.5, r: 0.9, fill: 'currentColor', stroke: 'none' }),
      );
    }

    function Toggle({ checked, onChange, label, hint }) {
      return h('div', {
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        onClick: () => onChange(!checked),
        style: { display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', userSelect: 'none' },
      },
        h('span', {
          style: {
            width: 40,
            height: 22,
            borderRadius: 999,
            background: checked ? C.accent : 'var(--dsw-alias-border-l2, rgba(255,255,255,.18))',
            position: 'relative',
            transition: 'background .16s ease',
            flex: 'none',
          },
        }, h('span', {
          style: {
            position: 'absolute',
            top: 3,
            left: checked ? 21 : 3,
            width: 16,
            height: 16,
            borderRadius: '50%',
            background: '#fff',
            transition: 'left .16s ease',
            boxShadow: '0 1px 2px rgba(0,0,0,.35)',
          },
        })),
        h('span', { style: { fontSize: 14, color: C.text } }, label),
        hint ? h('span', { style: { fontSize: 12, color: C.faint } }, hint) : null,
      );
    }

    function NumberField({ value, onChange, min = 0, max = 9999, step = 1, suffix, width = 76 }) {
      const [text, setText] = useState(String(value ?? ''));
      useEffect(() => { setText(String(value ?? '')); }, [value]);
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h('input', {
          type: 'text',
          inputMode: 'numeric',
          value: text,
          onChange: (event) => {
            const raw = event.target.value;
            setText(raw);
            const parsed = Number(raw);
            if (raw.trim() !== '' && Number.isFinite(parsed)) {
              onChange(Math.min(max, Math.max(min, step === 1 ? Math.round(parsed) : parsed)));
            }
          },
          onBlur: () => setText(String(value ?? '')),
          style: inputStyle(width),
        }),
        suffix ? h('span', { style: { fontSize: 12, color: C.faint } }, suffix) : null,
      );
    }

    function inputStyle(width) {
      return {
        width,
        boxSizing: 'border-box',
        background: C.input,
        color: C.text,
        border: `1px solid ${C.border}`,
        borderRadius: 8,
        padding: '7px 9px',
        fontSize: 13,
        outline: 'none',
        fontFamily: 'inherit',
      };
    }

    function Slider({ value, onChange }) {
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 220 } },
        h('span', { style: { fontSize: 12, color: C.faint, width: 64 } }, '完全随机'),
        h('input', {
          type: 'range',
          min: 0,
          max: 10,
          step: 1,
          value,
          onChange: (event) => onChange(Number(event.target.value)),
          style: { flex: 1, accentColor: C.accent, cursor: 'pointer' },
        }),
        h('span', { style: { fontSize: 12, color: C.faint, width: 52, textAlign: 'right' } }, '固定间隔'),
      );
    }

    function Section({ title, subtitle, right, children, style }) {
      return h('section', {
        style: {
          border: `1px solid ${C.border}`,
          borderRadius: C.radius,
          background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.02))',
          padding: '16px 18px',
          marginTop: 16,
          ...(style ?? {}),
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 } },
          h('div', {},
            h('div', { style: { fontSize: 14, fontWeight: 600, color: C.text } }, title),
            subtitle ? h('div', { style: { fontSize: 12, color: C.faint, marginTop: 3 } }, subtitle) : null,
          ),
          right ?? null,
        ),
        children,
      );
    }

    function Field({ label, children, hint }) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('span', { style: { fontSize: 12, color: C.muted } }, label),
        children,
        hint ? h('span', { style: { fontSize: 11, color: C.faint } }, hint) : null,
      );
    }

    function buttonStyle(kind) {
      const primary = kind === 'primary';
      return {
        border: `1px solid ${primary ? 'transparent' : C.border}`,
        background: primary ? C.accent : 'transparent',
        color: primary ? '#fff' : C.text,
        borderRadius: 8,
        padding: '7px 14px',
        fontSize: 13,
        cursor: 'pointer',
        fontFamily: 'inherit',
        opacity: 1,
      };
    }

    function formatTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '—';
      try {
        return new Date(ms).toLocaleString('zh-CN', { hour12: false });
      } catch {
        return new Date(ms).toISOString();
      }
    }

    function randomLabel(value) {
      if (value === 0) return '完全随机';
      if (value <= 3) return '很随机';
      if (value <= 6) return '适中';
      if (value <= 9) return '偏规律';
      return '固定间隔';
    }

    function draftFromState(state) {
      const bots = {};
      for (const bot of state.bots ?? []) {
        const config = bot.config ?? {};
        bots[bot.botId] = {
          ...DEFAULT_BOT,
          ...config,
          conversation: config.conversation ?? null,
          windows: Array.isArray(config.windows)
            ? config.windows.map((window) => ({ start: window.start, end: window.end }))
            : DEFAULT_BOT.windows.map((window) => ({ ...window })),
        };
      }
      return {
        segment: { ...DEFAULT_SEGMENT, ...(state.segment ?? {}) },
        autoEnabled: state.autoEnabled === true,
        prompt: typeof state.prompt === 'string' && state.prompt ? state.prompt : DEFAULT_PROMPT,
        bots,
        topics: {
          ...DEFAULT_TOPICS,
          ...(state.topics ?? {}),
          items: Array.isArray(state.topics?.items)
            ? state.topics.items.map((item) => ({ ...item }))
            : [],
        },
      };
    }

    function updateBot(draft, botId, patch) {
      return {
        ...draft,
        bots: {
          ...draft.bots,
          [botId]: { ...(draft.bots[botId] ?? DEFAULT_BOT), ...patch },
        },
      };
    }

    function BotCard({ bot, config, runtime, globalEnabled, onChange, onTest, testing }) {
      const sessions = Array.isArray(bot.sessions) ? bot.sessions : [];
      const selectedSession = config.sessionId ?? '';
      const canSend = Boolean(selectedSession || config.conversation?.route || sessions.length);

      const set = (patch) => onChange(patch);
      const setWindow = (index, patch) => {
        const windows = config.windows.map((window, i) => (i === index ? { ...window, ...patch } : window));
        set({ windows });
      };
      const addWindow = () => set({
        windows: [...config.windows, { start: '09:00', end: '12:00' }].slice(0, 8),
      });
      const removeWindow = (index) => set({ windows: config.windows.filter((_, i) => i !== index) });

      return h('div', {
        style: {
          border: `1px solid ${C.border}`,
          borderRadius: 10,
          padding: '14px 16px',
          background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.02))',
          marginTop: 0,
          boxSizing: 'border-box',
          height: '100%',
          opacity: globalEnabled ? 1 : 0.7,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
          h('div', {},
            h('div', { style: { fontSize: 14, color: C.text, fontWeight: 600 } }, bot.label ?? bot.botId),
            h('div', { style: { fontSize: 11, color: C.faint, marginTop: 2 } }, bot.chatId || bot.botId),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
            runtime?.lastError ? h('span', { style: { fontSize: 11, color: C.danger, maxWidth: 260 } }, runtime.lastError) : null,
            h(Toggle, {
              checked: config.enabled === true,
              onChange: (checked) => set({ enabled: checked }),
              label: config.enabled ? '自动发送已开' : '自动发送关闭',
            }),
            h('button', {
              type: 'button',
              onClick: onTest,
              disabled: testing || !canSend,
              style: { ...buttonStyle('ghost'), opacity: testing || !canSend ? 0.5 : 1 },
            }, testing ? '发送中…' : '立即发一条'),
          ),
        ),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginTop: 14 } },
          h(Field, { label: '发送会话' },
            h('select', {
              value: selectedSession,
              onChange: (event) => set({ sessionId: event.target.value }),
              style: { ...inputStyle('100%'), padding: '7px 9px' },
            },
              h('option', { value: '' }, sessions.length ? '自动：最新未归档会话' : '还没有绑定会话'),
              sessions.map((item) => h('option', { key: item.sessionId, value: item.sessionId },
                `${item.label ?? item.key}${item.archived ? '（已归档）' : ''}`)),
            ),
            h('span', { style: { fontSize: 11, color: C.faint } },
              sessions.length === 0
                ? '先在 dsh-im 里和机器人聊一句，会话才会出现。'
                : '留空时每次发送前自动选最新未归档会话；主动消息会在这个对话里生成，聊天记录和其他插件的上下文注入都会生效。'),
          ),
          h(Field, { label: '发送间隔' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h(NumberField, {
                value: config.intervalMinutes,
                min: 5,
                max: 1440,
                onChange: (value) => set({ intervalMinutes: value }),
                suffix: '分钟',
              }),
            ),
            h('span', { style: { fontSize: 11, color: C.faint } }, '随机性会在这个间隔上下浮动'),
          ),
          h(Field, { label: '每日上限' },
            h(NumberField, {
              value: config.dailyLimit,
              min: 0,
              max: 100,
              onChange: (value) => set({ dailyLimit: value }),
              suffix: '条（0 为不限）',
            }),
          ),
          h(Field, { label: '回复后静默' },
            h(NumberField, {
              value: config.quietAfterReplyMinutes,
              min: 0,
              max: 720,
              onChange: (value) => set({ quietAfterReplyMinutes: value }),
              suffix: '分钟',
            }),
          ),
          h(Field, { label: '时区' },
            h('input', {
              type: 'text',
              value: config.timezone ?? '',
              placeholder: '默认跟随系统，如 Asia/Shanghai',
              onChange: (event) => set({ timezone: event.target.value }),
              style: { ...inputStyle('100%') },
            }),
          ),
          h(Field, { label: '话题提示' },
            h('textarea', {
              value: config.topic ?? '',
              placeholder: '可选：让主动消息围绕某件事，比如「问问今天的工作」「提醒喝水」',
              rows: 2,
              onChange: (event) => set({ topic: event.target.value.slice(0, 500) }),
              style: { ...inputStyle('100%'), resize: 'vertical', minHeight: 40 },
            }),
          ),
        ),

        h('div', { style: { marginTop: 14 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('span', { style: { fontSize: 12, color: C.muted } }, '随机性'),
            h('span', { style: { fontSize: 11, color: C.faint } }, `${config.randomness} · ${randomLabel(config.randomness)}`),
          ),
          h(Slider, { value: config.randomness, onChange: (value) => set({ randomness: value }) }),
          h('div', { style: { fontSize: 11, color: C.faint, marginTop: 2 } }, '0 = 完全随机，10 = 固定间隔'),
        ),

        h('div', { style: { marginTop: 14 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 } },
            h('span', { style: { fontSize: 12, color: C.muted } }, '发送时间段（支持跨夜，如 22:00 → 02:00）'),
            h('button', { type: 'button', onClick: addWindow, style: buttonStyle('ghost') }, '加一段'),
          ),
          config.windows.length === 0
            ? h('div', { style: { fontSize: 12, color: C.faint } }, '没有时间段时不会发送。')
            : config.windows.map((window, index) => h('div', {
              key: `${index}-${window.start}-${window.end}`,
              style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' },
            },
              h('input', {
                type: 'time',
                value: window.start,
                onChange: (event) => setWindow(index, { start: event.target.value }),
                style: inputStyle(104),
              }),
              h('span', { style: { fontSize: 12, color: C.faint } }, '→'),
              h('input', {
                type: 'time',
                value: window.end,
                onChange: (event) => setWindow(index, { end: event.target.value }),
                style: inputStyle(104),
              }),
              h('button', {
                type: 'button',
                onClick: () => removeWindow(index),
                style: { ...buttonStyle('ghost'), padding: '5px 10px', fontSize: 12 },
              }, '删除'),
            )),
        ),

        runtime
          ? h('div', { style: { marginTop: 12, fontSize: 11, color: C.faint, lineHeight: 1.7 } },
            `今日已发 ${runtime.sentToday ?? 0} 条 · 上次 ${formatTime(runtime.lastSentAt)} · 下次 ${formatTime(runtime.nextDueAt)}`,
            runtime.lastTexts?.length
              ? h('div', { style: { marginTop: 4, color: C.muted } }, `最近：${runtime.lastTexts[0]}`)
              : null,
          )
          : null,
      );
    }

    // These endpoints are intentionally separate from /save: a queued job must never be
    // recreated by a settings save or by opening this Web panel.
    function ScheduledSection({ bots }) {
      const [queue, setQueue] = useState(null);
      const [authorization, setAuthorization] = useState({ enabled: false, allowedPrivateChats: [] });
      const [message, setMessage] = useState('');
      const [working, setWorking] = useState(false);
      const [expanded, setExpanded] = useState(false);
      const [platform, setPlatform] = useState('');

      const platformLabels = { qq: 'QQ', weixin: '微信', feishu: '飞书', telegram: 'Telegram', discord: 'Discord', slack: 'Slack', dingtalk: '钉钉', wecom: '企业微信', wecomapp: '企业微信应用', 'wecom-app': '企业微信应用', matrix: 'Matrix', imessage: 'iMessage', whatsapp: 'WhatsApp' };
      // 平台已经由左栏区分，这里只留机器人自身的名字，避免「微信 · 微信 · id」。
      const nameOf = (bot) => {
        const raw = String(bot.botLabel ?? bot.label ?? bot.botId ?? '').trim();
        const parts = raw.split('·').map((part) => part.trim()).filter(Boolean);
        const trimmed = parts.length > 1 ? parts.slice(1).join(' · ') : raw;
        return trimmed || bot.botId;
      };
      const eligible = useMemo(() => bots.filter((bot) => platformLabels[bot.channel] && bot.channel !== 'onebot' && bot.channel !== 'email')
        .filter((bot) => (bot.channel === 'qq' || bot.channel === 'weixin')
          ? (bot.conversations ?? []).some((chat) => chat.kind === 'user' && (bot.sessions ?? []).some((session) => session.kind === 'user' && session.key === chat.key && session.sessionId && !session.archived))
          : (bot.targets ?? []).some((target) => target.kind === 'user'))
        .map((bot) => ({ channel: bot.channel, botId: bot.botId, label: nameOf(bot) })), [bots]);
      const platforms = [...new Set(eligible.map((item) => item.channel))];
      const selectedPlatform = platforms.includes(platform) ? platform : (platforms[0] ?? '');
      const platformBots = eligible.filter((item) => item.channel === selectedPlatform);
      const keyOf = (item) => `${item.channel}\u0000${item.botId}`;
      const fetchQueue = useCallback(async () => {
        const response = await fetch(`${API}/state`, { credentials: 'same-origin' });
        const payload = await response.json();
        if (!response.ok || !payload?.state?.scheduled) throw new Error(payload?.error ?? `HTTP ${response.status}`);
        setQueue(payload.state.scheduled.jobs ?? []);
        setAuthorization(payload.state.scheduled);
      }, []);
      useEffect(() => {
        let live = true;
        const refresh = () => { void fetchQueue().catch((error) => { if (live) setMessage(`读取预约队列失败：${error.message}`); }); };
        refresh();
        const timer = setInterval(refresh, 15000);
        return () => { live = false; clearInterval(timer); };
      }, [fetchQueue]);
      const request = async (path, body, success) => {
        setWorking(true);
        setMessage('');
        try {
          const response = await fetch(`${API}${path}`, { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          const payload = await response.json();
          if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
          await fetchQueue();
          setMessage(success);
          return true;
        } catch (error) {
          setMessage(`操作失败：${error.message}`);
          return false;
        } finally { setWorking(false); }
      };
      const allowed = authorization.allowedBots ?? [];
      const toggleAuthorization = (item) => {
        const next = allowed.some((entry) => keyOf(entry) === keyOf(item))
          ? allowed.filter((entry) => keyOf(entry) !== keyOf(item))
          : [...allowed, { channel: item.channel, botId: item.botId }];
        void request('/scheduled/authorization', { enabled: authorization.enabled, allowedBots: next }, '私聊授权已更新');
      };
      const statusLabel = { queued: '排队中', sending: '发送中', failed: '失败' };
      const platformName = (channel) => platformLabels[channel] ?? channel ?? '未知平台';
      // 已发送 / 已取消不再展示，避免队列被历史记录撑满。
      const pending = (queue ?? []).filter((job) => job.status === 'queued' || job.status === 'sending' || job.status === 'failed');
      const queueing = (queue ?? []).filter((job) => job.status === 'queued').length;
      const chip = (text, danger) => h('span', {
        style: {
          fontSize: 11, lineHeight: '16px', padding: '1px 7px', borderRadius: 999,
          border: `1px solid ${danger ? C.danger : C.border}`,
          color: danger ? C.danger : C.muted,
          whiteSpace: 'nowrap',
        },
      }, text);

      const platformTab = (channel) => h('button', {
        type: 'button',
        key: channel,
        onClick: () => setPlatform(channel),
        style: {
          border: 'none',
          borderLeft: `2px solid ${channel === selectedPlatform ? C.accent : 'transparent'}`,
          background: channel === selectedPlatform ? C.input : 'transparent',
          color: channel === selectedPlatform ? C.text : C.muted,
          borderRadius: 6,
          padding: '7px 8px',
          fontSize: 13,
          textAlign: 'left',
          cursor: 'pointer',
          fontFamily: 'inherit',
        },
      }, platformLabels[channel]);

      const botRow = (item) => {
        const checked = allowed.some((entry) => keyOf(entry) === keyOf(item));
        return h('label', {
          key: keyOf(item),
          style: {
            display: 'flex', alignItems: 'center', gap: 9,
            padding: '8px 10px', borderRadius: 8,
            border: `1px solid ${checked ? C.accent : C.border}`,
            background: checked ? C.input : 'transparent',
            cursor: working ? 'default' : 'pointer',
            minWidth: 0,
          },
        },
          h('input', {
            type: 'checkbox',
            checked,
            disabled: working,
            onChange: () => toggleAuthorization(item),
            style: { accentColor: C.accent, margin: 0, cursor: 'pointer', flex: 'none' },
          }),
          h('span', {
            style: {
              fontSize: 13, color: C.text, lineHeight: 1.4,
              overflowWrap: 'anywhere', wordBreak: 'break-all', minWidth: 0,
            },
          }, item.label));
      };

      const queueRow = (job) => h('div', {
        key: job.id,
        style: { border: `1px solid ${job.status === 'failed' ? C.danger : C.border}`, borderRadius: 10, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, formatTime(job.scheduledAt)),
          chip(platformName(job.channel)),
          chip((() => {
            const parts = String(job.chatLabel ?? '').split('·').map((part) => part.trim()).filter(Boolean);
            const trimmed = parts.length > 1 ? parts.slice(1).join(' · ') : parts[0];
            return trimmed || job.botId || job.sessionId;
          })()),
          h('span', { style: { flex: 1 } }),
          chip(statusLabel[job.status] ?? job.status, job.status === 'failed')),
        h('div', { style: { fontSize: 12, color: C.muted, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, job.prompt),
        job.error ? h('div', { style: { fontSize: 11, color: C.danger, overflowWrap: 'anywhere' } }, job.error) : null,
        job.status === 'queued' ? h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            disabled: working,
            onClick: () => void request('/scheduled/cancel', { id: job.id }, '已取消预约'),
            style: { ...buttonStyle('ghost'), padding: '4px 12px', fontSize: 12, opacity: working ? 0.5 : 1 },
          }, '取消预约')) : null);

      return h(Section, { title: '主动发送', subtitle: '模型可在已授权的 IM 私聊里预约一条消息，到点回到原会话生成并发出。', style: { marginTop: 0 },
        right: h('button', { type: 'button', onClick: () => void fetchQueue().catch((error) => setMessage(`刷新失败：${error.message}`)), style: buttonStyle('ghost') }, '刷新') },
        h('button', {
          type: 'button',
          onClick: () => setExpanded(!expanded),
          style: {
            width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
            background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 10,
            padding: '10px 12px', color: C.text, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit',
          },
        },
          h('span', { style: { color: C.muted } }, '私聊授权'),
          h('span', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: C.faint } },
            h('span', {}, allowed.length ? `已授权 ${allowed.length} 个机器人` : '未授权任何机器人'),
            h('span', { style: { fontSize: 10 } }, expanded ? '▲' : '▼'))),

        expanded ? h('div', {
          style: { border: `1px solid ${C.border}`, borderRadius: 10, marginTop: 10, overflow: 'hidden' },
        },
          h('div', { style: { padding: '10px 12px', borderBottom: `1px solid ${C.border}`, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h('div', { style: { pointerEvents: working ? 'none' : 'auto', opacity: working ? 0.6 : 1 } },
              h(Toggle, {
                checked: authorization.enabled === true,
                label: authorization.enabled ? '预约已开启' : '预约已关闭',
                onChange: (enabled) => { if (!working) void request('/scheduled/authorization', { enabled, allowedBots: allowed }, '私聊授权已更新'); },
              })),
            h('span', { style: { fontSize: 11, color: C.faint } }, '只授权机器人，群聊永远不可预约')),
          platforms.length ? h('div', { style: { display: 'grid', gridTemplateColumns: '132px 1fr' } },
            h('div', {
              style: { display: 'flex', flexDirection: 'column', gap: 2, padding: 8, borderRight: `1px solid ${C.border}`,
                background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.02))' },
            }, platforms.map(platformTab)),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, padding: 8, maxHeight: 220, overflowY: 'auto' } },
              platformBots.length ? platformBots.map(botRow)
                : h('span', { style: { fontSize: 12, color: C.faint, padding: 4 } }, '这个平台还没有可用的私聊机器人。')))
            : h('div', { style: { fontSize: 12, color: C.faint, padding: 12 } }, '没有检测到支持主动投递的私聊机器人。'))
          : null,

        message ? h('div', {
          role: 'status',
          style: { marginTop: 10, fontSize: 12, color: message.includes('失败') ? C.danger : C.muted },
        }, message) : null,

        h('div', { style: { marginTop: 16, fontSize: 12, color: C.muted } }, queueing ? `排队中 ${queueing} 条` : '当前没有排队的预约'),
        queue === null ? h('div', { style: { fontSize: 12, color: C.faint, marginTop: 8 } }, '加载中…')
          : pending.length === 0 ? h('div', { style: { fontSize: 12, color: C.faint, marginTop: 8 } }, '队列是空的。已发送和已取消的记录不再显示。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8, maxHeight: 320, overflowY: 'auto' } },
            pending.map(queueRow)));
    }

    function TopicsSection({ topics, onChange }) {
      const items = Array.isArray(topics.items) ? topics.items : [];
      const [editing, setEditing] = useState(null);
      const [message, setMessage] = useState('');

      const sensitivity = topics.sensitivity ?? 4;
      const label = sensitivity === 0
        ? '已关闭（工具不会出现在模型上下文里）'
        : sensitivity <= 3 ? '严格：只在话题明确时收录' : sensitivity <= 6 ? '平衡：相关就收录' : '积极：尽量收录';

      const startAdd = () => {
        setMessage('');
        setEditing({ id: '', category: '', subcategory: '', summary: '' });
      };
      const startEdit = (item) => {
        setMessage('');
        setEditing({ id: item.id, category: item.category, subcategory: item.subcategory ?? '', summary: item.summary });
      };
      const commit = () => {
        if (!editing) return;
        const category = editing.category.trim();
        const summary = editing.summary.trim();
        if (!category || !summary) {
          setMessage('一级分类和描述不能为空');
          return;
        }
        const now = Date.now();
        const next = items.slice();
        const index = next.findIndex((item) => item.id === editing.id);
        if (index >= 0) {
          next[index] = {
            ...next[index],
            category,
            subcategory: editing.subcategory.trim(),
            summary,
            updatedAt: now,
          };
        } else {
          next.unshift({
            id: `tp_${Math.random().toString(16).slice(2, 14)}`,
            category,
            subcategory: editing.subcategory.trim(),
            summary,
            pinned: false,
            createdAt: now,
            updatedAt: now,
          });
        }
        onChange({ items: next });
        setEditing(null);
      };
      const remove = (id) => onChange({ items: items.filter((item) => item.id !== id) });
      const togglePin = (item) => onChange({
        items: items.map((entry) => entry.id === item.id ? { ...entry, pinned: !entry.pinned } : entry),
      });

      return h(Section, {
        title: '话题库',
        subtitle: '模型会把聊天里值得记住的话题和偏好收进来；你也可以手动维护。',
        right: h('button', { type: 'button', onClick: startAdd, style: buttonStyle('ghost') }, '添加话题'),
      },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 } },
          h(Field, { label: `入库敏感度 · ${sensitivity}` },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 220 } },
              h('span', { style: { fontSize: 12, color: C.faint, width: 32 } }, '关闭'),
              h('input', {
                type: 'range',
                min: 0,
                max: 10,
                step: 1,
                value: sensitivity,
                onChange: (event) => onChange({ sensitivity: Number(event.target.value) }),
                style: { flex: 1, accentColor: C.accent, cursor: 'pointer' },
              }),
              h('span', { style: { fontSize: 12, color: C.faint, width: 32, textAlign: 'right' } }, '积极'),
            ),
            h('span', { style: { fontSize: 11, color: C.faint } }, label),
          ),
          h(Field, { label: '遗忘时间' },
            h(NumberField, {
              value: topics.forgetDays ?? 30,
              min: 0,
              max: 3650,
              onChange: (value) => onChange({ forgetDays: value }),
              suffix: '天（0 为不自动遗忘）',
            }),
            h('span', { style: { fontSize: 11, color: C.faint } }, '超过这个时间没有更新的未固定话题会被清理'),
          ),
        ),

        editing
          ? h('div', {
            style: { marginTop: 14, border: `1px dashed ${C.border}`, borderRadius: 10, padding: 12 },
          },
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 } },
              h(Field, { label: '一级分类' },
                h('input', {
                  value: editing.category,
                  placeholder: '如 游戏',
                  onChange: (event) => setEditing((prev) => ({ ...prev, category: event.target.value.slice(0, 40) })),
                  style: { ...inputStyle('100%') },
                })),
              h(Field, { label: '二级分类' },
                h('input', {
                  value: editing.subcategory,
                  placeholder: '可选，如 读书',
                  onChange: (event) => setEditing((prev) => ({ ...prev, subcategory: event.target.value.slice(0, 40) })),
                  style: { ...inputStyle('100%') },
                })),
            ),
            h('div', { style: { marginTop: 10 } },
              h(Field, { label: '描述' },
                h('textarea', {
                  value: editing.summary,
                  rows: 3,
                  onChange: (event) => setEditing((prev) => ({ ...prev, summary: event.target.value.slice(0, 500) })),
                  style: { ...inputStyle('100%'), resize: 'vertical', minHeight: 60 },
                })),
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 } },
              h('button', { type: 'button', onClick: commit, style: buttonStyle('primary') }, '保存话题'),
              h('button', { type: 'button', onClick: () => setEditing(null), style: buttonStyle('ghost') }, '取消'),
              message ? h('span', { style: { fontSize: 11, color: C.danger } }, message) : null,
            ),
          )
          : null,

        h('div', { style: { marginTop: 14, display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 300, overflowY: 'auto' } },
          items.length === 0
            ? h('div', { style: { fontSize: 12, color: C.faint } }, '话题库还是空的。')
            : items.map((item) => h('div', {
              key: item.id,
              style: { display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 10px', border: `1px solid ${C.border}`, borderRadius: 8 },
            },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 12, color: C.muted } },
                  `${item.category}${item.subcategory ? ` / ${item.subcategory}` : ''}`,
                  item.pinned ? h('span', { style: { marginLeft: 8, color: C.accent } }, '已固定') : null,
                ),
                h('div', { style: { fontSize: 13, color: C.text, marginTop: 3, lineHeight: 1.6, wordBreak: 'break-word' } }, item.summary),
                h('div', { style: { fontSize: 10, color: C.faint, marginTop: 3 } }, `更新于 ${formatTime(item.updatedAt)}`),
              ),
              h('div', { style: { display: 'flex', gap: 6, flex: 'none' } },
                h('button', { type: 'button', onClick: () => togglePin(item), style: { ...buttonStyle('ghost'), padding: '4px 8px', fontSize: 11 } }, item.pinned ? '取消固定' : '固定'),
                h('button', { type: 'button', onClick: () => startEdit(item), style: { ...buttonStyle('ghost'), padding: '4px 8px', fontSize: 11 } }, '编辑'),
                h('button', { type: 'button', onClick: () => remove(item.id), style: { ...buttonStyle('ghost'), padding: '4px 8px', fontSize: 11, color: C.danger } }, '删除'),
              ),
            )),
        ),
      );
    }

    function Page() {
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState(null);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState(false);
      const [testing, setTesting] = useState('');

      const applyState = useCallback((next) => {
        setState(next);
        setDraft(draftFromState(next));
      }, []);

      const load = useCallback(async () => {
        setBusy(true);
        setError('');
        try {
          const response = await fetch(`${API}/state`, { credentials: 'same-origin' });
          const payload = await response.json();
          if (!response.ok || !payload?.state) throw new Error(payload?.error ?? `HTTP ${response.status}`);
          applyState(payload.state);
        } catch (cause) {
          setError(`读取设置失败：${cause?.message ?? cause}`);
        } finally {
          setBusy(false);
        }
      }, [applyState]);

      useEffect(() => { void load(); }, [load]);

      const saveDraft = useCallback(async (next, { quiet = false } = {}) => {
        if (!next) return false;
        setBusy(true);
        setError('');
        if (!quiet) setNotice('');
        try {
          const response = await fetch(`${API}/save`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              segment: next.segment,
              auto: { enabled: next.autoEnabled, prompt: next.prompt, bots: next.bots },
              topics: next.topics,
            }),
          });
          const payload = await response.json();
          if (!response.ok || !payload?.state) throw new Error(payload?.error ?? `HTTP ${response.status}`);
          if (quiet) {
            // Auto-save keeps the user's in-progress edits; only server truth is refreshed.
            setState(payload.state);
          } else {
            applyState(payload.state);
            setNotice('已保存');
          }
          return true;
        } catch (cause) {
          setError(`保存失败：${cause?.message ?? cause}`);
          return false;
        } finally {
          setBusy(false);
        }
      }, [applyState]);

      const save = useCallback(() => saveDraft(draft), [draft, saveDraft]);

      const syncRuntime = useCallback(async () => {
        try {
          const response = await fetch(`${API}/state`, { credentials: 'same-origin' });
          const payload = await response.json();
          if (response.ok && payload?.state) setState(payload.state);
        } catch {
          // Runtime details are cosmetic here; the send already succeeded.
        }
      }, []);

      const test = useCallback(async (botId) => {
        if (!draft) return;
        setTesting(botId);
        setError('');
        setNotice('');
        try {
          const response = await fetch(`${API}/test`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ botId, config: draft.bots[botId] }),
          });
          const payload = await response.json();
          if (!response.ok || !payload?.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
          setNotice(`已发送 ${payload.pieces ?? 1} 段：${payload.text ?? ''}`);
          void syncRuntime();
        } catch (cause) {
          setError(`发送失败：${cause?.message ?? cause}`);
        } finally {
          setTesting('');
        }
      }, [draft, syncRuntime]);

      const refreshTopics = useCallback(async () => {
        try {
          const response = await fetch(`${API}/state`, { credentials: 'same-origin' });
          const payload = await response.json();
          const fresh = payload?.state?.topics;
          if (!response.ok || !fresh) return;
          setDraft((prev) => prev ? ({
            ...prev,
            topics: {
              ...fresh,
              items: Array.isArray(fresh.items) ? fresh.items.map((item) => ({ ...item })) : [],
            },
          }) : prev);
        } catch {
          // Keep the current draft; the topics tab still renders what we have.
        }
      }, []);

      const segment = draft?.segment ?? DEFAULT_SEGMENT;
      const bots = useMemo(() => state?.bots ?? [], [state]);
      const [tab, setTab] = useState('send');
      const promptRef = useRef(null);

      if (!draft) {
        return h('div', { style: { padding: 28, color: C.muted } }, error || (busy ? '读取中…' : '暂无数据'));
      }

      const insertToken = (token) => {
        setDraft((prev) => {
          const current = String(prev.prompt ?? '');
          const el = promptRef.current;
          if (!el || typeof el.selectionStart !== 'number') return { ...prev, prompt: current + token };
          const start = el.selectionStart;
          const end = el.selectionEnd;
          return { ...prev, prompt: current.slice(0, start) + token + current.slice(end) };
        });
      };

      const tabButton = (id, label) => h('button', {
        type: 'button',
        onClick: () => {
          setTab(id);
          if (id === 'topics') void refreshTopics();
        },
        style: {
          border: 'none',
          borderRadius: 8,
          padding: '7px 18px',
          fontSize: 13,
          fontFamily: 'inherit',
          cursor: 'pointer',
          background: tab === id ? 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.1))' : 'transparent',
          color: tab === id ? C.text : C.muted,
          fontWeight: tab === id ? 600 : 400,
        },
      }, label);

      const sendPane = h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 },
      },
        h(Section, {
          title: '分段发送',
          subtitle: 'dsh 回复较长时，先按段落发出去，最后一段仍由 dsh-im 发出，避免重复。',
          style: { marginTop: 0 },
          right: h(Toggle, {
            checked: segment.enabled !== false,
            onChange: (checked) => setDraft((prev) => ({ ...prev, segment: { ...prev.segment, enabled: checked } })),
            label: segment.enabled !== false ? '已开启' : '已关闭',
          }),
        },
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 } },
            h(Field, { label: '每段最多字数' },
              h(NumberField, {
                value: segment.maxChars,
                min: 120,
                max: 1800,
                onChange: (value) => setDraft((prev) => ({ ...prev, segment: { ...prev.segment, maxChars: value } })),
                suffix: '字',
              }),
            ),
            h(Field, { label: '最短停顿' },
              h(NumberField, {
                value: segment.minDelayMs,
                min: 0,
                max: 15000,
                step: 50,
                onChange: (value) => setDraft((prev) => ({ ...prev, segment: { ...prev.segment, minDelayMs: value } })),
                suffix: '毫秒',
              }),
            ),
            h(Field, { label: '最长停顿' },
              h(NumberField, {
                value: segment.maxDelayMs,
                min: 0,
                max: 15000,
                step: 50,
                onChange: (value) => setDraft((prev) => ({ ...prev, segment: { ...prev.segment, maxDelayMs: value } })),
                suffix: '毫秒',
              }),
            ),
            h(Field, { label: '打字速度' },
              h(NumberField, {
                value: segment.charsPerSecond,
                min: 1,
                max: 40,
                onChange: (value) => setDraft((prev) => ({ ...prev, segment: { ...prev.segment, charsPerSecond: value } })),
                suffix: '字/秒',
              }),
              h('span', { style: { fontSize: 11, color: C.faint } }, '停顿按上一段字数估算'),
            ),
          ),
        ),

        h(ScheduledSection, { bots }),

        h('div', { style: { marginTop: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 12 } },
            h('div', {},
              h('div', { style: { fontSize: 14, fontWeight: 600, color: C.text } }, '自动发送'),
              h('div', { style: { fontSize: 12, color: C.faint, marginTop: 3 } }, '在时间段内随机挑时间，让 dsh 主动发消息给已经绑定的机器人会话。'),
            ),
            h(Toggle, {
              checked: draft.autoEnabled,
              onChange: (checked) => {
                const next = { ...draft, autoEnabled: checked };
                setDraft(next);
                void saveDraft(next, { quiet: true });
              },
              label: draft.autoEnabled ? '总开关已开' : '总开关关闭',
            }),
          ),
          bots.length === 0
            ? h('div', { style: { fontSize: 12, color: C.faint } }, '还没有从 dsh-im 发现已连接的机器人。')
            : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 12, alignItems: 'stretch' } },
              bots.map((bot) => h(BotCard, {
                key: bot.botId,
                bot,
                globalEnabled: draft.autoEnabled,
                config: draft.bots[bot.botId] ?? DEFAULT_BOT,
                runtime: bot.runtime,
                testing: testing === bot.botId,
                onChange: (patch) => {
                  const next = updateBot(draft, bot.botId, patch);
                  setDraft(next);
                  if ('enabled' in patch || 'sessionId' in patch) void saveDraft(next, { quiet: true });
                },
                onTest: () => void test(bot.botId),
              })),
            ),
        ),

        h(Section, {
          title: '消息提示词',
          subtitle: '作为一条用户消息追加进会话，不覆盖系统提示词，也不覆盖其他插件的上下文注入。',
          style: { marginTop: 0 },
          right: h('button', {
            type: 'button',
            onClick: () => setDraft((prev) => ({ ...prev, prompt: DEFAULT_PROMPT })),
            style: buttonStyle('ghost'),
          }, '恢复默认'),
        },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 } },
            PROMPT_TOKENS.map(([token, label]) => h('button', {
              key: token,
              type: 'button',
              onClick: () => insertToken(token),
              style: { ...buttonStyle('ghost'), padding: '4px 9px', fontSize: 11 },
            }, `${label} ${token}`)),
          ),
          h('textarea', {
            ref: promptRef,
            value: draft.prompt ?? DEFAULT_PROMPT,
            rows: 10,
            onChange: (event) => setDraft((prev) => ({ ...prev, prompt: event.target.value.slice(0, 4000) })),
            style: {
              ...inputStyle('100%'),
              resize: 'vertical',
              minHeight: 190,
              lineHeight: 1.65,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: 12,
            },
          }),
          h('div', { style: { fontSize: 11, color: C.faint, marginTop: 6 } },
            '空行会把回复拆成多条消息；{{topics}} 展开话题库的分类与摘要，{{topicHints}} 是最近关注的话题，{{lastTexts}} 是最近主动发过的内容。'),
        ),

        h(Section, { title: '运行记录', subtitle: '只保留最近 80 条。', style: { marginTop: 0 } },
          state?.logs?.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto' } },
              state.logs.map((entry, index) => h('div', {
                key: `${entry.at}-${index}`,
                style: { fontSize: 11, color: entry.level === 'warn' ? C.danger : C.muted, lineHeight: 1.5 },
              }, `${entry.time ?? ''}  ${entry.message}`)))
            : h('div', { style: { fontSize: 12, color: C.faint } }, '还没有记录。'),
        ),
      );

      const topicsPane = h('div', { style: { marginTop: 16 } },
        h(TopicsSection, {
          topics: draft.topics ?? DEFAULT_TOPICS,
          onChange: (patch) => setDraft((prev) => ({
            ...prev,
            topics: { ...(prev.topics ?? DEFAULT_TOPICS), ...patch },
          })),
        }),
      );

      return h('div', { style: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', padding: '22px 26px 48px', color: C.text, fontFamily: 'inherit' } },
        h('div', { style: { maxWidth: 1180, margin: '0 auto' } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' } },
            h('h1', { style: { margin: 0, fontSize: 20, fontWeight: 650 } }, '主动消息'),
            h('span', { style: { fontSize: 12, color: C.faint } }, '分段发送 · 定时主动发送 · 话题库'),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', onClick: () => void load(), disabled: busy, style: buttonStyle('ghost') }, '刷新'),
            h('button', { type: 'button', onClick: () => void save(), disabled: busy, style: buttonStyle('primary') }, busy ? '保存中…' : '保存'),
          ),

          error ? h('div', { style: { marginTop: 12, fontSize: 12, color: C.danger } }, error) : null,
          notice ? h('div', { style: { marginTop: 12, fontSize: 12, color: C.ok } }, notice) : null,
          state?.settingsFile
            ? h('div', { style: { marginTop: 8, fontSize: 11, color: C.faint } }, `设置文件：${state.settingsFile}`)
            : null,

          h('div', { style: { display: 'flex', gap: 6, marginTop: 16, padding: 4, background: C.input, borderRadius: 10, width: 'fit-content' } },
            tabButton('send', '发送设置'),
            tabButton('topics', '话题库'),
          ),

          tab === 'topics' ? topicsPane : sendPane,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Page),
        );
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: '主动消息' },
            PanelIcon,
          ),
        );
      },
    };
  },
});