import { createHash } from 'node:crypto';

/** Text helpers that ranking, the passage index and the output formats share. */

export const digest = (s: string): string => createHash('sha256').update(s).digest('hex');
export const jsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

const stop = new Set(
  'a an and or of the to in on for with by at as is are was were be been it its this that these those from into if then than so do does did done can could should would will shall may might must have has had we you they he she i our your their when where which who whom what why how all any each few more most other some such only own same too very just also but while about after before between during through under over again earlier later current saved'.split(
    ' '
  )
);
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}_'-]*/gu;

export const allWords = (s: string): string[] => [...new Set(s.toLowerCase().match(WORD) ?? [])];

/** The distinct words that carry meaning, in order. */
export const rareWords = (s: string): string[] =>
  allWords(s).filter((w) => w.length > 1 && !stop.has(w));

/** The words to search for. A query of only common words keeps them. */
export function terms(s: string): string[] {
  const rare = rareWords(s);
  return rare.length ? rare : allWords(s);
}

const HIGH_SURROGATE = /[\uD800-\uDBFF]/;
export function prefix(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  if (end > 0 && end < text.length && HIGH_SURROGATE.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** One line of at most `limit` characters, with a mark when it is cut. */
export function clip(text: string, limit: number): string {
  const line = oneLine(text);
  return line.length <= limit ? line : `${prefix(line, limit)}... [cut]`;
}

/**
 * Marks lines of stored text that look like a result heading of this server,
 * so that a record cannot pass for another record.
 */
export const guard = (text: string): string =>
  text.replace(/^(?=\s*\[\s*\d+\s*\]\s*(?:\w+\s+)?(?:mem|queue)_)/gm, '> ');

/** A time to the minute, marked as UTC. Agents write several status records on one day. */
export const minute = (timestamp: string): string => timestamp.slice(0, 16).replace('T', ' ') + 'Z';

export type Span = readonly [start: number, end: number];

/** Change this when the cutter changes, so that stored vectors are rebuilt. */
export const PASSAGE_RULE = 'title+passage:800:v1';
const TARGET = 800;
const BREAKS = [/\n\s*\n/g, /\n/g, /[.!?]["')\]]?\s+/g, /",\s*"|;\s+|,\s+"/g, /,\s+/g, /\s+/g];

/**
 * Cuts a body into passages of about 800 characters, at the strongest break near
 * that length: a blank line, then a line, a sentence, a list item, a word.
 *
 * The embedding model reads 512 tokens and ignores the rest. One vector for a
 * whole record therefore missed the end of every long record. The passages cover
 * the body exactly, with no gap and no overlap.
 */
export function cutPassages(body: string): Span[] {
  const max = Math.round(TARGET * 1.4);
  const out: Span[] = [];
  let start = 0;
  while (start < body.length) {
    if (body.length - start <= max) {
      out.push([start, body.length]);
      break;
    }
    const window = body.slice(start, start + max);
    let cut = 0;
    for (const pattern of BREAKS) {
      for (const match of window.matchAll(pattern)) {
        const at = match.index + match[0].length;
        if (at >= TARGET * 0.5 && Math.abs(at - TARGET) < Math.abs(cut - TARGET)) cut = at;
      }
      if (cut) break;
    }
    if (!cut) cut = HIGH_SURROGATE.test(body[start + TARGET - 1]!) ? TARGET - 1 : TARGET;
    out.push([start, start + cut]);
    start += cut;
  }
  return out.length ? out : [[0, 0]];
}

/** A rough stem, so that "retries" in a query finds "retry" in a passage. */
const stem = (w: string): string => (w.length > 5 ? w.slice(0, Math.max(4, w.length - 2)) : w);

/** Weighted share of the query words that a text contains. */
export function coverage(text: string, weights: ReadonlyMap<string, number>): number {
  const found = new Set((text.toLowerCase().match(WORD) ?? []).map(stem));
  let score = 0;
  for (const [word, weight] of weights) if (found.has(stem(word))) score += weight;
  return score;
}

/** The part of a passage, about `size` characters long, that covers the query best. */
export function focus(
  body: string,
  [start, end]: Span,
  size: number,
  weights: ReadonlyMap<string, number>
): Span {
  if (end - start <= size * 1.15) return [start, end];
  const passage = body.slice(start, end);
  const starts = [0];
  for (const m of passage.matchAll(/[.!?]["')\]]?\s+|\n+|",\s*"|;\s+/g))
    starts.push(m.index + m[0].length);
  let best = 0;
  let top = -1;
  for (const at of starts) {
    const short = passage.length - at < size * 0.6 ? 0.5 : 0;
    const score = coverage(passage.slice(at, at + size), weights) - (0.01 * at) / size - short;
    if (score > top) [top, best] = [score, at];
  }
  return [start + best, start + best + prefix(passage.slice(best), size).length];
}
