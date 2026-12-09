const DRAG_TYPE = 'application/x-dsh-session-term';

export function matches(term, query) {
  return `${term.name}\n${term.note}`
    .toLocaleLowerCase()
    .includes(query.trim().toLocaleLowerCase());
}

/** Library terms of one scope, sorted, from an aggregate snapshot. */
export function termsOfScope(data, scope) {
  if (!data) return [];
  if (scope === 'global') return data.global.terms;
  if (scope === 'project') return data.project?.terms ?? [];
  return data.session.terms;
}

export function reorder(store, scope, sourceId, targetId) {
  const data = store.getSnapshot().data;
  if (!data || sourceId === targetId) return;
  const terms = termsOfScope(data, scope);
  const ids = terms.map((term) => term.id);
  const from = ids.indexOf(sourceId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0) return;
  ids.splice(from, 1);
  ids.splice(to, 0, sourceId);
  // A layer without a workspace cannot be reordered.
  if (scope === 'project' && !data.project) return;
  void store.mutate('reorder', { scope, ids });
}

/**
 * Drag one term inside its own scope. A drop onto another layer is silently
 * ignored: no indicator, no move, no error.
 */
export function dragProps(term, scope, store, disabled) {
  return {
    draggable: !disabled,
    'data-scope': scope,
    onDragStart(event) {
      if (disabled) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ scope, id: term.id }));
    },
    onDragOver(event) {
      if (disabled || ![...event.dataTransfer.types].includes(DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    onDrop(event) {
      if (disabled) return;
      let payload;
      try {
        payload = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
      } catch {
        return;
      }
      if (!payload || payload.scope !== scope) {
        // Cross-layer drops are accepted by the browser but change nothing.
        event.preventDefault();
        return;
      }
      event.preventDefault();
      reorder(store, scope, payload.id, term.id);
    },
  };
}

/** An overflowing row owns wheel input, including momentum at either edge. */
export function scrollCollapsedTerms(event, element) {
  if (event.ctrlKey || !element || element.scrollWidth <= element.clientWidth) return;
  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  const scale = event.deltaMode === 1 ? 28 : event.deltaMode === 2 ? element.clientWidth : 1;
  event.preventDefault();
  element.scrollLeft = Math.max(
    0,
    Math.min(element.scrollWidth - element.clientWidth, element.scrollLeft + delta * scale),
  );
}

export function quoteSelection({ readText, inputActions, clearSelection, dismiss }) {
  const text = readText();
  if (text === null) {
    dismiss();
    return;
  }
  if (!inputActions.insertQuote(text)) return;
  clearSelection();
  dismiss();
}

/**
 * Save the selected text as a term. A name that already exists in the session
 * library opens that term; a name that only exists in a lower layer opens a new
 * session override and remembers the lower term for the editor's hint.
 */
export function collectSelection({ readText, clearSelection, dismiss }, store) {
  const text = readText();
  if (typeof text !== 'string' || !text.trim()) {
    store.setError({ code: 'selectionExpired' });
    dismiss();
    return;
  }
  const name = text.trim();
  const data = store.getSnapshot().data;
  const sessionTerms = data?.session?.terms ?? data?.terms ?? [];
  const existing = sessionTerms.find((term) => term.name === name);
  if (existing) {
    store.openEditor({ term: existing });
  } else {
    const lower = data?.all?.find(
      (term) => term.scope !== 'session' && term.name === name && !term.shadowedBy,
    );
    store.openEditor({
      initialName: name,
      ...(lower ? { underlying: { scope: lower.scope, term: lower } } : {}),
    });
  }
  clearSelection();
  dismiss();
}
