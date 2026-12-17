import { normalized } from '../snapshot.mjs';
import { createColorField } from './color-field.mjs';
import { matches } from './interactions.mjs';

/**
 * The left-nav management page: the global library plus every workspace library
 * and each workspace's own Agent permission. Conversation libraries stay in the
 * in-session manager.
 */
export function createSidebar({ React, ui }) {
  const { createElement: h, useEffect, useRef, useState } = React;
  const { button, iconButton, PermissionSwitch, Modal, errorText } = ui;
  const ColorField = createColorField(React);

  function Editor({
    scope,
    projectId,
    workspaces,
    term,
    revision,
    request,
    sessionId,
    onSaved,
    onClose,
    t,
  }) {
    const initialTarget = scope === 'global' ? 'global' : projectId;
    const [target, setTarget] = useState(initialTarget);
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
      const targetScope = target === 'global' ? 'global' : 'project';
      const targetProjectId = target === 'global' ? undefined : target;
      const sameLibrary = target === initialTarget;
      setBusy(true);
      const payload = term
        ? {
            scope,
            projectId,
            targetScope,
            ...(targetProjectId !== undefined ? { targetProjectId } : {}),
            id: term.id,
            expectedVersion: term.version,
            name: clean,
            note,
            color,
            ...(sameLibrary ? { expectedRevision: revision } : {}),
          }
        : {
            scope: targetScope,
            ...(targetProjectId !== undefined ? { projectId: targetProjectId } : {}),
            name: clean,
            note,
            color,
            ...(sameLibrary ? { expectedRevision: revision } : {}),
          };
      const result = await request(sessionId, term ? 'update' : 'create', payload);
      setBusy(false);
      if (result?.ok) await onSaved();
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
            t('scopes'),
            h(
              'select',
              {
                className: 'st-field st-select',
                value: target,
                disabled: busy,
                onChange: (event) => {
                  setTarget(event.target.value);
                  setError(null);
                },
              },
              h('option', { value: 'global' }, t('sidebarGlobal')),
              workspaces.map((workspace) =>
                h(
                  'option',
                  { key: workspace.projectId, value: workspace.projectId },
                  workspace.title || workspace.directory,
                ),
              ),
            ),
          ),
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

  function Page({ sessionId, request, onChanged, t }) {
    const [workspaces, setWorkspaces] = useState([]);
    const [selected, setSelected] = useState('global');
    const [data, setData] = useState(null);
    const latestRead = useRef(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [query, setQuery] = useState('');
    const [editor, setEditor] = useState(null);
    const [pendingDelete, setPendingDelete] = useState(null);

    const scope = selected === 'global' ? 'global' : 'project';
    const projectId = selected === 'global' ? undefined : selected;
    const terms = data?.terms ?? [];
    const revision = data?.revision;
    const permission = data?.permission;
    const visible = terms.filter((term) => matches(term, query));

    async function loadList() {
      const result = await request(sessionId, 'listWorkspaces', {});
      if (result?.ok) setWorkspaces(result.workspaces);
    }

    async function loadSelected({ silent = false } = {}) {
      const read = ++latestRead.current;
      if (!silent) {
        setLoading(true);
        setData(null);
        setError(null);
      }
      const result =
        selected === 'global'
          ? await request(sessionId, 'get', {})
          : await request(sessionId, 'getWorkspace', { projectId });
      if (read !== latestRead.current) return;
      setLoading(false);
      if (result.ok) {
        const state = selected === 'global' ? normalized(result.state) : result.state;
        setData({ ...state[scope], permission: state.permission });
        setError(null);
      } else if (!silent) setError({ code: result.code });
    }

    useEffect(() => {
      void loadList();
    }, [sessionId]);
    useEffect(() => {
      void loadSelected();
    }, [selected, sessionId]);
    // The open page refreshes on a slow timer and immediately when the window
    // regains focus; local writes already refresh it from their own reply.
    useEffect(() => {
      const refresh = () => {
        if (document.visibilityState === 'visible' && !busy && !editor) {
          void loadList();
          void loadSelected({ silent: true });
        }
      };
      const timer = setInterval(refresh, 15000);
      window.addEventListener('focus', refresh);
      document.addEventListener('visibilitychange', refresh);
      return () => {
        clearInterval(timer);
        window.removeEventListener('focus', refresh);
        document.removeEventListener('visibilitychange', refresh);
      };
    }, [selected, sessionId, busy, editor]);

    async function refreshAll() {
      await Promise.all([loadList(), loadSelected({ silent: true })]);
      onChanged?.();
    }

    async function persist(action, payload) {
      if (busy || !data) return false;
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
      if (result?.code === 'conflict') {
        setPendingDelete(null);
        await loadSelected({ silent: true });
      }
      setError({ code: result?.code ?? 'failed' });
      return false;
    }

    async function confirmDelete() {
      if (!pendingDelete) return;
      if (pendingDelete.selected !== selected || pendingDelete.revision !== revision) {
        setPendingDelete(null);
        setError({ code: 'conflict' });
        return;
      }
      if (await persist(pendingDelete.action, { id: pendingDelete.id })) setPendingDelete(null);
    }

    async function move(term, direction) {
      if (busy) return;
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
            disabled: busy,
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
                  disabled: busy,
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
            iconButton('add', t('add'), () => setEditor({}), {
              disabled: busy || loading || !data,
            }),
            button(t('clear'), () => setPendingDelete({ action: 'clear', selected, revision }), {
              className: 'st-btn st-danger',
              disabled: busy || !terms.length,
            }),
          ),
        ),
        selected !== 'global' &&
          h(PermissionSwitch, {
            permission,
            disabled: busy || loading || !data,
            onChange: (permission) => persist('setPermission', { permission }),
            t,
          }),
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
                h(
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
                h(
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
                iconButton(
                  'remove',
                  t('remove'),
                  () => setPendingDelete({ action: 'delete', selected, revision, id: term.id }),
                  {
                    disabled: busy,
                    className: 'st-btn st-danger',
                  },
                ),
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
            key: editor.term
              ? `term:${scope}:${editor.term.id}`
              : `new:${scope}:${projectId ?? ''}`,
            scope,
            projectId,
            workspaces,
            term: editor.term,
            revision,
            request,
            sessionId,
            t,
            onSaved: async () => {
              setEditor(null);
              await refreshAll();
            },
            onClose: () => setEditor(null),
          })
        : null,
      pendingDelete
        ? h(
            Modal,
            {
              title: t(
                pendingDelete.action === 'clear' ? 'clearScopeTitle' : 'deleteSelectedTitle',
              ),
              onClose: () => setPendingDelete(null),
              t,
            },
            h(
              'p',
              null,
              t(pendingDelete.action === 'clear' ? 'clearScopeDetail' : 'deleteSelectedDetail'),
            ),
            h(
              'p',
              { className: 'st-approval-impact' },
              t(selected === 'global' ? 'impactGlobal' : 'impactProject'),
            ),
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

  return function SidebarEntry({ sessionId, request, onChanged, t }) {
    if (!sessionId) return h('p', { className: 'st-muted' }, t('sidebarSelectHint'));
    return h(Page, { sessionId, request, onChanged, t });
  };
}
