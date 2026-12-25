import { renderNotes, type Finding } from './compact.js';
import { trustFactor } from './ranking.js';
import type { SqliteMemoryStore } from './sqlite-store.js';
import { prefix, rareWords } from './text.js';

/** A message of a user, and the records that its agent has already seen. */
export interface NotesRequest {
  text: string;
  seen: readonly string[];
}
export interface Notes {
  /** The text for the agent. Empty when nothing fits well enough. */
  text: string;
  ids: string[];
}

/** The longest query that recall accepts. */
const QUERY_CHARS = 2_000;
/** The records that recall ranks highest, without the ones that the agent has seen. */
const CANDIDATES = 20;
/** A list that an agent reads in passing. More lines added no useful record in the tests. */
const MOST_NOTES = 3;
/**
 * The score that a note needs on the day it was written. Each doubling of its age costs
 * more, because most messages are about work that goes on right now.
 */
const ENOUGH = 4;
const AGE_COST = 0.55;
/** "Yes, do variant 4" finds records about any variant 4. Its subject is in the answer before. */
const LEAST_WORDS = 3;
const REPLY = new Set(
  "yes yeah yep ok okay no not go ahead continue proceed start stop pause resume try retry please thanks thank do it now keep going work next step sure done build run fix good great cool nice perfect want like need make let lets get got i'd i'm im id ill i'll it's that's don't dont".split(
    ' '
  )
);

/** How likely a record helps with a message. Undefined without a reranker that can tell. */
export function noteScore({ entry, relevance }: Finding, now: number): number | undefined {
  if (relevance === undefined) return undefined;
  const days = Math.max(0, now - Date.parse(entry.createdAt)) / 86_400_000;
  return relevance * trustFactor(entry.trust) - AGE_COST * Math.log2(1 + days);
}

/**
 * The records that are worth a line to an agent that did not ask.
 *
 * Recall always answers with its best records, also when none of them fits. Here a record
 * needs a high score by itself. The agent gets a line of each, not the text: it judges far
 * better than a small reranker what it needs, and a wrong line costs little.
 */
export async function findNotes(
  store: SqliteMemoryStore,
  { text, seen }: NotesRequest,
  now = Date.now()
): Promise<Notes> {
  const words = rareWords(text).filter((word) => !REPLY.has(word));
  if (words.length < LEAST_WORDS) return { text: '', ids: [] };
  const { hits, weights } = await store.messageFindings(
    prefix(text, QUERY_CHARS),
    new Set(seen),
    CANDIDATES
  );
  const best = hits
    .flatMap((hit) => {
      const score = noteScore(hit, now) ?? -Infinity;
      return score >= ENOUGH ? [{ hit, score }] : [];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MOST_NOTES)
    .map(({ hit }) => hit);
  return { text: renderNotes(best, weights), ids: best.map((hit) => hit.entry.id) };
}
