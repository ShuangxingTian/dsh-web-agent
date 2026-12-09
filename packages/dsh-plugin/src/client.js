window.__ModuleLoader__.load({
  id: '@dsh-web-agent/dsh-plugin',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const WEB_AI_ID = '@dsh-web-agent/dsh-plugin';
    const WEB_AI_KIND = 'web-ai';
    const COMMAND_ID = 'webAi.open';
    const DEFAULT_API_BASE = 'http://127.0.0.1:18765';

    const SITES = [
      { id: 'gemini', name: 'Google Gemini', subtitle: 'gemini.google.com', accent: '#4285f4' },
      { id: 'chatgpt', name: 'ChatGPT', subtitle: 'chatgpt.com', accent: '#10a37f' },
      { id: 'deepseek', name: 'DeepSeek', subtitle: 'chat.deepseek.com', accent: '#4d6bfe' },
      { id: 'claude', name: 'Claude', subtitle: 'claude.ai', accent: '#d97757' },
    ];

    function WebAiGuideIcon(props) {
      const size = (props && props.size) || 20;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className: props && props.className,
          style: { color: '#2ea043', flexShrink: 0 },
        },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M3.6 9h16.8M3.6 15h16.8' }),
        h('path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }),
      );
    }

    function WebAiTitle(props) {
      const tab = props && typeof props.useTabInfo === 'function' ? props.useTabInfo().tab : null;
      return h(
        React.Fragment,
        null,
        h(WebAiGuideIcon, { size: 15 }),
        h('span', { style: { marginLeft: 6 } }, (tab && tab.title) || 'Web Agent'),
      );
    }

    function WebAiPanel() {
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [launchingSite, setLaunchingSite] = useState(null);
      const [launchingSessionId, setLaunchingSessionId] = useState(null);
      const [notice, setNotice] = useState(null);
      const [error, setError] = useState(null);

      const fetchStatus = useCallback(async () => {
        try {
          const res = await fetch(`${DEFAULT_API_BASE}/api/status`, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          setStatus(data);
          setError(null);
        } catch (err) {
          setStatus(null);
          setError(err instanceof Error ? err.message : '无法连接本地网关 (127.0.0.1:18765)');
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        void fetchStatus();
        const timer = setInterval(() => {
          void fetchStatus();
        }, 3000);
        return () => clearInterval(timer);
      }, [fetchStatus]);

      const handleLaunch = useCallback(
        async (siteId, siteName) => {
          setLaunchingSite(siteId);
          setNotice(null);
          setError(null);
          try {
            const res = await fetch(`${DEFAULT_API_BASE}/api/launch`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ site: siteId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            setNotice(
              data.status === 'reused'
                ? `已聚焦/打开 ${siteName} 标签页`
                : `已启动隔离 Edge 并开始配对 ${siteName}`,
            );
            setTimeout(() => void fetchStatus(), 1200);
          } catch (err) {
            setError(err instanceof Error ? err.message : '启动失败');
          } finally {
            setLaunchingSite(null);
          }
        },
        [fetchStatus],
      );

      const handleLaunchSession = useCallback(
        async (sessionId) => {
          setLaunchingSessionId(sessionId);
          setNotice(null);
          setError(null);
          try {
            const res = await fetch(`${DEFAULT_API_BASE}/api/launch`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ site: 'gemini', newTab: true, targetSessionId: sessionId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            setNotice('已为该会话新开 Gemini 标签页并自动绑定');
            setTimeout(() => void fetchStatus(), 1200);
          } catch (err) {
            setError(err instanceof Error ? err.message : '新开标签页失败');
          } finally {
            setLaunchingSessionId(null);
          }
        },
        [fetchStatus],
      );

      const connectedClients = (status && status.connectedClients) || [];
      const tabs = (status && status.tabs) || [];
      const sessions = (status && status.sessions) || [];
      const isConnected = connectedClients.length > 0;
      const gatewayUrl = (status && status.gatewayUrl) || 'ws://127.0.0.1:18765';
      const defaultSessionId = (status && status.defaultSessionId) || '';
      const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));
      const workspaceName = (cwd) => {
        if (!cwd) return '';
        const parts = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean);
        return parts.length > 0 ? parts[parts.length - 1] : '';
      };
      const boundSessionIds = new Set(tabs.map((t) => t.boundSessionId).filter(Boolean));
      const hasTabs = tabs.length > 0;
      const sessionBadge = (sessionId) => {
        if (hasTabs) {
          return boundSessionIds.has(sessionId)
            ? { text: '当前绑定', color: '#2ea043', bg: 'rgba(46,160,67,0.16)', border: '2px solid #2ea043' }
            : null;
        }
        if (defaultSessionId && sessionId === defaultSessionId) {
          return { text: '默认目标', color: '#6e7781', bg: 'rgba(128,128,128,0.16)', border: '1px dashed rgba(128,128,128,0.45)' };
        }
        return null;
      };
      const sessionLabel = (sessionId) => {
        const s = sessionById.get(sessionId);
        const title = (s && s.title) || sessionId || '(未绑定)';
        const ws = s ? workspaceName(s.cwd) : '';
        return ws ? title + '（' + ws + '）' : title;
      };

      return h(
        'div',
        {
          style: {
            padding: '16px',
            height: '100%',
            overflowY: 'auto',
            boxSizing: 'border-box',
            fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
            fontSize: '13px',
            color: 'var(--color-text-primary, inherit)',
          },
        },
        // Header
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: '14px',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', {
              style: {
                width: '10px',
                height: '10px',
                borderRadius: '50%',
                background: isConnected ? '#2ea043' : '#f85149',
                display: 'inline-block',
              },
            }),
            h('strong', { style: { fontSize: '14px' } }, 'Web Agent'),
            h(
              'span',
              {
                style: {
                  fontSize: '11px',
                  padding: '2px 7px',
                  borderRadius: '999px',
                  background: isConnected ? 'rgba(46,160,67,0.14)' : 'rgba(248,81,73,0.14)',
                  color: isConnected ? '#2ea043' : '#f85149',
                },
              },
              loading ? '检测中...' : isConnected ? `已连接 (${connectedClients.length})` : '未配对',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => void fetchStatus(),
              style: {
                cursor: 'pointer',
                border: '1px solid var(--color-border, rgba(128,128,128,0.25))',
                borderRadius: '6px',
                background: 'transparent',
                color: 'inherit',
                padding: '4px 10px',
                fontSize: '12px',
              },
            },
            '刷新',
          ),
        ),

        // Gateway URL line
        h(
          'div',
          {
            style: {
              fontSize: '12px',
              opacity: 0.72,
              marginBottom: '14px',
              wordBreak: 'break-all',
            },
          },
          `网关：${gatewayUrl}（默认使用 isolated-edge 隔离防冻结模式）`,
        ),

        // Notice / Error
        notice &&
          h(
            'div',
            {
              style: {
                marginBottom: '12px',
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'rgba(46,160,67,0.12)',
                border: '1px solid rgba(46,160,67,0.35)',
                color: '#2ea043',
                fontSize: '12px',
              },
            },
            notice,
          ),
        error &&
          h(
            'div',
            {
              style: {
                marginBottom: '12px',
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'rgba(248,81,73,0.12)',
                border: '1px solid rgba(248,81,73,0.35)',
                color: '#f85149',
                fontSize: '12px',
              },
            },
            error,
          ),

        // Site buttons grid
        h(
          'div',
          { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8, marginBottom: '8px' } },
          '选择要启动或聚焦的网页 AI',
        ),
        h(
          'div',
          {
            style: {
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: '8px',
              marginBottom: '18px',
            },
          },
          ...SITES.map((site) => {
            const hasTab = tabs.some((t) => t.siteId === site.id);
            const isBusy = launchingSite === site.id;
            return h(
              'button',
              {
                key: site.id,
                type: 'button',
                disabled: launchingSite !== null,
                onClick: () => void handleLaunch(site.id, site.name),
                style: {
                  textAlign: 'left',
                  cursor: launchingSite !== null ? 'wait' : 'pointer',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: hasTab
                    ? `1px solid ${site.accent}`
                    : '1px solid var(--color-border, rgba(128,128,128,0.25))',
                  background: 'var(--color-bg-secondary, rgba(128,128,128,0.06))',
                  color: 'inherit',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '3px',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    fontWeight: 600,
                    fontSize: '13px',
                  },
                },
                h('span', null, isBusy ? '正在启动...' : site.name),
                hasTab &&
                  h(
                    'span',
                    {
                      style: {
                        fontSize: '10px',
                        padding: '1px 5px',
                        borderRadius: '999px',
                        background: 'rgba(46,160,67,0.16)',
                        color: '#2ea043',
                      },
                    },
                    '已打开',
                  ),
              ),
              h('span', { style: { fontSize: '11px', opacity: 0.65 } }, site.subtitle),
            );
          }),
        ),

        // Active DSH sessions (bindable from the webpage floating bar)
        h(
          'div',
          { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8, marginBottom: '8px' } },
          `活跃 DSH 会话 (${sessions.length})`,
        ),
        sessions.length === 0
          ? h(
              'div',
              {
                style: {
                  padding: '10px',
                  borderRadius: '8px',
                  border: '1px dashed var(--color-border, rgba(128,128,128,0.28))',
                  opacity: 0.65,
                  fontSize: '12px',
                  marginBottom: '16px',
                },
              },
              '暂无活跃 DSH 会话。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '16px' } },
              ...sessions.map((session) => {
                const badge = sessionBadge(session.sessionId)
                return h(
                  'div',
                  {
                    key: session.sessionId,
                    style: {
                      padding: '8px 10px',
                      borderRadius: '8px',
                      border: badge ? badge.border : '1px solid var(--color-border, rgba(128,128,128,0.2))',
                      background: 'var(--color-bg-secondary, rgba(128,128,128,0.04))',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '2px',
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
                      h(
                        'strong',
                        { style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        session.title || session.sessionId,
                      ),
                      badge &&
                        h(
                          'span',
                          {
                            style: {
                              flex: '0 0 auto',
                              fontSize: '10px',
                              padding: '1px 6px',
                              borderRadius: '999px',
                              background: badge.bg,
                              color: badge.color,
                              whiteSpace: 'nowrap',
                            },
                          },
                          badge.text,
                        ),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto' } },
                      h(
                        'span',
                        { style: { fontSize: '11px', color: session.status === 'running' ? '#d29922' : '#2ea043' } },
                        session.status || 'idle',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          disabled: launchingSessionId !== null,
                          title: '为该会话新开 Gemini 标签页并自动绑定',
                          onClick: () => void handleLaunchSession(session.sessionId),
                          style: {
                            cursor: launchingSessionId !== null ? 'wait' : 'pointer',
                            fontSize: '10px',
                            padding: '1px 6px',
                            borderRadius: '999px',
                            border: '1px solid rgba(66,133,244,0.5)',
                            background: 'rgba(66,133,244,0.12)',
                            color: '#4285f4',
                            whiteSpace: 'nowrap',
                          },
                        },
                        launchingSessionId === session.sessionId ? '…' : '+ Gemini',
                      ),
                    ),
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: '11px',
                        opacity: 0.65,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    session.cwd || '(未知工作区)',
                  ),
                )
              }),
            ),

        // Active tabs list
        h(
          'div',
          { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8, marginBottom: '8px' } },
          `已注册标签页 (${tabs.length})`,
        ),
        tabs.length === 0
          ? h(
              'div',
              {
                style: {
                  padding: '12px',
                  borderRadius: '8px',
                  border: '1px dashed var(--color-border, rgba(128,128,128,0.28))',
                  opacity: 0.65,
                  fontSize: '12px',
                },
              },
              '暂无已连接的网页标签页。点击上方任意站点即可自动拉起隔离浏览器并完成配对。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...tabs.map((tab) =>
                h(
                  'div',
                  {
                    key: `${tab.siteId}-${tab.tabId}`,
                    style: {
                      padding: '8px 10px',
                      borderRadius: '8px',
                      border: '1px solid var(--color-border, rgba(128,128,128,0.2))',
                      background: 'var(--color-bg-secondary, rgba(128,128,128,0.04))',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '2px',
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                    h('strong', { style: { fontSize: '12px', textTransform: 'capitalize' } }, tab.siteId),
                    h(
                      'span',
                      {
                        style: {
                          fontSize: '11px',
                          color: tab.status === 'idle' ? '#2ea043' : '#d29922',
                        },
                      },
                      tab.status,
                    ),
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: '11px',
                        opacity: 0.65,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    tab.url,
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: '11px',
                        color: '#2ea043',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    '绑定会话：' + sessionLabel(tab.boundSessionId || defaultSessionId),
                  ),
                ),
              ),
            ),
      );
    }

    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];

    exports.apply = function apply(ctx) {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['shortcuts'], (sCtx) => {
          sCtx.effect(() =>
            sCtx.shortcuts.register({
              id: COMMAND_ID,
              label: () => 'Web Agent',
              aliases: ['web ai', 'web-ai', 'gemini'],
              defaults: {
                'desktop:macos': { code: 'KeyW', modifiers: ['primary', 'shift'] },
                'desktop:windows': { code: 'KeyW', modifiers: ['primary', 'shift'] },
                'desktop:linux': { code: 'KeyW', modifiers: ['primary', 'shift'] },
                'web:macos': { code: 'KeyW', modifiers: ['primary', 'shift'] },
                'web:windows': { code: 'KeyW', modifiers: ['primary', 'shift'] },
              },
              regions: ['page', 'editable', 'terminal'],
              modals: [],
              resolve: ({ target: element }) => {
                const target = ctx.sidebarRight.commandTarget(element);
                if (target === undefined) return { status: 'blocked', reason: '请先打开一个会话' };
                return {
                  status: 'handled',
                  run: () => {
                    ctx.sidebarRight.openTabFromTarget(WEB_AI_KIND, target);
                  },
                };
              },
            }),
          );
        });
      }

      ctx.effect(() =>
        ctx.sidebarRightTabs.register({
          id: WEB_AI_ID,
          kind: WEB_AI_KIND,
          priority: 'extension',
          title: () => 'Web Agent',
          guide: [
            {
              id: 'web-ai',
              commandId: COMMAND_ID,
              order: 40,
              title: () => 'Web Agent',
              description: () => '一键启动并连接 Gemini / ChatGPT / DeepSeek / Claude',
              icon: WebAiGuideIcon,
            },
          ],
        }),
      );

      ctx.effect(() =>
        ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab', key: WEB_AI_ID }, WebAiPanel),
        ),
      );

      ctx.effect(() =>
        ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: WEB_AI_ID }, WebAiTitle),
        ),
      );
    };

    return module.exports;
  },
});
