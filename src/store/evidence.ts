import type { Edge, Entry } from '../contracts.js';
import type { RankedHit } from './ranking.js';
import { digest, jsonBytes } from './text.js';

export interface EvidenceHit {
  entry: Entry;
  score: number;
  origin: string;
  hop: number;
  path: string[];
  why: string;
  trustBasis: string;
  bodySha256: string;
  edges: Edge[];
  otherEdgeCount: number;
}
export interface MetaPacket {
  schema: 'agent-evidence/v2';
  authority: 'retrieved-data-only';
  answerStatus: 'unverified';
  actionsAuthorized: false;
  trustPolicy: 'uncalibrated-rating';
  missingSupport: 'unknown';
  strategy: string;
  vectorStatus: string;
  maxHops: number;
  graphDecay: number;
  usedBytes: number;
  omittedForBudget: number;
  hits: EvidenceHit[];
}

/** The full evidence packet: whole records with their links, inside a byte budget. */
export function evidencePacket(
  q: { strategy: string; maxHops: number; graphDecay: number; budgetBytes: number },
  hits: readonly RankedHit[],
  entries: ReadonlyMap<string, Entry>,
  links: ReadonlyMap<string, Edge[]>,
  vectorStatus: string
): MetaPacket {
  const p: MetaPacket = {
    schema: 'agent-evidence/v2',
    authority: 'retrieved-data-only',
    answerStatus: 'unverified',
    actionsAuthorized: false,
    trustPolicy: 'uncalibrated-rating',
    missingSupport: 'unknown',
    strategy: q.strategy,
    vectorStatus,
    maxHops: q.maxHops,
    graphDecay: q.graphDecay,
    usedBytes: 0,
    omittedForBudget: 0,
    hits: []
  };
  const measure = () => {
    p.usedBytes = 0;
    for (let i = 0; i < 5; i++) {
      const n = jsonBytes(p);
      if (n === p.usedBytes) break;
      p.usedBytes = n;
    }
    return p.usedBytes;
  };
  if (measure() > q.budgetBytes)
    throw new Error('budgetBytes is too small for the evidence envelope; use at least 1024.');
  for (const h of hits) {
    const entry = entries.get(h.id);
    if (!entry) continue;
    const allEdges = links.get(h.id) ?? [];
    const pathEdges = h.path.flatMap((id, i) =>
      i === 0
        ? []
        : (links.get(id) ?? []).filter(
            (e) =>
              (e.fromId === id && e.toId === h.path[i - 1]) ||
              (e.toId === id && e.fromId === h.path[i - 1])
          )
    );
    const edges = [
      ...new Set([
        ...allEdges.filter((e) => e.kind === 'contradicts' || e.kind === 'supersedes'),
        ...pathEdges
      ])
    ];
    p.hits.push({
      entry,
      score: Number(h.score.toFixed(6)),
      origin: h.path.length > 1 ? 'graph' : 'fusion',
      hop: h.path.length - 1,
      path: h.path,
      why: h.via.join('+'),
      trustBasis: entry.trust === 0.5 ? 'default-or-untracked' : 'stored-feedback-not-audited',
      bodySha256: digest(entry.body),
      edges,
      otherEdgeCount: allEdges.filter((e) => !edges.includes(e)).length
    });
    if (measure() > q.budgetBytes) {
      p.hits.pop();
      p.omittedForBudget++;
    }
  }
  // Changing the omission count may grow its decimal representation.
  while (measure() > q.budgetBytes && p.hits.length) {
    p.hits.pop();
    p.omittedForBudget++;
  }
  measure();
  return p;
}
