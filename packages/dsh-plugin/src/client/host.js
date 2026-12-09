/**
 * DSH web-shell host bindings: sidebar tab registration, pane slots and
 * the Ctrl+Shift+W shortcut, all behind defensive feature detection.
 */

// Single frontend-host adapter area: all DSH web-shell bindings live here
// behind defensive feature detection, so optional services (shortcuts /
// sidebarRight / slots) never crash the panel.
function safeEffect(ctx, callback) {
  if (!ctx || typeof ctx.effect !== 'function') return undefined;
  try {
    return ctx.effect(callback);
  } catch {
    return undefined;
  }
}

function registerShortcut(ctx) {
  if (typeof ctx.inject !== 'function') return;
  try {
    ctx.inject(['shortcuts'], (sCtx) => {
      const shortcuts = sCtx && sCtx.shortcuts;
      if (!shortcuts || typeof shortcuts.register !== 'function') return;
      safeEffect(sCtx, () =>
        shortcuts.register({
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
            const sidebarRight = ctx.sidebarRight;
            if (!sidebarRight || typeof sidebarRight.commandTarget !== 'function') {
              return { status: 'blocked', reason: '请先打开一个会话' };
            }
            const target = sidebarRight.commandTarget(element);
            if (target === undefined) return { status: 'blocked', reason: '请先打开一个会话' };
            return {
              status: 'handled',
              run: () => {
                if (typeof sidebarRight.openTabFromTarget === 'function') {
                  sidebarRight.openTabFromTarget(WEB_AI_KIND, target);
                }
              },
            };
          },
        }),
      );
    });
  } catch {
    // shortcuts are optional
  }
}

function registerSidebarTab(ctx) {
  const sidebarRightTabs = ctx.sidebarRightTabs;
  if (!sidebarRightTabs || typeof sidebarRightTabs.register !== 'function') return;
  safeEffect(ctx, () =>
    sidebarRightTabs.register({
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
          description: () => '连接网页 AI 助手',
          icon: WebAiGuideIcon,
        },
      ],
    }),
  );
}

function registerSlots(ctx) {
  const slots = ctx.slots;
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
  safeEffect(ctx, () =>
    slots.inject('sidebar.right.pane.tab', () =>
      slots.register({ name: 'sidebar.right.pane.tab', key: WEB_AI_ID }, WebAiPanel),
    ),
  );
  safeEffect(ctx, () =>
    slots.inject('sidebar.right.pane.tab.title', () =>
      slots.register({ name: 'sidebar.right.pane.tab.title', key: WEB_AI_ID }, WebAiTitle),
    ),
  );
}

function registerDshPanel(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  registerShortcut(ctx);
  registerSidebarTab(ctx);
  registerSlots(ctx);
}

exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];

exports.apply = function apply(ctx) {
  registerDshPanel(ctx);
};
