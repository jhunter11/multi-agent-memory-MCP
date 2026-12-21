/**
 * Finds earlier events of tasks in the shared operator queue.
 *
 * The queue is an append-only event history inside `entries`. The desktop app
 * projects it into current tasks. This file repeats that projection, so recall
 * and the app agree on which event is current. It never writes.
 *
 * It fails open. An event stays visible unless the projection applied it and a
 * later applied event of the same task replaced it.
 */
export const QUEUE_SCOPE = 'operator/queue';
const QUEUE_SCHEMA = 'global-memory-queue/v1';
const STATES = new Set(['pending', 'scheduled', 'completed', 'disregarded']);
const IDENTITY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/;
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const KEYS = new Set(
  'schema taskId eventId previousEventId title project details status scheduledFor actor source note occurredAt dueDate'.split(
    ' '
  )
);
const STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
/** The characters .NET trims. JavaScript trims a slightly different set. */
const SPACE = /[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

/** Two loops, because a trimming pattern is quadratic on long inner whitespace. */
function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE.test(text[start]!)) start++;
  while (end > start && SPACE.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

export interface QueueRow {
  id: string;
  body: string;
  created_at: string;
}
interface QueueEvent {
  entryId: string;
  taskId: string;
  eventId: string;
  previous: string;
  signature: string;
}

const realDate = (year: number, month: number, day: number): boolean => {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
};

/** The trimmed text of a field, or null when the desktop app would reject it. */
function field(
  data: Record<string, unknown>,
  key: string,
  maximum: number,
  optional = false
): string | null {
  const raw = data[key] ?? '';
  if (typeof raw !== 'string') return null;
  const value = trim(raw);
  if ((!optional && !value) || value.length > maximum || value.includes('\0')) return null;
  return value;
}
/** One spelling for each accepted timestamp, so two receipts of one event compare equal. */
function timestamp(data: Record<string, unknown>, key: string, optional = false): string | null {
  const value = field(data, key, 48, optional);
  if (!value) return value;
  const m = TIMESTAMP.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m[1]!.split(/[-T:]/).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number
  ];
  if (!realDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  const offset = Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
  if (Number(m[5] ?? 0) > 59 || offset > 14 * 60) return null;
  // The app also rejects a time whose UTC value leaves the years 1 to 9999.
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute - (m[3] === '-' ? -offset : offset), second);
  if (utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) return null;
  const zone = offset ? `${m[3]}${m[4]}:${m[5]}` : '+00:00';
  return `${m[1]}.${(m[2] ?? '').padEnd(7, '0')}${zone}`;
}

/**
 * Reads a body only if this reader and the app's must agree on it: one flat
 * object with known keys, and only text or null values. Otherwise it returns
 * null, because the app may accept what JSON.parse rejects, or the reverse.
 */
function readPlain(body: string): Record<string, unknown> | null {
  if (body.includes('\\/Date(')) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!/^\s*\{(?:null|[\s:,])*\}\s*$/.test(body.replace(STRING, ''))) return null;
    const data = value as Record<string, unknown>;
    return Object.keys(data).every((key) => KEYS.has(key)) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Every identifier-like word in a body, with escaped characters decoded. The
 * app also accepts spaces or trailing NULs among the four characters after \u.
 */
const words = (body: string): string[] =>
  body
    .replace(/\\(?:u([0-9a-fA-F\0\t-\r ]{4})|[^])/g, (_, code?: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : ' '
    )
    .match(/[a-zA-Z0-9_.:-]+/g) ?? [];

/** Accepts the events the desktop app accepts. Rejected events return null. */
function parseEvent(row: QueueRow, data: Record<string, unknown>): QueueEvent | null {
  if (data['schema'] !== QUEUE_SCHEMA) return null;
  const status = field(data, 'status', 20);
  const scheduled = timestamp(data, 'scheduledFor', true);
  const due = field(data, 'dueDate', 10, true);
  if (!status || !STATES.has(status) || scheduled === null || due === null) return null;
  if (due) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
    if (!m || !realDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null;
  }
  if ((status === 'scheduled') !== Boolean(scheduled || due)) return null;
  const taskId = field(data, 'taskId', 100);
  const eventId = field(data, 'eventId', 100);
  const previous = field(data, 'previousEventId', 100, true);
  if (!taskId || !eventId || previous === null || previous === eventId) return null;
  if (![taskId, eventId, previous || 'none'].every((id) => IDENTITY.test(id))) return null;
  const rest = [
    field(data, 'title', 1024),
    field(data, 'project', 100),
    field(data, 'actor', 160),
    field(data, 'source', 2000),
    timestamp(data, 'occurredAt'),
    field(data, 'details', 16_000, true),
    field(data, 'note', 2000, true)
  ];
  if (rest.includes(null)) return null;
  const signature = JSON.stringify([taskId, eventId, previous, status, scheduled, due, ...rest]);
  return { entryId: row.id, taskId, eventId, previous, signature };
}

const byReceipt = (a: QueueRow, b: QueueRow): number =>
  a.created_at < b.created_at
    ? -1
    : a.created_at > b.created_at
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/** Entry IDs of applied task events that a later applied event replaced. */
export function outdatedQueueEvents(rows: readonly QueueRow[]): Set<string> {
  const seen = new Map<string, QueueEvent>();
  const uncertain = new Set<string>();
  const repeats: { entryId: string; first: QueueEvent }[] = [];
  const tasks = new Map<string, QueueEvent[]>();
  for (const row of [...rows].sort(byReceipt)) {
    // The app needs an object, so it never applies any other text.
    if (!trim(row.body).startsWith('{')) continue;
    const data = readPlain(row.body);
    if (!data) {
      for (const word of words(row.body)) uncertain.add(word);
      continue;
    }
    const event = parseEvent(row, data);
    if (!event) continue;
    const first = seen.get(event.eventId);
    if (first) {
      // Only the first receipt counts. A repeat with other content is a conflict: keep it visible.
      if (first.signature === event.signature) repeats.push({ entryId: event.entryId, first });
      continue;
    }
    seen.set(event.eventId, event);
    const events = tasks.get(event.taskId) ?? [];
    events.push(event);
    tasks.set(event.taskId, events);
  }
  const outdated = new Set<string>();
  for (const [taskId, events] of tasks) {
    // An uncertain event may be the current one, or may have claimed an event ID first.
    if (uncertain.has(taskId) || events.some((event) => uncertain.has(event.eventId))) continue;
    // Repeated passes match the app when clocks disagree with the event links.
    let pending = events;
    let head: QueueEvent | undefined;
    for (let progress = true; progress;) {
      progress = false;
      const waiting: QueueEvent[] = [];
      for (const event of pending) {
        if (event.previous === (head?.eventId ?? '')) {
          if (head) outdated.add(head.entryId);
          head = event;
          progress = true;
        } else waiting.push(event);
      }
      pending = waiting;
    }
  }
  for (const { entryId, first } of repeats) if (outdated.has(first.entryId)) outdated.add(entryId);
  return outdated;
}
