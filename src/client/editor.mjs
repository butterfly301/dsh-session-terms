import { createColorField } from './color-field.mjs';
import { termsOfScope } from './interactions.mjs';

export function createTermEditor({ React, useTerms, ui }) {
  const { createElement: h, useId, useRef, useState } = React;
  const { button, Modal, Status } = ui;
  const ColorField = createColorField(React);

  function ScopeSelect({ value, onChange, project, disabled, t }) {
    return h(
      'label',
      { className: 'st-label' },
      t('scopes'),
      h(
        'select',
        {
          className: 'st-field st-select',
          value,
          disabled,
          onChange: (event) => onChange(event.target.value),
        },
        h('option', { value: 'session' }, t('scopeSession')),
        h(
          'option',
          { value: 'project', disabled: !project },
          t(project ? 'scopeProject' : 'scopeLocked'),
        ),
        h('option', { value: 'global' }, t('scopeGlobal')),
      ),
    );
  }

  return function TermEditor({
    sessionId,
    term,
    initialName = '',
    underlying = null,
    defaultScope,
    onEditTerm,
    onClose,
    t,
  }) {
    const [state, store] = useTerms(sessionId);
    const data = state.data;
    const baseScope = term?.scope ?? defaultScope ?? 'session';
    const [scope, setScope] = useState(baseScope);
    const [name, setName] = useState(term?.name ?? initialName);
    const [note, setNote] = useState(term?.note ?? '');
    const [color, setColor] = useState(term?.color ?? null);
    const [entry, setEntry] = useState(() => (term ? { ...term } : null));
    const [notice, setNotice] = useState(false);
    const [invalid, setInvalid] = useState(false);
    const nameRef = useRef(null);
    const noteRef = useRef(null);
    const errorId = useId();
    const entryScope = entry?.scope ?? baseScope;
    const latest = entry
      ? termsOfScope(data, entryScope).find((item) => item.id === entry.id)
      : undefined;
    const missing = Boolean(entry && data && !latest);
    const conflict = Boolean(entry && latest && latest.version !== entry.version);
    const busy = state.busy || state.loading;
    const initialLower = underlying?.term
      ? { ...underlying.term, scope: underlying.scope ?? underlying.term.scope }
      : underlying;
    const lower =
      !entry && scope === 'session'
        ? initialLower && (!name.trim() || name.trim() === initialLower.name)
          ? initialLower
          : data
            ? (data.all.find(
                (item) => item.scope !== 'session' && item.name === name.trim() && !item.shadowedBy,
              ) ?? null)
            : null
        : null;

    function close() {
      if (!store.getSnapshot().busy) onClose();
    }

    function reloadLatest() {
      const snapshot = store.getSnapshot();
      if (snapshot.busy || snapshot.loading || !snapshot.data) return;
      const current = entry
        ? termsOfScope(snapshot.data, entryScope).find((item) => item.id === entry.id)
        : undefined;
      if (current) {
        setEntry({ ...current, scope: entryScope });
        setName(current.name);
        setNote(current.note);
        setColor(current.color ?? null);
      } else {
        // Explicit recovery preserves a deleted term's draft as a new term.
        setEntry(null);
        setScope('session');
      }
      setNotice(false);
      setInvalid(false);
      nameRef.current?.focus();
    }

    function editOriginal() {
      if (!lower) return;
      const target = { ...lower, scope: lower.scope };
      if (onEditTerm) onEditTerm(target);
      else store.openEditor({ term: target });
    }

    async function save(event) {
      event.preventDefault();
      const snapshot = store.getSnapshot();
      if (!snapshot.data || snapshot.loading || snapshot.busy) return;
      const clean = name.trim();
      if (!clean) {
        setInvalid(true);
        nameRef.current?.focus();
        return;
      }
      if (scope === 'project' && !snapshot.data.project) {
        setNotice(false);
        store.setError({ code: 'no-project' });
        return;
      }
      if (entry) {
        const current = termsOfScope(snapshot.data, entryScope).find(
          (item) => item.id === entry.id,
        );
        if (!current || current.version !== entry.version) return;
      }
      if (entry && scope !== entryScope) {
        const targetDuplicate = termsOfScope(snapshot.data, scope).find(
          (item) => item.name === clean,
        );
        if (targetDuplicate) {
          setNotice(false);
          store.setError({ code: 'duplicate-name' });
          return;
        }
      } else {
        const duplicate = termsOfScope(snapshot.data, scope).find(
          (item) => item.name === clean && item.id !== entry?.id,
        );
        if (duplicate) {
          setEntry({ ...duplicate, scope });
          setScope(scope);
          setName(duplicate.name);
          setNote(duplicate.note);
          setColor(duplicate.color ?? null);
          setNotice(true);
          setInvalid(false);
          noteRef.current?.focus();
          return;
        }
      }
      const payload = entry
        ? {
            id: entry.id,
            expectedVersion: entry.version,
            scope: entryScope,
            targetScope: scope === entryScope ? undefined : scope,
            name: clean,
            note,
            color,
          }
        : { scope, name: clean, note, color };
      if (await store.mutate(entry ? 'update' : 'create', payload)) onClose();
    }

    return h(
      Modal,
      { title: t(entry ? 'editTitle' : 'addTitle'), onClose: close, closeIcon: true, t },
      h(
        'form',
        { onSubmit: save },
        h(
          'div',
          { className: 'st-body', style: { padding: 0 } },
          h(ScopeSelect, {
            value: scope,
            onChange: setScope,
            project: Boolean(data?.project),
            disabled: busy,
            t,
          }),
          lower
            ? h(
                'div',
                { className: 'st-notice', role: 'status' },
                h('span', null, t('underlyingExists')),
                button(t('editOriginal'), editOriginal),
              )
            : null,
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
              'aria-describedby': invalid ? errorId : undefined,
              onChange: (event) => {
                setName(event.target.value);
                setInvalid(false);
              },
              disabled: state.busy,
            }),
          ),
          invalid
            ? h('p', { id: errorId, className: 'st-error', role: 'alert' }, t('required'))
            : null,
          h(
            'label',
            { className: 'st-label' },
            t('note'),
            h('textarea', {
              ref: noteRef,
              className: 'st-field',
              value: note,
              onChange: (event) => setNote(event.target.value),
              disabled: state.busy,
            }),
          ),
          h(ColorField, { color, onChange: setColor, preview: name.trim(), disabled: busy, t }),
          notice ? h('p', { role: 'status' }, t('duplicate')) : null,
          missing || conflict
            ? h(
                'div',
                { className: 'st-notice', role: 'alert' },
                h('span', null, t(missing ? 'editorMissing' : 'editorConflict')),
                button(t('reloadLatest'), reloadLatest, { disabled: busy }),
              )
            : null,
          h(Status, { state, store, t }),
          state.loading ? h('p', { role: 'status' }, t('loading')) : null,
          !state.data && !state.loading ? button(t('retry'), () => void store.load()) : null,
          h(
            'div',
            { className: 'st-actions' },
            h(
              'button',
              {
                type: 'submit',
                className: 'st-btn st-primary',
                disabled: !state.data || busy || missing || conflict,
              },
              t(state.busy ? 'busy' : 'save'),
            ),
          ),
        ),
      ),
    );
  };
}
