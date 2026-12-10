/**
 * The approval card a write tool renders while it waits for the user.
 *
 * The host's "full access" preset binds `danger-full-access` to the `never`
 * approval policy, and that policy answers before any listener runs, so the
 * plugin cannot re-enable a host prompt. This card is the plugin's own gate:
 * the write tool stays parked until the user answers here, whatever the host
 * policy is.
 */
export function createApprovalCards({ React, ui }) {
  const { createElement: h, useId, useState } = React;
  const { button } = ui;

  const ACTION_LABELS = {
    create: 'approvalCreate',
    update: 'approvalUpdate',
    delete: 'approvalDelete',
    move: 'approvalMove',
  };

  function Diff({ before, after, t }) {
    if (!before && !after) return null;
    return h(
      'div',
      { className: 'st-approval-diff' },
      before
        ? h(
            'div',
            { className: 'st-approval-side' },
            h('span', { className: 'st-approval-caption' }, t('approvalBefore')),
            h(
              'div',
              { className: 'st-approval-name', style: { color: before.color ?? undefined } },
              before.name,
            ),
            before.note ? h('div', { className: 'st-row-note' }, before.note) : null,
          )
        : null,
      after
        ? h(
            'div',
            { className: 'st-approval-side' },
            h('span', { className: 'st-approval-caption' }, t('approvalAfter')),
            h(
              'div',
              { className: 'st-approval-name', style: { color: after.color ?? undefined } },
              after.name,
            ),
            after.note ? h('div', { className: 'st-row-note' }, after.note) : null,
          )
        : null,
    );
  }

  function Card({ approval, store, t }) {
    const listId = useId();
    const items = Array.isArray(approval.items) ? approval.items : [];
    const [checked, setChecked] = useState(() => items.map(() => true));
    const [reason, setReason] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const selected = items.length
      ? checked.map((value, index) => (value ? index : -1)).filter((index) => index >= 0)
      : undefined;
    const allChecked = items.length > 0 && selected.length === items.length;

    const decide = async (decision) => {
      if (submitting) return;
      setSubmitting(true);
      const ok = await store.resolveApproval({
        approvalId: approval.approvalId,
        decision,
        ...(decision === 'approve' && selected !== undefined ? { selectedIndexes: selected } : {}),
        ...(decision === 'reject' && reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (!ok) setSubmitting(false);
    };

    return h(
      'div',
      { className: 'st-approval', role: 'group', 'aria-labelledby': listId },
      h(
        'div',
        { className: 'st-approval-head' },
        h('span', { id: listId, className: 'st-approval-title' }, t('approvalTitle')),
        h(
          'span',
          { className: 'st-approval-action' },
          t(ACTION_LABELS[approval.action] ?? 'approvalUpdate'),
        ),
        h(
          'span',
          { className: 'st-approval-scope' },
          approval.targetScopeLabel
            ? `${approval.scopeLabel} → ${approval.targetScopeLabel}`
            : approval.scopeLabel,
        ),
      ),
      approval.impact ? h('p', { className: 'st-approval-impact' }, approval.impact) : null,
      items.length
        ? h(
            'ul',
            { className: 'st-approval-items' },
            items.map((item, index) =>
              h(
                'li',
                { key: `${item.name}:${index}`, className: 'st-approval-item' },
                h(
                  'label',
                  { className: 'st-select-control' },
                  h('input', {
                    type: 'checkbox',
                    checked: checked[index],
                    disabled: submitting || items.length === 1,
                    'aria-label': item.name,
                    onChange: () =>
                      setChecked((previous) =>
                        previous.map((value, position) => (position === index ? !value : value)),
                      ),
                  }),
                ),
                h(
                  'span',
                  { className: 'st-approval-name', style: { color: item.color ?? undefined } },
                  item.name,
                ),
                item.note ? h('span', { className: 'st-row-note' }, item.note) : null,
              ),
            ),
          )
        : h(Diff, { before: approval.before, after: approval.after, t }),
      h(
        'label',
        { className: 'st-label st-approval-reason' },
        t('approvalReason'),
        h('input', {
          className: 'st-field',
          value: reason,
          disabled: submitting,
          onChange: (event) => setReason(event.target.value),
        }),
      ),
      h(
        'div',
        { className: 'st-actions' },
        items.length > 1
          ? button(
              t(allChecked ? 'deselectAll' : 'approvalSelectAll'),
              () => setChecked(items.map(() => !allChecked)),
              { disabled: submitting },
            )
          : null,
        button(t('approvalReject'), () => void decide('reject'), {
          className: 'st-btn st-danger',
          disabled: submitting,
        }),
        items.length
          ? h(
              'span',
              { className: 'st-selection-count', role: 'status' },
              t('approvalSelected'),
              ' ',
              String(selected.length),
            )
          : null,
        button(t('approvalApprove'), () => void decide('approve'), {
          className: 'st-btn st-primary',
          disabled: submitting || (items.length > 0 && selected.length === 0),
        }),
      ),
    );
  }

  return function ApprovalList({ approvals, store, t }) {
    if (!approvals || !approvals.length) return null;
    return h(
      'div',
      { className: 'st-approvals', 'aria-live': 'polite' },
      approvals.map((approval) => h(Card, { key: approval.approvalId, approval, store, t })),
    );
  };
}
