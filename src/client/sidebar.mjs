import { createColorField } from './color-field.mjs';
import { matches } from './interactions.mjs';

const PERMISSION_LABEL = {
  deny: 'permissionDeny',
  ask: 'permissionAsk',
  allow: 'permissionAllow',
};

/**
 * The left-nav management page: the global library plus every workspace library
 * and each workspace's own Agent permission. Conversation libraries stay in the
 * in-session manager.
 */
export function createSidebar({ React, ui }) {
  const { createElement: h, useEffect, useRef, useState } = React;
  const { button, iconButton, Modal, errorText } = ui;
  const ColorField = createColorField(React);

  function Editor({ scope, projectId, term, revision, request, sessionId, onClose, t }) {
    const [name, setName] = useState(term?.name ?? '');
    const [note, setNote] = useState(term?.note ?? '');
    const [color, setColor] = useState(term?.color ?? null);
    const [busy, setBusy] = useState(false);
    const [invalid, setInvalid] = useState(false);
    const [error, setError] = useState(null);
    const nameRef = useRef(null);

    async function save(event) {
      event.preventDefault();
      const clean = name.trim();
      if (!clean) {
        setInvalid(true);
        nameRef.current?.focus();
        return;
      }
      setBusy(true);
      const payload = term
        ? {
            scope,
            projectId,
            id: term.id,
            expectedVersion: term.version,
            name: clean,
            note,
            color,
            expectedRevision: revision,
          }
        : { scope, projectId, name: clean, note, color, expectedRevision: revision };
      const result = await request(sessionId, term ? 'update' : 'create', payload);
      setBusy(false);
      if (result?.ok) onClose();
      else setError({ code: result?.code ?? 'failed' });
    }

    return h(
      Modal,
      { title: t(term ? 'editTitle' : 'addTitle'), onClose, closeIcon: true, t },
      h(
        'form',
        { onSubmit: save },
        h(
          'div',
          { className: 'st-body', style: { padding: 0 } },
          h(
            'label',
            { className: 'st-label' },
            t('name'),
            h('input', {
              ref: nameRef,
              autoFocus: true,
              className: 'st-field',
              value: name,
              'aria-invalid': invalid,
              onChange: (event) => {
                setName(event.target.value);
                setInvalid(false);
              },
              disabled: busy,
            }),
          ),
          invalid ? h('p', { className: 'st-error', role: 'alert' }, t('required')) : null,
          h(
            'label',
            { className: 'st-label' },
            t('note'),
            h('textarea', {
              className: 'st-field',
              value: note,
              onChange: (event) => setNote(event.target.value),
              disabled: busy,
            }),
          ),
          h(ColorField, { color, onChange: setColor, preview: name.trim(), disabled: busy, t }),
          error ? h('p', { className: 'st-error', role: 'alert' }, errorText(error, t)) : null,
          h(
            'div',
            { className: 'st-actions' },
            button(t('cancel'), onClose, { disabled: busy }),
            h(
              'button',
              { type: 'submit', className: 'st-btn st-primary', disabled: busy },
              t(busy ? 'busy' : 'save'),
            ),
          ),
        ),
      ),
    );
  }

  function Page({ sessionId, request, t }) {
    const [workspaces, setWorkspaces] = useState([]);
    const [selected, setSelected] = useState('global');
    const [data, setData] = useState(null);
    const [revision, setRevision] = useState(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [query, setQuery] = useState('');
    const [editor, setEditor] = useState(null);
    const [pendingDelete, setPendingDelete] = useState(null);

    const scope = selected === 'global' ? 'global' : 'project';
    const projectId = selected === 'global' ? undefined : selected;
    const terms =
      selected === 'global' ? (data?.global?.terms ?? []) : (data?.project?.terms ?? []);
    const permission = selected === 'global' ? null : (data?.permission ?? 'deny');
    const visible = terms.filter((term) => matches(term, query));

    async function loadList() {
      const result = await request(sessionId, 'listWorkspaces', {});
      if (result?.ok) setWorkspaces(Array.isArray(result.workspaces) ? result.workspaces : []);
    }

    async function loadSelected() {
      setLoading(true);
      const result =
        selected === 'global'
          ? await request(sessionId, 'get', {})
          : await request(sessionId, 'getWorkspace', { projectId });
      setLoading(false);
      if (result?.ok) {
        setData(result.state);
        // A scoped write compares against the target library's own revision,
        // not the aggregate snapshot revision.
        setRevision(
          selected === 'global'
            ? (result.state?.global?.revision ?? 0)
            : (result.state?.project?.revision ?? 0),
        );
        setError(null);
      } else setError({ code: result?.code ?? 'failed' });
    }

    useEffect(() => {
      void loadList();
    }, [sessionId]);
    useEffect(() => {
      void loadSelected();
    }, [selected, sessionId]);
    // Agent writes have no client push channel; refresh the open page while it
    // is visible so permissions and terms stay in step with the conversation.
    useEffect(() => {
      const timer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          void loadList();
          void loadSelected();
        }
      }, 3000);
      return () => clearInterval(timer);
    }, [selected, sessionId]);

    async function refreshAll() {
      await loadList();
      await loadSelected();
    }

    async function persist(action, payload, options = {}) {
      if (busy) return false;
      setBusy(true);
      const result = await request(sessionId, action, {
        scope,
        projectId,
        expectedRevision: revision,
        ...payload,
      });
      setBusy(false);
      if (result?.ok) {
        await refreshAll();
        return true;
      }
      setError({ code: result?.code ?? 'failed' });
      return false;
    }

    async function setPermission(level) {
      if (busy || selected === 'global') return;
      setBusy(true);
      const result = await request(sessionId, 'setPermission', { projectId, permission: level });
      setBusy(false);
      if (result?.ok) await loadSelected();
      else setError({ code: result?.code ?? 'failed' });
    }

    async function confirmDelete() {
      if (!pendingDelete) return;
      if (pendingDelete === 'clear') {
        if (await persist('clear', {})) setPendingDelete(null);
        return;
      }
      if (await persist('delete', { id: pendingDelete.id })) setPendingDelete(null);
    }

    async function move(term, direction) {
      if (busy || selected === 'global') return;
      const ids = terms.map((item) => item.id);
      const from = ids.indexOf(term.id);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= ids.length) return;
      ids.splice(from, 1);
      ids.splice(to, 0, term.id);
      await persist('reorder', { ids });
    }

    return h(
      'div',
      { className: 'st-sidebar-page', 'aria-busy': busy || loading },
      h(
        'aside',
        { className: 'st-sidebar-nav' },
        h('h1', { className: 'st-sidebar-title' }, t('sidebarTitle')),
        h(
          'button',
          {
            type: 'button',
            className: `st-sidebar-item${selected === 'global' ? ' st-sidebar-active' : ''}`,
            onClick: () => setSelected('global'),
          },
          t('sidebarGlobal'),
        ),
        h('h2', { className: 'st-sidebar-subtitle' }, t('sidebarWorkspaces')),
        workspaces.length
          ? workspaces.map((workspace) =>
              h(
                'button',
                {
                  key: workspace.projectId,
                  type: 'button',
                  className: `st-sidebar-item${selected === workspace.projectId ? ' st-sidebar-active' : ''}`,
                  onClick: () => setSelected(workspace.projectId),
                },
                h(
                  'span',
                  { className: 'st-sidebar-item-title' },
                  workspace.title || workspace.directory,
                ),
                h('span', { className: 'st-sidebar-item-count' }, String(workspace.termCount)),
              ),
            )
          : h('p', { className: 'st-muted' }, t('sidebarEmptyWorkspaces')),
      ),
      h(
        'main',
        { className: 'st-sidebar-main' },
        h(
          'div',
          { className: 'st-sidebar-head' },
          h(
            'div',
            { className: 'st-sidebar-head-title' },
            h(
              'h2',
              null,
              selected === 'global'
                ? t('sidebarGlobal')
                : (workspaces.find((workspace) => workspace.projectId === selected)?.title ??
                    t('projectTitle')),
            ),
          ),
          h(
            'div',
            { className: 'st-tools' },
            h('input', {
              className: 'st-field',
              type: 'search',
              value: query,
              placeholder: t('search'),
              onChange: (event) => setQuery(event.target.value),
            }),
            iconButton('add', t('add'), () => setEditor({}), { disabled: busy || loading }),
            button(t('clear'), () => setPendingDelete('clear'), {
              className: 'st-btn st-danger',
              disabled: busy || !terms.length,
            }),
          ),
        ),
        selected === 'global'
          ? null
          : h(
              'div',
              { className: 'st-perm-row', role: 'group', 'aria-label': t('permissionBadge') },
              h('span', { className: 'st-perm-caption' }, t('permissionBadge')),
              ['deny', 'ask', 'allow'].map((level) =>
                button(t(PERMISSION_LABEL[level]), () => void setPermission(level), {
                  className: `st-btn st-perm-choice${permission === level ? ' st-perm-active' : ''}`,
                  disabled: busy || loading,
                  'aria-pressed': permission === level,
                }),
              ),
            ),
        error ? h('p', { className: 'st-error', role: 'alert' }, errorText(error, t)) : null,
        loading ? h('p', { className: 'st-muted' }, t('loading')) : null,
        h(
          'ul',
          { className: 'st-list', 'aria-label': t('terms') },
          visible.map((term) =>
            h(
              'li',
              { key: term.id, className: 'st-row' },
              h(
                'div',
                { className: 'st-row-main' },
                h(
                  'div',
                  { className: 'st-row-name', style: { color: term.color ?? undefined } },
                  term.name,
                ),
                h('div', { className: 'st-row-note' }, term.note || t('noNote')),
              ),
              h(
                'div',
                { className: 'st-row-actions' },
                selected === 'global'
                  ? null
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'st-btn st-icon-btn',
                        title: t('drag'),
                        disabled: busy,
                        onClick: () => void move(term, -1),
                        'aria-label': `${t('drag')} ${term.name} ↑`,
                      },
                      '↑',
                    ),
                selected === 'global'
                  ? null
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'st-btn st-icon-btn',
                        title: t('drag'),
                        disabled: busy,
                        onClick: () => void move(term, 1),
                        'aria-label': `${t('drag')} ${term.name} ↓`,
                      },
                      '↓',
                    ),
                iconButton('edit', t('edit'), () => setEditor({ term }), { disabled: busy }),
                iconButton('remove', t('remove'), () => setPendingDelete({ term }), {
                  disabled: busy,
                  className: 'st-btn st-danger',
                }),
              ),
            ),
          ),
        ),
        !loading && !terms.length
          ? h('p', { className: 'st-manager-empty' }, t('layerEmpty'))
          : null,
        !loading && terms.length && !visible.length
          ? h('p', { className: 'st-manager-empty' }, t('noResults'))
          : null,
        h(
          'p',
          { className: 'st-muted st-sidebar-hint' },
          selected === 'global' ? '' : t('sidebarSelectHint'),
        ),
      ),
      editor
        ? h(Editor, {
            scope,
            projectId,
            term: editor.term,
            revision,
            request,
            sessionId,
            t,
            onClose: () => setEditor(null),
          })
        : null,
      pendingDelete
        ? h(
            Modal,
            {
              title: t(pendingDelete === 'clear' ? 'clearScopeTitle' : 'deleteSelectedTitle'),
              onClose: () => setPendingDelete(null),
              t,
            },
            h(
              'p',
              null,
              t(pendingDelete === 'clear' ? 'clearScopeDetail' : 'deleteSelectedDetail'),
            ),
            pendingDelete !== 'clear' && selected !== 'global'
              ? h('p', { className: 'st-approval-impact' }, t('impactProject'))
              : null,
            h(
              'div',
              { className: 'st-actions' },
              button(t('cancel'), () => setPendingDelete(null), {
                disabled: busy,
                autoFocus: true,
              }),
              button(t('confirmDelete'), confirmDelete, {
                disabled: busy,
                className: 'st-btn st-danger',
              }),
            ),
          )
        : null,
    );
  }

  return function SidebarEntry({ sessionId, request, t }) {
    if (!sessionId) return h('p', { className: 'st-muted' }, t('sidebarSelectHint'));
    return h(Page, { sessionId, request, t });
  };
}
