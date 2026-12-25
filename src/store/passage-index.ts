import { existsSync, renameSync, statSync } from 'node:fs';
import DatabaseConstructor from 'better-sqlite3';
import { DIMENSIONS, type LocalModels, type Tokens } from './local-models.js';
import { cutPassages, digest, PASSAGE_RULE } from './text.js';

/** What the index needs to know to see that a record changed. */
export interface Stamped {
  id: string;
  stamp: string;
}
export interface PassageText {
  id: string;
  title: string;
  body: string;
}
interface StoredRow {
  id: string;
  stamp: string;
  hash: string;
  vectors: Buffer;
  /** Reranker tokens of each passage. Null until they are made. */
  tokens: Buffer | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passages (
  id      TEXT PRIMARY KEY,
  stamp   TEXT NOT NULL,
  hash    TEXT NOT NULL,
  vectors BLOB NOT NULL,
  tokens  BLOB
);`;
/** Another agent holds the write lock for milliseconds. A recall does not wait longer. */
const BUSY_MS = 1_000;

const pause = (ms: number): unknown =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function floats(blob: Buffer): Float32Array {
  return blob.byteOffset % 4 === 0
    ? new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
    : new Float32Array(new Uint8Array(blob).buffer);
}

const bytes = (values: Float32Array | Uint16Array): Buffer =>
  Buffer.from(values.buffer, values.byteOffset, values.byteLength);

export const textHash = ({ title, body }: PassageText): string => digest(title + '\n' + body);

/** The number of passages, the length of each, then all tokens. */
function joinTokens(passages: readonly Tokens[]): Buffer {
  return bytes(
    Uint16Array.from([
      passages.length,
      ...passages.map((p) => p.length),
      ...passages.flatMap((p) => [...p])
    ])
  );
}
function splitTokens(blob: Buffer): Tokens[] {
  const all = new Uint16Array(new Uint8Array(blob).buffer);
  let at = 1 + all[0]!;
  return Array.from({ length: all[0]! }, (_, i) => all.subarray(at, (at += all[1 + i]!)));
}

const isBusy = (error: unknown): boolean =>
  error instanceof DatabaseConstructor.SqliteError && /^SQLITE_BUSY/.test(error.code);
export const isDamage = (error: unknown): boolean =>
  error instanceof DatabaseConstructor.SqliteError &&
  (/^SQLITE_(?:CORRUPT|NOTADB)/.test(error.code) || /no such column/.test(error.message));

/** Keeps a damaged file for a person to look at. False while another process has it open. */
function setAside(path: string, file: number): boolean {
  try {
    // Another process can have put a new file here since this one looked.
    if (statSync(path).ino !== file) return true;
    for (const end of ['', '-wal', '-shm'])
      if (existsSync(path + end)) renameSync(path + end, `${path}.damaged.sqlite${end}`);
  } catch {
    return false;
  }
  process.stderr.write(`Passage index was damaged and starts again: ${path}\n`);
  return true;
}

/**
 * One vector for each passage of each record, in a file next to the database.
 *
 * Everything here is derived. A damaged file is set aside and built again. The
 * index is separate from the memory database, so a backup, an export or a schema
 * check of the memory never has to know about it.
 */
export class PassageIndex {
  readonly vectors = new Map<string, Float32Array>();
  private readonly stamps = new Map<string, { stamp: string; hash: string }>();
  private loaded = '';
  /** Damage that only a write met. Reading still works. */
  damaged = false;

  private constructor(
    private readonly path: string,
    private readonly db: DatabaseConstructor.Database,
    /** Names the model and the passage rule. Other vectors are not comparable. */
    private readonly key: string,
    private readonly models: LocalModels
  ) {}

  /** Opens and loads the index. It starts again empty when the file is damaged. */
  static open(path: string, models: LocalModels): PassageIndex {
    for (let attempt = 0; ; attempt++) {
      const file = existsSync(path) ? statSync(path).ino : 0;
      try {
        return PassageIndex.openFile(path, models);
      } catch (error) {
        if (!isDamage(error) || attempt === 20) throw error;
        // Agents that meet the same damage wait for the first one that can move the file.
        if (!setAside(path, file)) pause(50);
      }
    }
  }

  private static openFile(path: string, models: LocalModels): PassageIndex {
    const db = new DatabaseConstructor(path, { timeout: BUSY_MS });
    try {
      // The switch to WAL does not wait for a lock, so agents that start together can collide.
      for (let attempt = 0; attempt < 20; attempt++)
        try {
          db.pragma('journal_mode = WAL');
          break;
        } catch (error) {
          if (!isBusy(error)) throw error;
          pause(25);
        }
      db.pragma('synchronous = NORMAL');
      db.exec(DDL);
      // Version 0.3.0 made the table without tokens. It can still use the file.
      const isOld = () =>
        !db.prepare("SELECT 1 FROM pragma_table_info('passages') WHERE name = 'tokens'").get();
      if (isOld())
        db.transaction(() => {
          // Another agent can add the column first.
          if (isOld()) db.exec('ALTER TABLE passages ADD COLUMN tokens BLOB');
        }).immediate();
      const index = new PassageIndex(path, db, `${models.key}:${PASSAGE_RULE}`, models);
      if (models.readers.length)
        index.claim('tokens', models.vocabulary, 'UPDATE passages SET tokens = NULL');
      index.load();
      return index;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private stored(what: 'vectors' | 'tokens'): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(what);
    return (row as { value: string } | undefined)?.value;
  }

  /** A newer build can name another vocabulary while this process is open. */
  private ownsTokens(): boolean {
    return this.stored('tokens') === this.models.vocabulary;
  }

  /** Clears what another model made, and names this one. */
  private claim(what: 'vectors' | 'tokens', key: string, clear: string): void {
    if (this.stored(what) !== key)
      this.db
        .transaction(() => {
          if (this.stored(what) === key) return;
          this.db.exec(clear);
          this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(what, key);
        })
        .immediate();
  }

  /** Reads the stored vectors again if another process changed them, and says if it did. */
  load(): boolean {
    this.claim('vectors', this.key, 'DELETE FROM passages');
    // SQLite counts the commits of other connections. This one keeps its own maps current.
    const seen = String(this.db.pragma('data_version', { simple: true }));
    if (this.loaded === seen) return false;
    this.vectors.clear();
    this.stamps.clear();
    for (const row of this.db.prepare('SELECT id, stamp, hash, vectors FROM passages').iterate()) {
      const { id, stamp, hash, vectors } = row as StoredRow;
      if (vectors.byteLength === 0 || vectors.byteLength % (DIMENSIONS * 4)) continue;
      this.stamps.set(id, { stamp, hash });
      this.vectors.set(id, floats(vectors));
    }
    this.loaded = seen;
    return true;
  }

  /**
   * Embeds the records that changed, in the order given, until the time is up.
   * Returns how many it embedded and how many still have no vector.
   *
   * Feedback and links also change a record's stamp. The text hash finds those,
   * so only new text costs model time.
   */
  async sync(
    records: Iterable<Stamped>,
    read: (ids: string[]) => PassageText[],
    budgetMs: number
  ): Promise<{ embedded: number; pending: number }> {
    const deadline = performance.now() + budgetMs;
    const changed = new Map<string, string>();
    for (const { id, stamp } of records)
      if (this.stamps.get(id)?.stamp !== stamp) changed.set(id, stamp);
    if (!changed.size) return { embedded: 0, pending: 0 };

    const stale: (PassageText & { hash: string })[] = [];
    const moved: StoredRow[] = [];
    for (const text of read([...changed.keys()])) {
      const hash = textHash(text);
      const vectors = this.vectors.get(text.id);
      if (vectors && this.stamps.get(text.id)?.hash === hash)
        moved.push({
          id: text.id,
          stamp: changed.get(text.id)!,
          hash,
          vectors: bytes(vectors),
          tokens: null
        });
      else {
        this.vectors.delete(text.id);
        this.stamps.delete(text.id);
        stale.push({ ...text, hash });
      }
    }
    this.store(moved);

    let at = 0;
    while (at < stale.length && (at === 0 || performance.now() < deadline)) {
      const batch: { record: (typeof stale)[number]; first: number; count: number }[] = [];
      const texts: string[] = [];
      while (at < stale.length && texts.length < 32) {
        const record = stale[at++]!;
        const cuts = cutPassages(record.body);
        batch.push({ record, first: texts.length, count: cuts.length });
        for (const [a, b] of cuts) texts.push(record.title + '\n' + record.body.slice(a, b));
      }
      const made = await this.models.embed(texts);
      // Without a reranker there is nobody to read them, and maybe no vocabulary.
      const tokens = this.models.readers.length
        ? texts.map((text) => this.models.tokenize(text))
        : undefined;
      this.store(
        batch.map(({ record: { id, hash }, first, count }) => {
          const all = new Float32Array(count * DIMENSIONS);
          for (let i = 0; i < count; i++) all.set(made[first + i]!, i * DIMENSIONS);
          this.vectors.set(id, all);
          const own = tokens ? joinTokens(tokens.slice(first, first + count)) : null;
          return { id, stamp: changed.get(id)!, hash, vectors: bytes(all), tokens: own };
        })
      );
    }
    return { embedded: at, pending: stale.length - at };
  }

  /**
   * Saves rows. A file that does not accept them costs the next recall some
   * work, and this one nothing, because the vectors are also in memory.
   */
  private store(rows: readonly StoredRow[]): void {
    if (!rows.length) return;
    // Tokens of an unchanged text stay.
    const put = this.db.prepare(
      `INSERT INTO passages (id, stamp, hash, vectors, tokens)
       VALUES (@id, @stamp, @hash, @vectors, @tokens)
       ON CONFLICT (id) DO UPDATE SET
         tokens = CASE WHEN hash = excluded.hash THEN coalesce(excluded.tokens, tokens)
                       ELSE excluded.tokens END,
         stamp = excluded.stamp, hash = excluded.hash, vectors = excluded.vectors`
    );
    const write = () => {
      const own = this.ownsTokens();
      for (const row of rows) put.run(own ? row : { ...row, tokens: null });
    };
    if (this.save(write))
      for (const { id, stamp, hash } of rows) this.stamps.set(id, { stamp, hash });
  }

  /** Runs a write, unless another process moved the file to a new model. False if it failed. */
  private save(write: () => void): boolean {
    try {
      this.db.transaction(() => this.stored('vectors') === this.key && write()).immediate();
      return true;
    } catch (error) {
      if (!(error instanceof DatabaseConstructor.SqliteError)) throw error;
      this.damaged ||= isDamage(error);
      process.stderr.write(`The passage index was not saved: ${error.message} (${this.path})\n`);
      return false;
    }
  }

  /** The reranker tokens of every passage of these records. The first use makes and saves them. */
  tokens(ids: readonly string[], read: (ids: string[]) => PassageText[]): Map<string, Tokens[]> {
    const out = new Map<string, Tokens[]>();
    for (const { id, hash, tokens } of this.savedTokens(ids))
      // A row is older than the text of its record when nobody could save the new one.
      if (this.stamps.get(id)?.hash === hash) out.set(id, splitTokens(tokens));
    const missing = ids.filter((id) => !out.has(id));
    if (!missing.length) return out;
    const put = this.db.prepare('UPDATE passages SET tokens = ? WHERE id = ? AND hash = ?');
    const made: [Buffer, string, string][] = [];
    for (const text of read(missing)) {
      const passages = cutPassages(text.body).map((span) =>
        this.models.tokenize(text.title + '\n' + text.body.slice(...span))
      );
      out.set(text.id, passages);
      made.push([joinTokens(passages), text.id, textHash(text)]);
    }
    this.save(() => this.ownsTokens() && made.forEach((row) => put.run(...row)));
    return out;
  }

  private savedTokens(ids: readonly string[]): { id: string; hash: string; tokens: Buffer }[] {
    if (!this.ownsTokens()) return [];
    try {
      return this.db
        .prepare(
          `SELECT id, hash, tokens FROM passages
           WHERE id IN (SELECT value FROM json_each(?)) AND tokens IS NOT NULL`
        )
        .all(JSON.stringify(ids)) as { id: string; hash: string; tokens: Buffer }[];
    } catch (error) {
      if (!isDamage(error)) throw error;
      // This recall makes its tokens from the text. The next one starts a new index.
      this.damaged = true;
      return [];
    }
  }

  /** Records whose tokens nobody has made yet. */
  withoutTokens(): string[] {
    return this.db
      .prepare('SELECT id FROM passages WHERE tokens IS NULL')
      .pluck()
      .all() as string[];
  }

  /** Removes vectors of records that no longer exist. */
  prune(ids: ReadonlySet<string>): number {
    const saved = this.db.prepare('SELECT id FROM passages').pluck().all() as string[];
    const gone = saved.filter((id) => !ids.has(id));
    const remove = this.db.prepare('DELETE FROM passages WHERE id = ?');
    this.db.transaction(() => gone.forEach((id) => remove.run(id))).immediate();
    return gone.length;
  }

  /** How many records have a saved vector that this model can use. */
  saved(): number {
    if (this.stored('vectors') !== this.key) return 0;
    return this.db.prepare('SELECT count(*) FROM passages').pluck().get() as number;
  }

  /** Reads the whole file, because a recall only meets damage in its own records. */
  isSound(): boolean {
    return this.db.pragma('quick_check(1)', { simple: true }) === 'ok';
  }

  /** Closes the file. After damage, the next open starts a new one. */
  close(damaged = this.damaged): void {
    this.db.close();
    if (damaged) setAside(this.path, statSync(this.path).ino);
  }
}

/** Similarity of the query to each passage of one record. */
export function similarities(query: Float32Array, vectors: Float32Array): number[] {
  const out: number[] = [];
  for (let at = 0; at < vectors.length; at += DIMENSIONS) {
    // Four sums that do not wait for each other take half the time of one.
    let [a, b, c, d] = [0, 0, 0, 0];
    for (let k = 0; k < DIMENSIONS; k += 4) {
      a += query[k]! * vectors[at + k]!;
      b += query[k + 1]! * vectors[at + k + 1]!;
      c += query[k + 2]! * vectors[at + k + 2]!;
      d += query[k + 3]! * vectors[at + k + 3]!;
    }
    const sum = a + b + c + d;
    // A damaged vector matches nothing.
    out.push(Number.isFinite(sum) ? sum : -1);
  }
  return out;
}
