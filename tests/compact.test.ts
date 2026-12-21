import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool, createToolContext } from '../src/mcp/tools.ts';
import { createStore } from '../src/store/index.ts';

const parse = (r: Awaited<ReturnType<typeof callTool>>) => {
  assert.notEqual(r.isError, true, r.content[0]?.text);
  assert.equal(r.structuredContent, undefined, 'compact responses must not duplicate payloads');
  const p = JSON.parse(r.content[0]!.text);
  assert.equal(p.usedBytes, Buffer.byteLength(r.content[0]!.text));
  return p;
};
const write = (s: ReturnType<typeof createStore>, body: string, title = 'violet retry contract') =>
  s.write({ kind: 'decision', scope: 'tests', title, body, source: 'synthetic fixture' });

test('compact recall discovers oversized entries, bounds Unicode JSON and retains conflict flags', async () => {
  const s = createStore(':memory:');
  try {
    const e = write(s, 'Violet retry contract. '.repeat(400) + 'Never retry after cancellation.');
    const other = write(s, 'Retry only before expiry.', 'violet older contract');
    s.relate(e.id, other.id, 'contradicts');
    const c = createToolContext(s);
    for (const budgetBytes of [512, 1024, 2000, 4000]) {
      const p = parse(
        await callTool('memory_recall', c, {
          task: 'violet retry contract',
          entryScope: 'tests',
          strategy: 'lexical',
          budgetBytes
        })
      );
      assert.ok(p.usedBytes <= budgetBytes);
      if (budgetBytes >= 1024) {
        const hit = p.hits.find((h: { id: string }) => h.id === e.id);
        assert.ok(hit, 'long bodies must not disappear before preview packing');
        assert.equal(hit.truncated, true);
        assert.equal(hit.hasConflicts, true);
      }
    }
    const empty = parse(
      await callTool('memory_recall', c, {
        task: 'zzzzunmatched',
        entryScope: 'tests',
        strategy: 'lexical'
      })
    );
    assert.deepEqual(empty.hits, []);
    const full = await callTool('memory_recall', c, {
      task: 'violet retry',
      entryScope: 'tests',
      view: 'full'
    });
    assert.equal(JSON.parse(full.content[0]!.text).schema, 'agent-evidence/v2');
  } finally {
    s.close();
  }
});

test('detail pages reconstruct exact Unicode text and reject stale or invalid cursors', async () => {
  const s = createStore(':memory:');
  try {
    const body = '🧪中文\\"\n'.repeat(700) + 'Exception: never retry after cancellation.';
    const e = write(s, body);
    const c = createToolContext(s);
    let offset = 0,
      actual = '',
      bodySha256: string | undefined;
    do {
      const p = parse(
        await callTool('memory_read', c, { id: e.id, offset, bodySha256, budgetBytes: 1024 })
      );
      assert.ok(p.usedBytes <= 1024);
      assert.equal(p.source, 'synthetic fixture');
      actual += p.body;
      bodySha256 = p.bodySha256;
      if (p.nextOffset === null) break;
      assert.ok(p.nextOffset > offset);
      offset = p.nextOffset;
    } while (true);
    assert.equal(actual, body);
    for (const args of [
      { offset: body.length + 1 },
      { offset: 1 },
      { bodySha256: '0'.repeat(64) }
    ]) {
      assert.equal((await callTool('memory_read', c, { id: e.id, ...args })).isError, true);
    }
    const newer = s.write({
      kind: 'decision',
      scope: 'tests',
      title: 'violet replacement',
      body: 'New rule.',
      source: 'fixture',
      supersedes: e.id
    });
    const old = parse(await callTool('memory_read', c, { id: e.id }));
    assert.equal(old.supersededBy, newer.id);
    const p = parse(
      await callTool('memory_recall', c, {
        task: 'violet',
        entryScope: 'tests',
        strategy: 'lexical'
      })
    );
    assert.ok(p.hits.every((h: { id: string }) => h.id !== e.id));
  } finally {
    s.close();
  }
});

test('title-only previews and hit limits remain explicit', async () => {
  const s = createStore(':memory:');
  try {
    for (let i = 0; i < 8; i++) write(s, 'Violet required details ' + i);
    const p = parse(
      await callTool('memory_recall', createToolContext(s), {
        task: 'violet',
        entryScope: 'tests',
        limit: 2,
        previewChars: 0
      })
    );
    assert.equal(p.hits.length, 2);
    assert.ok(p.omitted >= 6);
    assert.ok(
      p.hits.every((h: { preview: string; truncated: boolean }) => h.preview === '' && h.truncated)
    );
  } finally {
    s.close();
  }
});

test('lexical recall skips vectors and small detail budgets fail explicitly', async () => {
  const s = createStore(':memory:');
  try {
    s.vectors.recall = async () => {
      throw new Error('Embedding path must not run');
    };
    const e = write(s, 'Violet rule.');
    const packet = await s.recallMeta({ task: 'violet', entryScope: 'tests', strategy: 'lexical' });
    assert.equal(packet.vectorStatus, 'disabled: lexical strategy');
    assert.equal(packet.hits[0]?.entry.id, e.id);
    const context = createToolContext(s);
    assert.equal(
      (await callTool('memory_read', context, { id: 'mem_' + '0'.repeat(26) })).isError,
      true
    );
    const large = s.write({
      kind: 'fact',
      scope: 'tests',
      title: 'Large provenance',
      body: 'Body',
      source: '界'.repeat(500)
    });
    assert.equal(
      (await callTool('memory_read', context, { id: large.id, budgetBytes: 1024 })).isError,
      true
    );
  } finally {
    s.close();
  }
});
