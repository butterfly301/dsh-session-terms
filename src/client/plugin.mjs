import { createTermsRegistry } from './state.mjs';
import { createTermsRequest, hideTermsCommands } from './host.mjs';
import { createUiPrimitives } from './common.mjs';
import { createTermEditor } from './editor.mjs';
import { createManager } from './manager.mjs';
import { createDock } from './dock.mjs';
import { createSidebar } from './sidebar.mjs';

const NAMESPACE = 'session-terms';
const PANEL_ID = 'session-terms';

/** The only module that knows the host's registration and lifecycle contracts. */
export function createClientPlugin({ React, resources, styles }) {
  const h = React.createElement;

  function localize(key) {
    const dictionaries = resources.dictionaries;
    const fallback = dictionaries.en ?? dictionaries[Object.keys(dictionaries)[0]] ?? {};
    return fallback[key] ?? key;
  }

  function PanelIcon({ size = 16, active = false }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.9 : 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
      },
      h('path', { d: 'M3 2.5h10v11H3z' }),
      h('path', { d: 'M5.5 5.5h5M5.5 8h5M5.5 10.5h3' }),
    );
  }

  return {
    inject: [
      'slots',
      'locale',
      'uiConversation',
      'conversation',
      'sessions',
      'remote',
      'remote.commands',
    ],
    apply(ctx) {
      const request = createTermsRequest(ctx.remote.commands);
      const registry = createTermsRegistry(request);
      const ui = createUiPrimitives(React, resources.errorCodes);
      function useTerms(sessionId) {
        const store = registry.forSession(sessionId);
        const state = React.useSyncExternalStore(
          store.subscribe,
          store.getSnapshot,
          store.getSnapshot,
        );
        return [state, store];
      }
      const TermEditor = createTermEditor({ React, useTerms, ui });
      const Manager = createManager({ React, useTerms, ui, TermEditor });
      const { TermsDock, SelectionActions } = createDock({
        React,
        useTerms,
        ui,
        TermEditor,
        Manager,
        focusInput(sessionId) {
          const binding = ctx.sessions.binding(sessionId);
          if (!binding) return;
          try {
            ctx.conversation.input.for(binding.ctx).focus();
          } catch {
            /* Successful insertion must not become an error if focus is unavailable. */
          }
        },
      });
      const Sidebar = createSidebar({ React, ui });

      // The bound translator follows the active client language for the
      // sidebar label and the page fallback. It is bound after the dictionary
      // effect below runs.
      let translate = localize;

      /** The newest live Session; the sidebar commands need one channel. */
      function currentSessionId() {
        try {
          const snapshot = ctx.sessions.list.getSnapshot();
          for (const id of snapshot.ids ?? []) if (ctx.sessions.binding(id)) return id;
          return (snapshot.ids ?? [])[0];
        } catch {
          return undefined;
        }
      }

      function SidebarPage(props) {
        const t = props?.t ?? translate;
        const list = React.useSyncExternalStore(
          ctx.sessions.list.subscribe,
          ctx.sessions.list.getSnapshot,
          ctx.sessions.list.getSnapshot,
        );
        const sessionId = currentSessionId();
        return h(Sidebar, {
          sessionId,
          request,
          onChanged: () => void registry.pollActive(),
          t,
        });
      }

      ctx.effect(() => () => registry.dispose(), 'session-terms: state');
      ctx.effect(
        () => ctx.locale.register(NAMESPACE, resources.dictionaries),
        'session-terms: dictionaries',
      );
      try {
        if (typeof ctx.locale.bind === 'function') translate = ctx.locale.bind(NAMESPACE);
      } catch {
        translate = localize;
      }
      ctx.effect(
        () => hideTermsCommands(ctx.uiConversation.events),
        'session-terms: command visibility',
      );
      ctx.effect(() => {
        const element = document.createElement('style');
        element.dataset.sessionTerms = '';
        element.textContent = styles;
        document.head.append(element);
        return () => element.remove();
      }, 'session-terms: styles');
      ctx.effect(() => {
        const refresh = () => {
          if (document.visibilityState === 'visible') void registry.pollActive();
        };
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        // Agent writes have no client push channel; a short poll keeps the dock,
        // the badge and the transcript coloring in step with the Host.
        const timer = setInterval(refresh, 3000);
        return () => {
          window.removeEventListener('focus', refresh);
          document.removeEventListener('visibilitychange', refresh);
          clearInterval(timer);
        };
      }, 'session-terms: foreground refresh');
      // The bar shows from the first render, including a blank new conversation.
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: NAMESPACE,
            order: 30,
            locale: NAMESPACE,
          },
          TermsDock,
        ),
      );
      // This keyed entry overrides the stock quote surface; disposing restores it.
      ctx.slots.inject('conversation.chat.text-interaction', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.text-interaction',
            key: 'quote',
            priority: -100,
            locale: NAMESPACE,
          },
          SelectionActions,
        ),
      );
      // Left-nav entry: its id is also the keyed `main` cell, so the row and the
      // full-page view address the same panel.
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 40,
            label: () => translate('sidebarTitle'),
            locale: NAMESPACE,
          },
          PanelIcon,
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NAMESPACE,
          },
          SidebarPage,
        ),
      );
    },
  };
}
