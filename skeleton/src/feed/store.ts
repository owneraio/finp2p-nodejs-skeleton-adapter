import { canonicalJson } from './json';
import { StampedItem } from './ingest';
import { DataItem } from './provider';

/** When rounds are due: every `intervalMs` from the last good one's start, sooner after a failure, `leaseMs` without a sign of life ending a round. */
export interface FeedSchedule {
  intervalMs: number;
  /** The wait after a failed round; doubled for each failed round in a row, up to the interval. */
  retryAfterMs: number;
  /** How long a running round holds its source without renewing; past it, the round counts as failed. */
  leaseMs: number;
}

export type FeedRoundState = 'running' | 'done' | 'failed';

export interface FeedRoundCounts {
  listed: number;
  changed: number;
  accepted: number;
  rejected: number;
}

export interface FeedRoundRecord extends FeedRoundCounts {
  id: number;
  state: FeedRoundState;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

/** A source's state, as the store keeps it. */
export interface FeedSourceStatus {
  source: string;
  lastRound?: FeedRoundRecord;
  /** Finished rounds in a row that failed. */
  consecutiveFailures: number;
  /** When the next round may start. */
  nextDueAt: string;
}

/** The round to run now, or how long until one may start. */
export type FeedClaim =
  | { claimed: true; roundId: number; since?: Date }
  | { claimed: false; retryInMs: number };

/** An item whose data differs from what the router last accepted for it, with the timestamp it was last sent with. */
export interface ChangedItem {
  item: DataItem;
  lastTimestamp?: number;
}

/**
 * Everything the publisher knows between rounds. Nothing it decides lives in
 * memory: a restart reads when each source is next due, and what was sent.
 */
export interface FeedStore {
  /**
   * Starts a round for the source if one is due and none is running, in one
   * step, so two processes cannot both start it. Its `since` is the start of
   * the last done round that left nothing rejected, so a source fetching
   * incrementally lists a rejected item again.
   */
  claim(source: string, schedule: FeedSchedule): Promise<FeedClaim>;
  /** How long until the source's next round may start: 0 when it is due. */
  dueIn(source: string, schedule: FeedSchedule): Promise<number>;
  /** Extends the round's lease. Throws when the round is no longer running (its lease ran out and it counted as failed). */
  renew(roundId: number, schedule: FeedSchedule): Promise<void>;
  finish(roundId: number, counts: FeedRoundCounts, error?: string): Promise<void>;
  /** Of these items (the very objects passed in), the ones whose data differs from what the router last accepted. */
  changed(source: string, items: DataItem[]): Promise<ChangedItem[]>;
  /** Keeps what the router accepted, as the data the next rounds diff against; only while the round holds its lease (throws otherwise), so a stale process cannot overwrite a newer round. */
  accepted(source: string, roundId: number, items: StampedItem[]): Promise<void>;
  status(source: string, schedule: FeedSchedule): Promise<FeedSourceStatus>;
}

/** Rounds kept per source: older ones go, except the last good one. */
export const FEED_ROUND_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface Finished { state: FeedRoundState; startedAt: Date; finishedAt?: Date }

/** Failed rounds in a row, newest first. */
export const consecutiveFailures = (finished: Finished[]): number => {
  const i = finished.findIndex((r) => r.state !== 'failed');
  return i === -1 ? finished.length : i;
};

/** When the next round is due, from the finished rounds newest first: now with none, after a backoff after failures, the interval after a good one. */
export function dueAt(finished: Finished[], schedule: FeedSchedule, now: Date): Date {
  const last = finished[0];
  if (!last) return now;
  const failures = consecutiveFailures(finished);
  if (!failures) return new Date(last.startedAt.getTime() + schedule.intervalMs);
  const backoff = Math.min(schedule.intervalMs, schedule.retryAfterMs * 2 ** Math.min(failures - 1, 30));
  return new Date((last.finishedAt ?? last.startedAt).getTime() + backoff);
}

interface MemoryRound extends FeedRoundCounts { id: number; source: string; state: FeedRoundState; startedAt: Date; finishedAt?: Date; leaseUntil?: Date; error?: string }

const record = (r: MemoryRound): FeedRoundRecord => ({
  id: r.id,
  state: r.state,
  startedAt: r.startedAt.toISOString(),
  ...(r.finishedAt ? { finishedAt: r.finishedAt.toISOString() } : {}),
  listed: r.listed,
  changed: r.changed,
  accepted: r.accepted,
  rejected: r.rejected,
  ...(r.error ? { error: r.error } : {}),
});

/** A FeedStore in memory, for tests: forgotten on restart, so never for a deployment. */
export class InMemoryFeedStore implements FeedStore {
  readonly rounds: MemoryRound[] = [];

  readonly items = new Map<string, { data: string; timestamp: number }>();

  constructor(private readonly clock: () => number = Date.now) {}

  private now(): Date { return new Date(this.clock()); }

  private of(source: string) { return this.rounds.filter((r) => r.source === source).reverse(); }

  private expire(source: string): MemoryRound | undefined {
    const running = this.of(source).find((r) => r.state === 'running');
    if (running && running.leaseUntil! < this.now()) {
      Object.assign(running, { state: 'failed', finishedAt: running.leaseUntil, leaseUntil: undefined, error: 'lease expired: the process running the round stopped' });
      return undefined;
    }
    return running;
  }

  private finished(source: string) { return this.of(source).filter((r) => r.state !== 'running'); }

  async claim(source: string, schedule: FeedSchedule): Promise<FeedClaim> {
    const wait = await this.dueIn(source, schedule);
    if (wait > 0) return { claimed: false, retryInMs: wait };
    const lastDone = this.finished(source).find((r) => r.state === 'done' && r.rejected === 0);
    const round: MemoryRound = { id: this.rounds.length + 1, source, state: 'running', startedAt: this.now(), leaseUntil: new Date(this.clock() + schedule.leaseMs), listed: 0, changed: 0, accepted: 0, rejected: 0 };
    this.rounds.push(round);
    return { claimed: true, roundId: round.id, ...(lastDone ? { since: lastDone.startedAt } : {}) };
  }

  async dueIn(source: string, schedule: FeedSchedule): Promise<number> {
    const running = this.expire(source);
    if (running) return Math.max(1, running.leaseUntil!.getTime() - this.clock());
    return Math.max(0, dueAt(this.finished(source), schedule, this.now()).getTime() - this.clock());
  }

  async renew(roundId: number, schedule: FeedSchedule): Promise<void> {
    const round = this.holds(roundId);
    if (!round) throw new Error(`data feed round ${roundId} is no longer running: its lease ran out`);
    round.leaseUntil = new Date(this.clock() + schedule.leaseMs);
  }

  private holds(roundId: number): MemoryRound | undefined {
    const round = this.rounds[roundId - 1];
    if (round) this.expire(round.source);
    return round?.state === 'running' ? round : undefined;
  }

  async finish(roundId: number, counts: FeedRoundCounts, error?: string): Promise<void> {
    const round = this.holds(roundId);
    if (!round) return;
    Object.assign(round, counts, { state: error ? 'failed' : 'done', finishedAt: this.now(), leaseUntil: undefined, ...(error ? { error } : {}) });
  }

  private key = (source: string, item: DataItem) => JSON.stringify([source, item.identifier.identifierType, item.identifier.identifierValue, item.dataType]);

  async changed(source: string, items: DataItem[]): Promise<ChangedItem[]> {
    return items.flatMap((item) => {
      const kept = this.items.get(this.key(source, item));
      if (kept?.data === canonicalJson(item.data)) return [];
      return [{ item, ...(kept ? { lastTimestamp: kept.timestamp } : {}) }];
    });
  }

  async accepted(source: string, roundId: number, items: StampedItem[]): Promise<void> {
    if (!this.holds(roundId)) throw new Error(`data feed round ${roundId} is no longer running: its lease ran out`);
    for (const { item, timestamp } of items) {
      const key = this.key(source, item);
      if ((this.items.get(key)?.timestamp ?? -Infinity) <= timestamp) this.items.set(key, { data: canonicalJson(item.data), timestamp });
    }
  }

  async status(source: string, schedule: FeedSchedule): Promise<FeedSourceStatus> {
    const wait = await this.dueIn(source, schedule);
    const last = this.of(source)[0];
    return {
      source,
      ...(last ? { lastRound: record(last) } : {}),
      consecutiveFailures: consecutiveFailures(this.finished(source)),
      nextDueAt: new Date(this.clock() + wait).toISOString(),
    };
  }
}
