import { matches, dragProps, reorder, termsOfScope } from './interactions.mjs';

const PERMISSION_LABEL = {
  deny: 'permissionDeny',
  ask: 'permissionAsk',
  allow: 'permissionAllow',
};
const SCOPE_LABEL = { session: 'scopeSession', project: 'scopeProject', global: 'scopeGlobal' };

export function createManager({ React, useTerms, ui, TermEditor }) {
  const { createElement: h, useEffect, useId, useState } = React;
  const { button, iconButton, permissionIcon, Modal, Status, errorText } = ui;

  function PermissionSwitch({ data, store, busy, t }) {
    return h(
      'div',
      { className: 'st-perm-row', role: 'group', 'aria-label': t('permissionBadge') },
      h('span', { className: 'st-perm-caption' }, t('permissionBadge')),
      ['deny', 'ask', 'allow'].map((level) =>
        button(
          h(
            'span',
            { className: 'st-perm-inner' },
            permissionIcon(level, 15),
            t(PERMISSION_LABEL[level]),
          ),
          () => void store.mutate('setPermission', { permission: level }),
          {
            key: level,
            className: `st-btn st-perm-choice${data?.permission === level ? ' st-perm-active' : ''}`,
            disabled: busy || !data,
            'aria-pressed': data?.permission === level,
          },
        ),
      ),
    );
  }

  return function Manager({ sessionId, onClose, t }) {
    const [state, store] = useTerms(sessionId);
    // Opening management is an explicit refresh, even when the dock is subscribed.
    useEffect(() => {
      void store.load();
    }, [store]);
    const data = state.data;
    const [query, setQuery] = useState('');
    const [tab, setTab] = useState('session');
    const [editor, setEditor] = useState(null);
    const [selecting, setSelecting] = useState(false);
    const [selected, setSelected] = useState(() => new Set());
    const [pending, setPending] = useState(null);
    const searchId = useId();
    const busy = state.busy || state.loading;
    const nestedOpen = editor !== null || pending !== null;
    const hasProject = Boolean(data?.project);
    const activeTab = tab === 'project' && !hasProject ? 'all' : tab;
    const scoped = activeTab !== 'all';
    const allTerms = data?.all ?? [];
    const terms = scoped ? allTerms.filter((term) => term.scope === activeTab) : allTerms;
    const visible = terms.filter((term) => matches(term, query));
    // The mixed view groups by layer, the way the dock's expanded bar does.
    const groups = scoped
      ? []
      : ['session', 'project', 'global']
          .map((scope) => [scope, visible.filter((term) => term.scope === scope)])
          .filter(([, list]) => list.length > 0);
    const allVisibleSelected = visible.length > 0 && visible.every((term) => selected.has(term.id));

    function parentAvailable() {
      const snapshot = store.getSnapshot();
      return Boolean(snapshot.data && !snapshot.busy && !snapshot.loading && !nestedOpen);
    }

    function close() {
      if (!store.getSnapshot().busy && !nestedOpen) onClose();
    }

    function toggleSelected(id) {
      if (!parentAvailable() || !selecting) return;
      setSelected((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    }

    function visibleIds() {
      if (!scoped || !store.getSnapshot().data) return [];
      return termsOfScope(store.getSnapshot().data, activeTab)
        .filter((term) => matches(term, query))
        .map((term) => term.id);
    }

    function toggleAll() {
      if (!parentAvailable() || !selecting) return;
      const ids = visibleIds();
      setSelected((previous) => {
        const next = new Set(previous);
        const remove = ids.length > 0 && ids.every((id) => next.has(id));
        for (const id of ids) {
          if (remove) next.delete(id);
          else next.add(id);
        }
        return next;
      });
    }

    function openEditor(term) {
      if (!parentAvailable() || (selecting && term)) return;
      const scope = term?.scope ?? (scoped ? activeTab : 'session');
      const current = term
        ? termsOfScope(store.getSnapshot().data, scope).find((item) => item.id === term.id)
        : undefined;
      if (term && !current) return;
      setEditor(current ? { term: { ...current, scope } } : { defaultScope: scope });
    }

    function removeTerm(term) {
      if (!parentAvailable() || selecting) return;
      const scope = term.scope ?? activeTab;
      if (termsOfScope(store.getSnapshot().data, scope).some((item) => item.id === term.id))
        void store.mutate('delete', { scope, id: term.id });
    }

    function beginDelete() {
      if (!parentAvailable() || !selecting) return;
      const ids = termsOfScope(store.getSnapshot().data, activeTab)
        .filter((term) => selected.has(term.id))
        .map((term) => term.id);
      if (ids.length) setPending({ kind: 'delete', scope: activeTab, ids });
    }

    function beginClear() {
      if (!parentAvailable() || !scoped) return;
      if (termsOfScope(store.getSnapshot().data, activeTab).length)
        setPending({ kind: 'clear', scope: activeTab });
    }

    function dismiss() {
      if (!store.getSnapshot().busy) setPending(null);
    }

    async function confirmPending() {
      const snapshot = store.getSnapshot();
      if (!snapshot.data || snapshot.busy || snapshot.loading || pending === null) return;
      if (pending.kind === 'clear') {
        if (await store.mutate('clear', { scope: pending.scope })) {
          setSelected(new Set());
          setPending(null);
        }
        return;
      }
      const chosen = new Set(pending.ids);
      const ids = termsOfScope(snapshot.data, pending.scope)
        .filter((term) => chosen.has(term.id))
        .map((term) => term.id);
      if (!ids.length) return;
      if (await store.mutate('deleteMany', { scope: pending.scope, ids })) {
        setSelected(new Set());
        setPending(null);
      }
    }

    const remaining =
      pending?.kind === 'delete'
        ? termsOfScope(data, pending.scope)
            .filter((term) => new Set(pending.ids).has(term.id))
            .map((term) => term.id).length
        : 0;

    function renderRow(term) {
      const termScope = term.scope ?? activeTab;
      const drag = dragProps(term, termScope, store, busy || selecting || nestedOpen || !scoped);
      const checked = selected.has(term.id);
      const shadowedLabel =
        term.shadowedBy === 'session'
          ? t('shadowedBySession')
          : term.shadowedBy === 'project'
            ? t('shadowedByProject')
            : null;
      const handle = selecting
        ? h(
            'label',
            { className: 'st-select-control' },
            h('input', {
              type: 'checkbox',
              className: 'st-select-checkbox',
              checked,
              disabled: busy || nestedOpen,
              'aria-label': `${t(checked ? 'deselectTerm' : 'selectTerm')} ${term.name}`,
              onChange: () => toggleSelected(term.id),
            }),
          )
        : h(
            'button',
            {
              type: 'button',
              className: 'st-btn st-drag-handle',
              draggable: drag.draggable,
              onDragStart: (event) => {
                if (parentAvailable() && !selecting && scoped) drag.onDragStart(event);
                else event.preventDefault();
              },
              disabled: busy || nestedOpen || !scoped,
              title: t('drag'),
              'aria-label': `${t('drag')} ${term.name}`,
              onKeyDown: (event) => {
                if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                if (!parentAvailable() || selecting || !scoped) return;
                const current = termsOfScope(store.getSnapshot().data, activeTab);
                const index = current.findIndex((item) => item.id === term.id);
                if (index < 0) return;
                const target = current[index + (event.key === 'ArrowUp' ? -1 : 1)];
                if (target) reorder(store, activeTab, term.id, target.id);
              },
            },
            h(
              'svg',
              { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
              h('path', {
                d: 'M3 4h10M3 8h10M3 12h10',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                strokeLinecap: 'round',
              }),
            ),
          );
      return h(
        'li',
        {
          key: `${termScope}:${term.id}`,
          className: 'st-row',
          'data-selected': selecting && checked,
          'data-shadowed': Boolean(term.shadowedBy),
          onDragOver: (event) => {
            if (parentAvailable() && !selecting && scoped) drag.onDragOver(event);
          },
          onDrop: (event) => {
            if (parentAvailable() && !selecting && scoped) drag.onDrop(event);
          },
        },
        handle,
        h(
          'div',
          { className: 'st-row-main' },
          h(
            'div',
            { className: 'st-row-name', style: { color: term.color ?? undefined } },
            term.name,
            shadowedLabel
              ? h('span', { className: 'st-shadowed', title: shadowedLabel }, t('shadowed'))
              : null,
          ),
          h('div', { className: 'st-row-note' }, term.note || t('noNote')),
        ),
        selecting
          ? null
          : h(
              'div',
              { className: 'st-row-actions' },
              iconButton('edit', t('edit'), () => openEditor(term), {
                disabled: busy || nestedOpen,
                'aria-label': `${t('edit')} ${term.name}`,
              }),
              iconButton('remove', t('remove'), () => removeTerm(term), {
                disabled: busy || nestedOpen,
                className: 'st-btn st-danger',
                'aria-label': `${t('remove')} ${term.name}`,
              }),
            ),
      );
    }

    const impact =
      pending?.scope === 'project'
        ? t('impactProject')
        : pending?.scope === 'global'
          ? t('impactGlobal')
          : '';

    return h(
      React.Fragment,
      null,
      h(
        Modal,
        { title: t('manageTitle'), wide: true, inert: nestedOpen, onClose: close, t },
        h(PermissionSwitch, { data, store, busy, t }),
        h(
          'div',
          { className: 'st-tabs', role: 'tablist' },
          [
            ['all', 'tabAll'],
            ['session', 'tabSession'],
            ['project', 'tabProject'],
            ['global', 'tabGlobal'],
          ].map(([value, label]) =>
            h(
              'button',
              {
                key: value,
                type: 'button',
                role: 'tab',
                className: `st-tab${activeTab === value ? ' st-tab-active' : ''}`,
                'aria-selected': activeTab === value,
                disabled: value === 'project' && !hasProject,
                onClick: () => {
                  if (nestedOpen) return;
                  setTab(value);
                  setSelected(new Set());
                  setSelecting(false);
                },
              },
              t(label),
            ),
          ),
        ),
        h(
          'div',
          { className: 'st-tools' },
          h('label', { className: 'st-sr', htmlFor: searchId }, t('search')),
          h('input', {
            id: searchId,
            autoFocus: true,
            className: 'st-field',
            type: 'search',
            value: query,
            placeholder: t('search'),
            onChange: (event) => {
              if (!nestedOpen) setQuery(event.target.value);
            },
          }),
          iconButton('add', t('add'), () => openEditor(), {
            disabled: busy || !data || nestedOpen,
          }),
          scoped
            ? iconButton(
                'multiSelect',
                t(selecting ? 'exitMultiSelect' : 'multiSelect'),
                () => {
                  if (!parentAvailable()) return;
                  setSelecting((value) => !value);
                  setSelected(new Set());
                },
                { disabled: busy || !data || nestedOpen, 'aria-pressed': selecting },
              )
            : null,
          scoped
            ? button(t('clear'), beginClear, {
                className: 'st-btn st-danger',
                disabled: busy || nestedOpen || !terms.length,
              })
            : null,
        ),
        h(Status, { state, store, t }),
        state.loading ? h('p', { role: 'status' }, t('loading')) : null,
        !data && !state.loading
          ? button(t('retry'), () => {
              const snapshot = store.getSnapshot();
              if (!snapshot.busy && !snapshot.loading && !nestedOpen) void store.load();
            })
          : null,
        h(
          'ul',
          { className: 'st-list', 'aria-label': t('terms'), 'aria-busy': busy },
          scoped
            ? visible.map(renderRow)
            : groups.flatMap(([scope, list]) => [
                h(
                  'li',
                  { key: `group:${scope}`, className: 'st-group-heading' },
                  h('span', { className: 'st-group-label' }, t(SCOPE_LABEL[scope])),
                ),
                ...list.map(renderRow),
              ]),
        ),
        data && !state.loading && !terms.length
          ? h('p', { className: 'st-manager-empty' }, scoped ? t('layerEmpty') : t('managerEmpty'))
          : data && !state.loading && !visible.length
            ? h('p', { className: 'st-manager-empty' }, t('noResults'))
            : null,
        selecting
          ? h(
              'div',
              { className: 'st-selection-footer' },
              h(
                'span',
                { className: 'st-selection-count', role: 'status', 'aria-live': 'polite' },
                t('selected'),
                ' ',
                String([...selected].length),
              ),
              button(t(allVisibleSelected ? 'deselectAll' : 'selectAll'), toggleAll, {
                disabled: busy || !visible.length || nestedOpen,
              }),
              iconButton('remove', t('deleteSelected'), beginDelete, {
                disabled: busy || ![...selected].length || nestedOpen,
                className: 'st-btn st-danger',
              }),
            )
          : null,
      ),
      editor
        ? h(TermEditor, {
            ...editor,
            key: editor.term
              ? `term:${editor.term.scope}:${editor.term.id}`
              : `new:${editor.defaultScope ?? 'session'}`,
            sessionId,
            onEditTerm: (targetTerm) => setEditor({ term: targetTerm }),
            onClose: () => setEditor(null),
            t,
          })
        : null,
      pending !== null
        ? h(
            Modal,
            {
              title: t(pending.kind === 'clear' ? 'clearScopeTitle' : 'deleteSelectedTitle'),
              onClose: dismiss,
              t,
            },
            pending.kind === 'clear'
              ? h('p', null, t('clearScopeDetail'))
              : h(
                  React.Fragment,
                  null,
                  h(
                    'p',
                    { role: 'status', 'aria-live': 'polite' },
                    t('selected'),
                    ' ',
                    String(remaining),
                  ),
                  h('p', null, t(remaining ? 'deleteSelectedDetail' : 'noRemainingSelection')),
                ),
            impact ? h('p', { className: 'st-approval-impact' }, impact) : null,
            state.error
              ? h('p', { className: 'st-error', role: 'alert' }, errorText(state.error, t))
              : null,
            h(
              'div',
              { className: 'st-actions' },
              button(t('cancel'), dismiss, { disabled: state.busy, autoFocus: true }),
              button(t('confirmDelete'), confirmPending, {
                disabled: busy || (pending.kind === 'delete' && !remaining),
                className: 'st-btn st-danger',
              }),
            ),
          )
        : null,
    );
  };
}
