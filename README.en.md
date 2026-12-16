English · [简体中文](README.md)

# Session Terms

Keeps terms and notes above the DSH input box in three libraries: global, project and session. Click a term to insert it, and the AI reads what the notes say.

The idea came from working with an AI on a codebase full of long component names. Rather than scroll back through the conversation to find them, pin the names above the input. A term can carry a note, so the AI understands it on the next mention.

## Install

Compatible with DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`. The current integration check runs on `0.3.0-rc.2`.

Install from the DSH plugin manager:

```text
@fairyonthetree/dsh-session-terms
```

[npm](https://www.npmjs.com/package/@fairyonthetree/dsh-session-terms) · [GitHub](https://github.com/butterfly301/dsh-session-terms)

## Three libraries

- **Session**: belongs to one conversation. A fork shares the source conversation's library.
- **Project**: belongs to the current DSH workspace and is shared by every session in it. A chat with no workspace has no project layer.
- **Global**: applies to every session.

The same name follows the order session, project, global. Deleting the higher term makes the lower one effective again immediately. Names must be unique inside one library and are case-sensitive for English.

## Usage

The bar appears as soon as the conversation opens.

- **Add**: click the add icon, enter a name and note, and pick the library. You can also select text in a message and choose “Save as term”. If the name already exists in the project or global library, the plugin offers a session override.
- **View and insert**: hover a term for its note, click it to insert the name at the caret.
- **Edit and delete**: right-click a term, or open the manager. Editing can move the term to another library. A single delete can be undone within eight seconds.
- **Color**: pick a text color in the editor, and both the bar and the conversation transcript use it.
- **Search and reorder**: expand the bar or open the manager to search names and notes. Drag the handle, or focus it and press Alt plus Up or Down. Dragging only reorders inside one library.
- **Batch delete**: the manager supports multi-select and clearing one library. Project and global changes warn about their cross-session effect.
- **Agent permission**: the badge at the right of the bar opens the switch between read only, ask before each change, and full permission.

## Left sidebar

A “Terms” entry in the DSH left sidebar opens a full management page. It manages the global library plus every workspace library and its own Agent permission, and an empty workspace can be configured ahead of time. Session terms stay in the bar and the in-session manager.

## Sessions and data

Terms, notes, order and the expanded state are stored per conversation lineage and survive a restart. A fork, including a conversation created by message rewind, shares the source library; a new conversation starts empty.

Everything lives in DSH's internal storage; no file is written into the project. Deleting a workspace clears its project library and permission automatically, and a failed workspace listing never triggers cleanup.

The host has no permanent session deletion, so lineage data is not cleaned up on session deletion. Records created before a conversation's first message are cleaned up once their Session no longer exists.

## How AI reads and writes terms

**Read**: under every permission level the AI can call `session_terms_lookup`. It answers in brief form by default, one "name: note" line per term; `names` matches exact names, `query` splits on whitespace and matches every word against names and notes, and `limit` defaults to 20 with the remaining count summarized. `scope` defaults to the merged effective terms, may narrow to one layer, or use `all` for the three layers at once. Pass `detail: true` when preparing a write or answering about color, layer or overriding: each line becomes JSON with the name, note and scope, plus color and shadowedBy when they carry information. Host replies follow the interface language.

**Write**: with ask or full permission the AI also gets `session_terms_create`, `session_terms_update` and `session_terms_delete`. Writes are limited to the current session, the current project and the global library; unrelated projects are never writable.

**Approval**: under ask, a write parks and shows a card with the operation, target library, a before and after comparison, and the cross-session effect. Batch creates merge into one card with per-item checkboxes. A rejection may include a reason. The plugin's switch is independent of the DSH host permission mode: even when the host runs with full access, ask still waits for confirmation. Subagents are always read-only. When the name is absent in the target layer but present in another, the reply lists those candidate layers; creating a session term that overrides a same-name higher-layer term reports the override.

**Context**: when a user message mentions a term, the plugin supplies its name and note, using the highest-priority definition. After an override appears or is removed, the next mention supplies the new effective definition.

The note is background data, and explicit instructions in the current user message take precedence.

## Screenshots

![Pin long project names and insert them on demand](docs/images/long-term-reuse.png)

![First mention, answered from the note](docs/images/term-first-match.png)

![After the note changed, answers use the new meaning](docs/images/term-note-update.png)

![A common word given an unrelated meaning, answered from the note](docs/images/term-context-meaning.png)

## Compatibility

- Covers DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`. Context deduplication, transcript coloring and workspace detection contain host adapters, so run the integration checks after a host upgrade.
- A plugin that fully replaces the DSH input area can affect the term bar.
- The host does not yet expose permanent session deletion, so lineage data is not cleaned automatically.

## Development

From a clone of the repository:

```bash
npm ci --legacy-peer-deps
npm run typecheck
npm test
npm run format:check
```

The interface follows the DSH client language and ships Chinese and English. See [implementation notes](docs/implementation-options.md) for new languages, module layout and host integration tests, and [requirements](docs/requirements.md) for the behavior contract.

## License

[MIT](LICENSE)
