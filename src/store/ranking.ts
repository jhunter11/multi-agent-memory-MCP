import type { Edge } from '../contracts.js';

/** The columns that ranking needs. Bodies are read later, for the best records only. */
export interface RankRecord {
  id: string;
  scope: string;
  trust: number;
  createdAt: string;
  updatedAt: string;
  supersededBy: string | null;
}
export interface RankedHit {
  id: string;
  score: number;
  via: string[];
  path: string[];
  pathTrust: number;
  /** The score of a reranker that can also tell a fit from a near miss. */
  relevance?: number;
}
/** One pass of a reranker over the best records so far. */
export interface Stage {
  depth: number;
  /** How much the scores of this pass count against the order before it, from 0 to 1. */
  weight: number;
  /** The scores also compare records of different queries. */
  absolute?: boolean | undefined;
  /** Reads the query with these records, or with the first of them. Null keeps the order. */
  read(ids: string[]): Promise<ReadonlyMap<string, number> | null>;
}
export interface RankInput {
  records: readonly RankRecord[];
  links: ReadonlyMap<string, Edge[]>;
  terms: readonly string[];
  /** Word match of each record, 0 to 1. */
  lexical: ReadonlyMap<string, number>;
  /** Best passage similarity of each record. Absent when no model is available. */
  dense?: ReadonlyMap<string, number> | undefined;
  /** Rerankers in order, each on fewer records than the one before. */
  stages?: readonly Stage[] | undefined;
  /** Where the reader stands. It raises near records and excludes nothing. */
  scope: string | null;
  now: number;
  maxHops: number;
  graphDecay: number;
  includeSuperseded: boolean;
  /** These never seed, relay or fill a result. The caller decides what they are. */
  hidden?: ReadonlySet<string>;
  /** Drops records from the result, after replaced text has passed on. */
  allow?: (record: RankRecord) => boolean;
  /** Keeps only records that match a query word. */
  wordsOnly?: boolean;
}

/*
 * The weights below come from tuning questions. A separate set of test
 * questions measured the result. See docs/benchmark.md before you change one.
 * On real questions the recency boost helped a little, and the scope boost
 * made no difference that the test could show.
 */

/** How much of a replaced entry's text match counts for its current replacement. */
const REPLACED_EVIDENCE = 0.95;
const SCOPE_BOOST = 0.1;
const RECENCY_BOOST = 0.15;
const RECENCY_HALF_LIFE_DAYS = 30;
export const RESULT_LIMIT = 200;

/**
 * Trust moves every result, but it cannot replace relevance. A rating above the
 * default raises a score by up to 10%. Unhelpful ratings lower it by up to 40%.
 *
 * An earlier version multiplied similarity by up to 4x. Most trust values are
 * defaults, so a default-trust answer lost its place to trusted, unrelated text.
 */
export const trustFactor = (trust: number): number => 1 + (trust < 0.5 ? 0.8 : 0.2) * (trust - 0.5);

/** Trust along a graph path is stricter, so a doubtful record cannot relay much. */
const relayTrust = (trust: number): number => 0.25 + 0.75 * trust;

export function scopeCloseness(from: string | null, scope: string): number {
  if (from === null) return 0;
  if (scope === from || scope.startsWith(from + '/')) return 1;
  return scope.split('/', 1)[0] === from.split('/', 1)[0] ? 0.5 : 0;
}

/** Follows `supersededBy` to the current record. Null when the chain is broken. */
export function currentRecord<T extends { id: string; supersededBy: string | null }>(
  byId: ReadonlyMap<string, T>,
  record: T
): string | null {
  const seen = new Set<string>();
  let at: T | undefined = record;
  while (at?.supersededBy) {
    if (seen.has(at.id)) return null;
    seen.add(at.id);
    at = byId.get(at.supersededBy);
  }
  return at?.id ?? null;
}

interface Evidence {
  lexical: number;
  dense: number | undefined;
  inherited: boolean;
}

/** Spreads similarity from 0 at a typical record to 1 at the best record. */
function spread(evidence: Iterable<Evidence>): (dense: number) => number {
  const values = [...evidence].flatMap((e) => (e.dense === undefined ? [] : [e.dense]));
  values.sort((a, b) => a - b);
  const high = values.at(-1) ?? 0;
  // A median says nothing in a tiny store.
  const low = values.length < 8 ? 0 : values[values.length >> 1]!;
  return (dense) => (high > low ? Math.max(0, (dense - low) / (high - low)) : 0);
}

export async function rank(input: RankInput): Promise<RankedHit[]> {
  if (!input.terms.length) return [];
  const { hidden = new Set<string>(), lexical, dense } = input;
  const byId = new Map(input.records.map((r) => [r.id, r]));
  const evidence = new Map<string, Evidence>();
  const replaced: [string, RankRecord][] = [];
  for (const record of input.records) {
    if (hidden.has(record.id)) continue;
    const current =
      record.supersededBy && !input.includeSuperseded ? currentRecord(byId, record) : record.id;
    if (current === null || hidden.has(current)) continue;
    if (current !== record.id) replaced.push([current, record]);
    else
      evidence.set(record.id, {
        lexical: lexical.get(record.id) ?? 0,
        dense: dense?.get(record.id),
        inherited: false
      });
  }
  const direct = [...evidence.values()].filter((e) => e.lexical > 0).length;
  // Old wording leads to the current record.
  for (const [current, record] of replaced) {
    const own = evidence.get(current);
    if (!own) continue;
    const words = REPLACED_EVIDENCE * (lexical.get(record.id) ?? 0);
    const meaning = REPLACED_EVIDENCE * (dense?.get(record.id) ?? 0);
    if (words > own.lexical) [own.lexical, own.inherited] = [words, true];
    if (own.dense !== undefined && meaning > own.dense)
      [own.dense, own.inherited] = [meaning, true];
  }

  // One rare identifier, such as a ticket number: the literal match decides.
  const matches = direct || [...evidence.values()].filter((e) => e.lexical > 0).length;
  const identifier =
    input.terms.length === 1 && /\d/u.test(input.terms[0]!) && matches > 0 && matches <= 8;
  const useDense = dense !== undefined && !identifier;
  const scale = spread(useDense ? evidence.values() : []);
  const weight = (record: RankRecord): number => {
    const days = Math.floor(Math.max(0, input.now - Date.parse(record.createdAt)) / 86_400_000);
    // A date that does not parse counts as old.
    const recency = Number.isNaN(days) ? 0 : 0.5 ** (days / RECENCY_HALF_LIFE_DAYS);
    return (
      trustFactor(record.trust) *
      (1 + SCOPE_BOOST * scopeCloseness(input.scope, record.scope)) *
      (1 + RECENCY_BOOST * recency)
    );
  };
  const order = (hits: RankedHit[]): RankedHit[] =>
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        byId.get(b.id)!.updatedAt.localeCompare(byId.get(a.id)!.updatedAt) ||
        a.id.localeCompare(b.id)
    );

  let ranked: RankedHit[] = [];
  for (const [id, e] of evidence) {
    const record = byId.get(id)!;
    if (input.wordsOnly && e.lexical === 0) continue;
    if (input.allow && !input.allow(record)) continue;
    const meaning = useDense && e.dense !== undefined ? scale(e.dense) : undefined;
    // A record that has no vector yet is judged by its words alone.
    const match = meaning === undefined ? e.lexical : 0.5 * meaning + 0.5 * e.lexical;
    if (match <= 0) continue;
    const via = [...(e.lexical > 0 ? ['fts5'] : []), ...(meaning ? ['dense'] : [])];
    if (e.inherited) via.push('replaced-text');
    ranked.push({ id, score: match * weight(record), via, path: [id], pathTrust: record.trust });
  }
  order(ranked);

  for (const stage of identifier || ranked.length < 2 ? [] : (input.stages ?? [])) {
    const top = ranked.slice(0, stage.depth);
    const scores = await stage.read(top.map((h) => h.id));
    if (!scores?.size) continue;
    const low = Math.min(...scores.values());
    const span = Math.max(...scores.values()) - low || 1;
    const read = top.filter((h) => scores.has(h.id));
    for (const hit of read) {
      const share = (scores.get(hit.id)! - low) / span;
      const both =
        stage.weight * share * weight(byId.get(hit.id)!) + (1 - stage.weight) * hit.score;
      if (stage.absolute) hit.relevance = scores.get(hit.id)!;
      // A reranker reads only the current text, which can miss the old wording that matched.
      hit.score = hit.via.includes('replaced-text') ? Math.max(both, hit.score) : both;
      if (!hit.via.includes('rerank')) hit.via.push('rerank');
    }
    order(read);
    // Records that this pass did not read stay below the ones that it read.
    const rest = ranked.filter((h) => !scores.has(h.id));
    const ceiling = Math.min(1, read.at(-1)!.score / (rest[0]?.score || 1)) * 0.999;
    ranked = [...read, ...rest.map((h) => ({ ...h, score: h.score * ceiling }))];
  }
  const peak = ranked[0]?.score || 1;
  for (const hit of ranked) hit.score /= peak;
  return expand(input, byId, hidden, ranked, order).slice(0, RESULT_LIMIT);
}

/** Adds records that a link connects to the best hits. Conflicts pass on almost whole. */
function expand(
  input: RankInput,
  byId: ReadonlyMap<string, RankRecord>,
  hidden: ReadonlySet<string>,
  ranked: RankedHit[],
  order: (hits: RankedHit[]) => RankedHit[]
): RankedHit[] {
  if (input.maxHops === 0 || input.graphDecay === 0) return ranked;
  const { links } = input;
  const best = new Map(ranked.map((h) => [h.id, h]));
  let frontier = ranked.slice(0, 8);
  for (let hop = 0; hop < input.maxHops; hop++) {
    const next: RankedHit[] = [];
    for (const seed of frontier) {
      const edges = links.get(seed.id) ?? [];
      for (const edge of edges) {
        const id = edge.fromId === seed.id ? edge.toId : edge.fromId;
        const record = byId.get(id);
        if (!record || hidden.has(id) || seed.path.includes(id)) continue;
        if (record.supersededBy && !input.includeSuperseded) continue;
        const conflict = edge.kind === 'contradicts' || edge.kind === 'supersedes';
        const pathTrust = Math.min(seed.pathTrust, record.trust);
        const score =
          (seed.score * (conflict ? 0.9 : input.graphDecay) * relayTrust(pathTrust)) /
          relayTrust(seed.pathTrust) /
          (conflict ? 1 : Math.sqrt(Math.max(1, edges.length / 5)));
        if (score <= (best.get(id)?.score ?? 0)) continue;
        const via = [`graph:${edge.kind}`];
        const hit = { id, score, via, path: [...seed.path, id], pathTrust };
        best.set(id, hit);
        next.push(hit);
      }
    }
    frontier = order(next).slice(0, 12);
  }
  return order([...best.values()]);
}

export function adjacency(edges: readonly Edge[]): Map<string, Edge[]> {
  const links = new Map<string, Edge[]>();
  for (const edge of edges)
    for (const id of [edge.fromId, edge.toId]) {
      const list = links.get(id);
      if (list) list.push(edge);
      else links.set(id, [edge]);
    }
  return links;
}
