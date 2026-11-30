import { FeedIngest, IngestRefused, StampedItem, withTimeout } from './ingest';
import { withoutPaths } from './json';
import { DataItem, DataProvider } from './provider';
import { FeedSchedule, FeedSourceStatus, FeedStore } from './store';

/**
 * The logger the publisher writes to. Either warning method will do: winston
 * on npm levels has `warn`, on syslog levels (the skeleton's own) `warning`.
 */
export interface FeedLogger {
  info(message: string): void;
  error(message: string): void;
  warn?(message: string): void;
  warning?(message: string): void;
}

export interface FeedPublisherOptions {
  /** How long after a good round starts the next one does. */
  intervalMs: number;
  /** The wait after a failed round, doubled for each failed round in a row, up to the interval. */
  retryAfterMs?: number;
  /** How long a round holds its source without a sign of life (a page or a batch). */
  leaseMs?: number;
  /** How many items one call to the router carries. */
  batchSize?: number;
  /** How long the router has to answer one batch. */
  ingestTimeoutMs?: number;
  /** How long a provider has to give one page. */
  pageTimeoutMs?: number;
  /** The clock items are stamped from. */
  now?: () => number;
}

/** One source's round. */
export interface FeedRound {
  source: string;
  listed: number;
  changed: number;
  accepted: number;
  rejected: number;
  /** Why the round ended early, when it did. */
  error?: string;
}

export interface FeedStatus {
  /** The sources it publishes now, as the store has them. */
  sources: FeedSourceStatus[];
}

const DEFAULT_RETRY_AFTER_MS = 60_000;
const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_INGEST_TIMEOUT_MS = 60_000;
const DEFAULT_PAGE_TIMEOUT_MS = 120_000;
/** From this many failed rounds in a row, a source's failure is logged as an error. */
const FAILURES_BEFORE_ERROR = 3;
const REASONS_LOGGED = 5;

/**
 * Publishes the providers' items to the router when each source is due. It
 * keeps nothing that decides in memory: the store says when a source is due
 * and starts its round, so a restart fetches nothing before it is due, and
 * the store says which items changed since the router last accepted them.
 *
 * A round sends only those, each stamped `max(now, last + 1)`, because the
 * router applies only a strictly newer timestamp, and keeps each batch the
 * router accepted as soon as it answers, so a round cut short resends only
 * the rest. A round that fails ends there for that source and is tried again
 * after a backoff. It never throws into the adapter.
 */
export class FeedPublisher {
  private providers: DataProvider[] = [];

  private timer: NodeJS.Timeout | undefined;

  private running: Promise<FeedRound[]> | undefined;

  private readonly schedule: FeedSchedule;

  private readonly batchSize: number;

  private readonly ingestTimeoutMs: number;

  private readonly pageTimeoutMs: number;

  private readonly now: () => number;

  private readonly warn: (message: string) => void;

  constructor(
    private readonly ingest: FeedIngest,
    private readonly store: FeedStore,
    private readonly logger: FeedLogger,
    options: FeedPublisherOptions,
  ) {
    this.schedule = { intervalMs: options.intervalMs, retryAfterMs: options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS, leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS };
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.ingestTimeoutMs = options.ingestTimeoutMs ?? DEFAULT_INGEST_TIMEOUT_MS;
    this.pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    const warn = logger.warn ?? logger.warning ?? logger.info;
    this.warn = (message) => warn.call(logger, message);
  }

  async status(): Promise<FeedStatus> {
    return { sources: await Promise.all(this.providers.map((p) => this.store.status(p.source, this.scheduleOf(p)))) };
  }

  /** The schedule of one source: the publisher's, with the provider's own interval if it has one. */
  private scheduleOf(provider: DataProvider): FeedSchedule {
    return provider.intervalMs === undefined ? this.schedule : { ...this.schedule, intervalMs: provider.intervalMs };
  }

  /**
   * The providers to publish from now on, replacing the ones before. Each
   * source's round runs when the store says it is due; with none, it stops.
   * Throws on two providers with the same source, one with no source or no
   * data types, an `ignoreInDiff` path that is not a JSON Pointer, or an
   * interval under 60 s.
   */
  use(providers: DataProvider[]): void {
    const sources = new Set<string>();
    for (const p of providers) {
      if (!p.source) throw new Error('data feed: a provider has no source');
      if (!p.dataTypes.length) throw new Error(`data feed: provider ${p.source} declares no data types`);
      if (sources.has(p.source)) throw new Error(`data feed: two providers share the source ${p.source}`);
      withoutPaths({}, p.ignoreInDiff);
      if (p.intervalMs !== undefined && !(p.intervalMs >= 60_000)) throw new Error(`data feed: provider ${p.source} has an interval under 60 s`);
      sources.add(p.source);
    }
    this.providers = [...providers];
    this.clearTimer();
    if (!providers.length) return;
    this.logger.info(`data feed: publishing ${providers.map((p) => `${p.source} every ${Math.round(this.scheduleOf(p).intervalMs / 1000)}s`).join(', ')} to the router`);
    // After a round under way, which still reads the providers before these.
    void (this.running ?? Promise.resolve()).then(() => this.tick());
  }

  /** Stops the schedule; a round under way ends on its own. */
  stop(): void {
    this.providers = [];
    this.clearTimer();
  }

  /** Runs the round of every source that is due now. A pass already under way is the one returned. */
  round(): Promise<FeedRound[]> {
    this.running ??= this.publishDue().finally(() => { this.running = undefined; });
    return this.running;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    let wait = this.schedule.retryAfterMs;
    try {
      await this.round();
      const waits = await Promise.all(this.providers.map((p) => this.store.dueIn(p.source, this.scheduleOf(p))));
      if (waits.length) wait = Math.max(1_000, Math.min(...waits));
    } catch (e) {
      this.warn(`data feed: could not read when sources are due, trying again in ${Math.round(wait / 1000)}s: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!this.providers.length || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, wait);
    this.timer.unref();
  }

  /** Each due source's round, all at once, so a long one does not hold the others back. */
  private async publishDue(): Promise<FeedRound[]> {
    const rounds = await Promise.all([...this.providers].map(async (provider) => {
      const claim = await this.store.claim(provider.source, this.scheduleOf(provider));
      return claim.claimed ? this.publish(provider, claim.roundId, claim.since) : undefined;
    }));
    return rounds.filter((r): r is FeedRound => r !== undefined);
  }

  private async publish(provider: DataProvider, roundId: number, since: Date | undefined): Promise<FeedRound> {
    const { source } = provider;
    const round: FeedRound = { source, listed: 0, changed: 0, accepted: 0, rejected: 0 };
    const declared = new Set(provider.dataTypes);
    const seen = new Set<string>();
    const reasons: string[] = [];
    const duplicates: string[] = [];
    // What is sent, and what is compared and kept: the item without its `ignoreInDiff` paths.
    let pending: { stamped: StampedItem; compared: DataItem }[] = [];
    const describe = (item: DataItem) => `${item.identifier.identifierType} ${item.identifier.identifierValue} ${item.dataType}`;
    const keyOf = (item: DataItem) => JSON.stringify([item.identifier.identifierType, item.identifier.identifierValue, item.dataType]);
    const reject = (reason: string) => {
      round.rejected += 1;
      if (reasons.length < REASONS_LOGGED) reasons.push(reason);
    };
    const schedule = this.scheduleOf(provider);
    const alive = () => this.store.renew(roundId, schedule);

    const send = async () => {
      const batch = pending;
      pending = [];
      if (!batch.length) return;
      await alive();
      let results;
      try {
        results = await withTimeout(this.ingest(source, batch.map((b) => b.stamped)), this.ingestTimeoutMs, 'the router');
      } catch (e) {
        if (!(e instanceof IngestRefused) || !e.final) throw e;
        // The same batch would be refused again: count it and go on, so it does not hold the batches after it.
        round.rejected += batch.length;
        if (reasons.length < REASONS_LOGGED) reasons.push(`a batch of ${batch.length} from ${describe(batch[0].stamped.item)}: ${e.message}`);
        return;
      }
      const byKey = new Map(results.map((r) => [JSON.stringify([r.identifier.identifierType, r.identifier.identifierValue, r.dataType]), r]));
      const accepted: StampedItem[] = [];
      for (const { stamped, compared } of batch) {
        const result = byKey.get(keyOf(stamped.item));
        if (result?.status === 'accepted') accepted.push({ item: compared, timestamp: stamped.timestamp });
        else reject(`${describe(stamped.item)}: ${result ? result.reason ?? result.status : 'no result from the router'}`);
      }
      await this.store.accepted(source, roundId, accepted);
      round.accepted += accepted.length;
    };

    const pages = provider.items(since ? { since } : {})[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await withTimeout(pages.next(), this.pageTimeoutMs, `${source}'s list`);
        if (next.done) break;
        await alive();
        const candidates: DataItem[] = [];
        for (const item of next.value) {
          round.listed += 1;
          if (!declared.has(item.dataType)) { reject(`${describe(item)}: data type not declared by ${source}`); continue; }
          const key = keyOf(item);
          // The router's results could not tell two entries for one key apart: the first in a round is the one sent.
          if (seen.has(key)) { if (duplicates.length < REASONS_LOGGED) duplicates.push(describe(item)); continue; }
          seen.add(key);
          candidates.push(item);
        }
        const original = new Map<DataItem, DataItem>(candidates.map((item) => [{ ...item, data: withoutPaths(item.data, provider.ignoreInDiff) }, item]));
        for (const { item: compared, lastTimestamp } of await this.store.changed(source, [...original.keys()])) {
          round.changed += 1;
          const item = original.get(compared)!;
          pending.push({ stamped: { item, timestamp: Math.max(this.now(), lastTimestamp !== undefined ? lastTimestamp + 1 : 0) }, compared });
          if (pending.length >= this.batchSize) await send();
        }
      }
      await send();
    } catch (e) {
      round.error = e instanceof Error ? e.message : String(e);
      // Lets the listing release what it holds; not waited for, since it may be what hangs.
      void pages.return?.(undefined)?.catch(() => undefined);
    }

    try {
      await this.store.finish(roundId, round, round.error);
    } catch (e) {
      this.warn(`data feed ${source}: could not record the round's end: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.log(round, schedule, reasons, duplicates);
    return round;
  }

  private async log(round: FeedRound, schedule: FeedSchedule, reasons: string[], duplicates: string[]): Promise<void> {
    const summary = `data feed ${round.source}: ${round.listed} listed, ${round.changed} new or changed, ${round.accepted} accepted, ${round.rejected} rejected`;
    if (duplicates.length) this.warn(`data feed ${round.source}: listed more than once in a round, sent once: ${duplicates.join(' | ')}`);
    if (round.error) {
      const failures = await this.store.status(round.source, schedule).then((s) => s.consecutiveFailures, () => 1);
      const failed = `${summary}; the round ended early and the rest waits for the next: ${round.error}`;
      if (failures >= FAILURES_BEFORE_ERROR) this.logger.error(`${failed} (${failures} rounds in a row)`);
      else this.warn(failed);
    } else if (round.rejected) this.warn(`${summary}; first rejections: ${reasons.join(' | ')}`);
    else this.logger.info(summary);
  }
}
