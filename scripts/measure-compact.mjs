import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createStore } from '../dist/store/index.js';
import { callTool, createToolContext } from '../dist/mcp/tools.js';

const output = resolve(process.argv[2] ?? 'evaluations/compact');
const store = createStore(':memory:');
try {
  for (const [title, rule] of [
    ['Idempotency', 'Reuse the operation key only for retries of the same operation.'],
    ['Pagination', 'The next cursor is opaque. Do not interpret or increment it.'],
    ['Cancellation', 'After cancellation, do not retry the request.']
  ])
    store.write({
      kind: 'decision',
      scope: 'fixture',
      title: 'Project API ' + title,
      body: rule + '\n' + 'Project API rationale and examples for this rule. '.repeat(60),
      source: 'synthetic fixture, not operator memory'
    });
  const context = createToolContext(store);
  const args = { task: 'Project API', entryScope: 'fixture', strategy: 'lexical', limit: 3 };
  const full = await callTool('memory_recall', context, { ...args, view: 'full' });
  const compact = await callTool('memory_recall', context, args);
  const brief = JSON.parse(compact.content[0].text);
  const expanded = await callTool('memory_read', context, {
    id: brief.hits[0].id,
    budgetBytes: 8000
  });
  for (const result of [full, compact, expanded])
    if (result.isError) throw Error(result.content[0].text);
  const texts = {
    full: full.content[0].text,
    compact: compact.content[0].text,
    detail: expanded.content[0].text
  };
  const report = {
    fixture: 'three synthetic project API records',
    metric: 'UTF-8 response text bytes, not model tokens',
    full: Buffer.byteLength(texts.full),
    compact: Buffer.byteLength(texts.compact),
    compactPlusOneDetail: Buffer.byteLength(texts.compact + texts.detail),
    sameIds:
      JSON.parse(texts.full)
        .hits.map((h) => h.entry.id)
        .sort()
        .join() ===
      brief.hits
        .map((h) => h.id)
        .sort()
        .join(),
    detailComplete: JSON.parse(texts.detail).nextOffset === null
  };
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'response-texts.json'), JSON.stringify(texts, null, 2));
  await writeFile(resolve(output, 'bytes.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  store.close();
}
