import test from 'node:test';
import assert from 'assert/strict';
import { installContextGate } from '../src/context.mjs';
import { resolveScopedTerms } from '../src/scopes.mjs';

const term = (id, name, note = '', color = null) => ({
  id,
  name,
  note,
  color,
  version: 1,
  order: 0,
});

function userMessage(text) {
  return {
    id: `user-${text}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  };
}

function fakeAgent(initialTerms) {
  const handlers = {};
  const state = { terms: initialTerms, messages: [], appended: [] };
  const session = {
    deriveMessages: () => state.messages,
    append(_type, message) {
      state.appended.push(message);
      state.messages = [...state.messages, message];
    },
  };
  const ctx = {
    on(name, handler) {
      handlers[name] = handler;
      return () => {
        delete handlers[name];
      };
    },
    systemPrompt: {
      variable() {
        return () => {};
      },
      context() {
        return () => {};
      },
    },
  };
  return { agent: { ctx, session }, handlers, state };
}

async function preStep(handlers, text, turn = 1) {
  const input = { turn, messages: [userMessage(text)], signal: undefined };
  return handlers['agent/pre-step'](input, async () => ({ kind: 'enter', messages: [] }));
}

test('首次命中的术语随消息批次进入模型上下文', async () => {
  const { agent, handlers, state } = fakeAgent([term('g1', '灯塔', '全局备注')]);
  const gate = installContextGate(agent, () => state.terms);
  const decision = await preStep(handlers, '灯塔计划开始了');
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 1);
  assert.deepEqual(decision.messages[0].source, { kind: 'session-terms' });
  assert.equal(decision.messages[0].content[0].text, '灯塔: 全局备注');
  await gate.dispose();
});

test('同名会话覆盖生效时重新提供更高层的备注', async () => {
  const globalTerm = term('g1', 'Foo', 'global note');
  const sessionTerm = term('s1', 'Foo', 'session note');
  const { agent, handlers, state } = fakeAgent([globalTerm]);
  const gate = installContextGate(agent, () => state.terms);
  await preStep(handlers, 'Foo');
  // The lower entry is already in the transcript, but the effective term has
  // different content.
  state.messages = [
    {
      id: 'provided',
      role: 'user',
      source: { kind: 'session-terms' },
      content: [{ type: 'text', text: 'Foo: global note' }],
    },
  ];
  state.terms = [sessionTerm];
  const decision = await preStep(handlers, 'Foo', 2);
  assert.equal(decision.messages.length, 1);
  assert.deepEqual(decision.messages[0].source, { kind: 'session-terms' });
  assert.equal(decision.messages[0].content[0].text, 'Foo: session note');
  await gate.dispose();
});

test('删除高层后底层恢复生效并重新提供', async () => {
  const sessionTerm = term('s1', 'Bar', 'session note');
  const { agent, handlers, state } = fakeAgent([sessionTerm]);
  const gate = installContextGate(agent, () => state.terms);
  await preStep(handlers, 'Bar');
  state.messages = [
    {
      id: 'provided',
      role: 'user',
      source: { kind: 'session-terms' },
      content: [{ type: 'text', text: 'Bar: session note' }],
    },
  ];
  state.terms = resolveScopedTerms({
    sessionTerms: [],
    globalTerms: [term('g1', 'Bar', 'global note')],
  }).effective.map((entry) => entry.term);
  const decision = await preStep(handlers, 'Bar', 2);
  assert.equal(decision.messages.length, 1);
  assert.deepEqual(decision.messages[0].source, { kind: 'session-terms' });
  assert.equal(decision.messages[0].content[0].text, 'Bar: global note');
  await gate.dispose();
});

test('写入工具返回值参与上下文去重，不再重复注入', async () => {
  const { agent, handlers, state } = fakeAgent([term('g1', 'Foo', 'note')]);
  const gate = installContextGate(agent, () => state.terms);
  state.messages = [
    {
      id: 'call',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call-1', name: 'session_terms_create', arguments: {} }],
    },
    {
      id: 'result',
      role: 'tool',
      toolCallId: 'call-1',
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            id: 'g1',
            name: 'Foo',
            note: 'note',
            scope: 'global',
            color: null,
          }),
        },
      ],
    },
  ];
  const decision = await preStep(handlers, 'Foo');
  assert.equal(decision.messages.length, 0);
  await gate.dispose();
});

test('查询结果仍按标识去重，备注更新后重新提供', async () => {
  const { agent, handlers, state } = fakeAgent([term('g1', 'Foo', 'old')]);
  const gate = installContextGate(agent, () => state.terms);
  state.messages = [
    {
      id: 'call',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call-1', name: 'session_terms_lookup', arguments: {} }],
    },
    {
      id: 'result',
      role: 'tool',
      toolCallId: 'call-1',
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ id: 'g1', name: 'Foo', note: 'old' }) }],
    },
  ];
  assert.equal((await preStep(handlers, 'Foo')).messages.length, 0);
  state.terms = [term('g1', 'Foo', 'new')];
  const decision = await preStep(handlers, 'Foo', 3);
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].content[0].text, 'Foo: new');
  await gate.dispose();
});

test('含冒号前缀的词条互不误判去重，且备注改回旧值仍会重新提供', async () => {
  const shortTerm = term('t1', 'foo', 'bar: baz');
  const longTerm = term('t2', 'foo: bar', 'other');
  const { agent, handlers, state } = fakeAgent([shortTerm, longTerm]);
  const gate = installContextGate(agent, () => state.terms);
  state.messages = [
    {
      id: 'p1',
      role: 'user',
      source: { kind: 'session-terms' },
      content: [{ type: 'text', text: 'foo: bar: baz' }],
    },
    {
      id: 'p2',
      role: 'user',
      source: { kind: 'session-terms' },
      content: [{ type: 'text', text: 'foo: bar: other' }],
    },
  ];
  // Updating shortTerm and then reverting it must still re-inject even when longTerm exists.
  state.terms = [term('t1', 'foo', 'updated'), longTerm];
  const d1 = await preStep(handlers, 'foo', 2);
  assert.equal(d1.messages.length, 1);
  assert.equal(d1.messages[0].content[0].text, 'foo: updated');
  state.messages.push(d1.messages[0]);

  state.terms = [shortTerm, longTerm];
  const d2 = await preStep(handlers, 'foo', 3);
  assert.equal(d2.messages.length, 1);
  assert.equal(d2.messages[0].content[0].text, 'foo: bar: baz');
  await gate.dispose();
});

test('简要文字行与截断后的预览行都参与上下文去重', async () => {
  const longNote = `第一行\n第二行 ${'x'.repeat(500)}`;
  const { agent, handlers, state } = fakeAgent([term('g1', 'Foo', longNote)]);
  const gate = installContextGate(agent, () => state.terms);
  state.messages = [
    {
      id: 'call',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call-1', name: 'session_terms_lookup', arguments: {} }],
    },
    {
      id: 'result',
      role: 'tool',
      toolCallId: 'call-1',
      isError: false,
      // A brief listing flattened the note and cut it, exactly as lookup emits it.
      content: [
        {
          type: 'text',
          text: `Foo: ${longNote.replace(/\s*\r?\n\s*/g, ' / ').slice(0, 400)}…`,
        },
      ],
    },
  ];
  assert.equal((await preStep(handlers, 'Foo')).messages.length, 0);
  await gate.dispose();
});

test('多行文字块中任意一行命中即算已提供', async () => {
  const { agent, handlers, state } = fakeAgent([term('g1', 'Foo', 'note')]);
  const gate = installContextGate(agent, () => state.terms);
  state.messages = [
    {
      id: 'call',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'call-1', name: 'session_terms_lookup', arguments: {} }],
    },
    {
      id: 'result',
      role: 'tool',
      toolCallId: 'call-1',
      isError: false,
      content: [{ type: 'text', text: 'Bar: other\nFoo: note' }],
    },
  ];
  assert.equal((await preStep(handlers, 'Foo')).messages.length, 0);
  await gate.dispose();
});
