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
    const DISMISS_KEY = 'dsh_web_agent_dismissed_sessions';

    const PLATFORMS = [
      { id: 'gemini', name: 'Gemini' },
      { id: 'chatgpt', name: 'ChatGPT' },
      { id: 'deepseek', name: 'DeepSeek' },
    ];

    function platformName(id) {
      if (!id) return '';
      const found = PLATFORMS.find((p) => p.id === id);
      if (found) return found.name;
      return id.charAt(0).toUpperCase() + id.slice(1);
    }

    function loadDismissed() {
      try {
        const raw = localStorage.getItem(DISMISS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {};
      }
    }

    function saveDismissed(map) {
      try {
        localStorage.setItem(DISMISS_KEY, JSON.stringify(map));
      } catch {
        // storage unavailable
      }
    }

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
      const [launchingKey, setLaunchingKey] = useState(null);
      const [error, setError] = useState(null);
      const [openMenu, setOpenMenu] = useState(null);
      const [dismissed, setDismissed] = useState(loadDismissed);

      const fetchStatus = useCallback(async () => {
        try {
          const res = await fetch(DEFAULT_API_BASE + '/api/status', { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          setStatus(data);
          setError(null);
          setDismissed((prev) => {
            const next = Object.assign({}, prev);
            let changed = false;
            const list = (data && data.sessions) || [];
            for (let i = 0; i < list.length; i += 1) {
              const s = list[i];
              if (next[s.sessionId] === undefined) continue;
              const seq = typeof s.seq === 'number' ? s.seq : 0;
              if (s.status === 'running' || seq > next[s.sessionId]) {
                delete next[s.sessionId];
                changed = true;
              }
            }
            if (changed) {
              saveDismissed(next);
              return next;
            }
            return prev;
          });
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

      const handleLaunchSession = useCallback(
        async (siteId, sessionId) => {
          setLaunchingKey(sessionId + ':' + siteId);
          setError(null);
          try {
            const res = await fetch(DEFAULT_API_BASE + '/api/launch', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ site: siteId, newTab: true, targetSessionId: sessionId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
            setOpenMenu(null);
            setTimeout(() => void fetchStatus(), 1200);
          } catch (err) {
            setError(err instanceof Error ? err.message : '新开标签页失败');
          } finally {
            setLaunchingKey(null);
          }
        },
        [fetchStatus],
      );

      const focusBoundTab = useCallback(
        async (siteId) => {
          setError(null);
          try {
            const res = await fetch(DEFAULT_API_BASE + '/api/launch', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ site: siteId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
            setOpenMenu(null);
            setTimeout(() => void fetchStatus(), 800);
          } catch (err) {
            setError(err instanceof Error ? err.message : '聚焦标签页失败');
          }
        },
        [fetchStatus],
      );

      const dismissSession = useCallback((session) => {
        setDismissed((prev) => {
          const next = Object.assign({}, prev);
          next[session.sessionId] = typeof session.seq === 'number' ? session.seq : 0;
          saveDismissed(next);
          return next;
        });
        setOpenMenu(null);
      }, []);

      const connectedClients = (status && status.connectedClients) || [];
      const tabs = (status && status.tabs) || [];
      const allSessions = (status && status.sessions) || [];
      const dismissedMap = dismissed || {};
      const sessions = allSessions.filter((s) => dismissedMap[s.sessionId] === undefined);
      const isConnected = connectedClients.length > 0;
      const gatewayUrl = (status && status.gatewayUrl) || 'ws://127.0.0.1:18765';
      const defaultSessionId = (status && status.defaultSessionId) || '';
      const sessionById = new Map(allSessions.map((s) => [s.sessionId, s]));
      const workspaceName = (cwd) => {
        if (!cwd) return '';
        const parts = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean);
        return parts.length > 0 ? parts[parts.length - 1] : '';
      };
      const sessionLabel = (sessionId) => {
        const s = sessionById.get(sessionId);
        const title = (s && s.title) || sessionId || '(未绑定)';
        const ws = s ? workspaceName(s.cwd) : '';
        return ws ? title + '（' + ws + '）' : title;
      };
      const tabsForSession = (sessionId) => tabs.filter((t) => (t.boundSessionId || '') === sessionId);

      const sessionRow = (session) => {
        const bound = tabsForSession(session.sessionId);
        const isLinked = bound.length > 0;
        const primarySite = isLinked ? bound[0].siteId : '';
        const label = isLinked
          ? platformName(primarySite) + (bound.length > 1 ? ' +' + (bound.length - 1) : '')
          : '未连接';
        const isOpen = openMenu === session.sessionId;
        const statusButton = h(
          'button',
          {
            type: 'button',
            title: isLinked ? '已连接，点击选择平台或操作' : '未连接，点击选择要启动的平台',
            onClick: () => setOpenMenu(isOpen ? null : session.sessionId),
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer',
              border: '1px solid var(--color-border, rgba(128,128,128,0.3))',
              borderRadius: '999px',
              background: 'transparent',
              color: 'inherit',
              padding: '2px 8px',
              fontSize: '11px',
              whiteSpace: 'nowrap',
            },
          },
          h('span', {
            style: {
              width: '7px',
              height: '7px',
              borderRadius: '50%',
              background: isLinked ? '#2ea043' : '#f85149',
              display: 'inline-block',
              flex: '0 0 auto',
            },
          }),
          h('span', null, label),
          h('span', { style: { opacity: 0.6, fontSize: '9px' } }, '▾'),
        );

        const menuItems = [];
        if (isLinked) {
          menuItems.push(
            h(
              'button',
              {
                key: 'focus',
                type: 'button',
                onClick: () => void focusBoundTab(bound[0].siteId),
                style: {
                  textAlign: 'left',
                  cursor: 'pointer',
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: '1px solid transparent',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: '12px',
                },
              },
              '聚焦已连标签页（' + platformName(bound[0].siteId) + '）',
            ),
          );
        }
        PLATFORMS.forEach((p) => {
          const already = bound.some((t) => t.siteId === p.id);
          menuItems.push(
            h(
              'button',
              {
                key: p.id,
                type: 'button',
                disabled: launchingKey !== null,
                onClick: () => void handleLaunchSession(p.id, session.sessionId),
                style: {
                  textAlign: 'left',
                  cursor: launchingKey !== null ? 'wait' : 'pointer',
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: '1px solid transparent',
                  background: launchingKey === session.sessionId + ':' + p.id ? 'var(--color-bg-secondary, rgba(128,128,128,0.08))' : 'transparent',
                  color: 'inherit',
                  fontSize: '12px',
                },
              },
              p.name + (already ? '（已连）' : ''),
            ),
          );
        });
        menuItems.push(
          h('div', { key: 'divider', style: { borderTop: '1px solid var(--color-border, rgba(128,128,128,0.2))', margin: '3px 0' } }),
        );
        menuItems.push(
          h(
            'button',
            {
              key: 'delete',
              type: 'button',
              title: '暂时从列表移除，直到该会话再次活跃时重新出现',
              onClick: () => dismissSession(session),
              style: {
                textAlign: 'left',
                cursor: 'pointer',
                padding: '4px 8px',
                borderRadius: '6px',
                border: '1px solid transparent',
                background: 'transparent',
                color: '#f85149',
                fontSize: '12px',
              },
            },
            '删除',
          ),
        );

        return h(
          'div',
          {
            key: session.sessionId,
            style: {
              padding: '8px 10px',
              borderRadius: '8px',
              border: isLinked ? '1px solid rgba(46,160,67,0.45)' : '1px solid var(--color-border, rgba(128,128,128,0.2))',
              background: 'var(--color-bg-secondary, rgba(128,128,128,0.04))',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
            },
          },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
              h(
                'strong',
                { style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                session.title || session.sessionId,
              ),
              h(
                'span',
                { style: { fontSize: '11px', opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                session.cwd || '(未知工作区)',
              ),
            ),
            statusButton,
          ),
          isOpen && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '4px', paddingTop: '4px', borderTop: '1px dashed var(--color-border, rgba(128,128,128,0.18))' } }, ...menuItems),
        );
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
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' } },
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
              loading ? '检测中...' : isConnected ? '已连接 (' + connectedClients.length + ')' : '未配对',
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
        h(
          'div',
          { style: { fontSize: '12px', opacity: 0.72, marginBottom: '14px', wordBreak: 'break-all' } },
          '网关：' + gatewayUrl + '（默认使用 isolated-edge 隔离防冻结模式）',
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
        h(
          'div',
          { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8, marginBottom: '8px' } },
          '活跃 DSH 会话 (' + sessions.length + ')',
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
              ...sessions.map((session) => sessionRow(session)),
            ),
        h(
          'div',
          { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8, marginBottom: '8px' } },
          '已注册标签页 (' + tabs.length + ')',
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
              '暂无已连接的网页标签页。',
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...tabs.map((tab) =>
                h(
                  'div',
                  {
                    key: tab.siteId + '-' + tab.tabId,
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
                      { style: { fontSize: '11px', color: tab.status === 'idle' ? '#2ea043' : '#d29922' } },
                      tab.status,
                    ),
                  ),
                  h(
                    'div',
                    { style: { fontSize: '11px', opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    tab.url,
                  ),
                  h(
                    'div',
                    { style: { fontSize: '11px', color: '#2ea043', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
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
              description: () => '按会话一键启动并连接 Gemini / ChatGPT / DeepSeek',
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
