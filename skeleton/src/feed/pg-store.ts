import type { Pool, PoolClient } from 'pg';
import { assertValidPostgresIdentifier } from '../storage/config';
import { StampedItem } from './ingest';
import { DataItem } from './provider';
import {
  ChangedItem, FEED_ROUND_RETENTION_MS, FeedClaim, FeedRoundCounts, FeedRoundRecord, FeedSchedule, FeedSourceStatus, FeedStore, consecutiveFailures, dueAt,
} from './store';

/** Enough finished rounds to count failures up to where the backoff reaches any interval. */
const ROUNDS_READ = 40;

interface RoundRow {
  id: string;
  state: FeedRoundRecord['state'];
  started_at: Date;
  finished_at: Date | null;
  lease_until: Date | null;
  listed: number;
  changed: number;
  accepted: number;
  rejected: number;
  error: string | null;
}

const asFinished = (r: RoundRow) => ({ state: r.state, startedAt: r.started_at, ...(r.finished_at ? { finishedAt: r.finished_at } : {}) });

/** The item as the queries take it: its key and data. */
const wire = (item: DataItem, timestamp?: number) => ({
  t: item.identifier.identifierType, v: item.identifier.identifierValue, d: item.dataType, data: item.data, ...(timestamp !== undefined ? { ts: timestamp } : {}),
});

const record = (r: RoundRow): FeedRoundRecord => ({
  id: Number(r.id),
  state: r.state,
  startedAt: r.started_at.toISOString(),
  ...(r.finished_at ? { finishedAt: r.finished_at.toISOString() } : {}),
  listed: r.listed,
  changed: r.changed,
  accepted: r.accepted,
  rejected: r.rejected,
  ...(r.error ? { error: r.error } : {}),
});

/**
 * The feed's state in the adapter's Postgres schema (the skeleton's
 * `add_data_feed` migration). Every decision reads the database and its
 * clock: when a source is due, whether a round runs, what changed. The last
 * accepted data of each item is kept as jsonb, and the diff is Postgres's
 * jsonb comparison, which ignores key order.
 */
export class PgFeedStore implements FeedStore {
  constructor(private readonly pool: Pool, private readonly schema: string) {
    assertValidPostgresIdentifier(schema);
  }

  /** Source ids never change, so they are cached; nothing the publisher decides is. */
  private readonly ids = new Map<string, string>();

  private async sourceId(source: string): Promise<string> {
    let id = this.ids.get(source);
    if (!id) {
      const { rows } = await this.pool.query<{ id: string }>(
        `INSERT INTO ${this.schema}.feed_sources (source) VALUES ($1) ON CONFLICT (source) DO UPDATE SET source = EXCLUDED.source RETURNING id`,
        [source],
      );
      id = rows[0].id;
      this.ids.set(source, id);
    }
    return id;
  }

  /** Ends a running round whose lease ran out, then reads the database's clock, the running round if any, and the finished ones newest first. */
  private async rounds(db: Pool | PoolClient, sourceId: string): Promise<{ now: Date; running?: RoundRow; finished: RoundRow[] }> {
    await db.query(
      `UPDATE ${this.schema}.feed_rounds SET state = 'failed', finished_at = lease_until, lease_until = NULL,
         error = 'lease expired: the process running the round stopped'
       WHERE source_id = $1 AND state = 'running' AND lease_until < now()`,
      [sourceId],
    );
    const now = (await db.query<{ now: Date }>('SELECT now() AS now')).rows[0].now;
    const running = (await db.query<RoundRow>(`SELECT * FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state = 'running'`, [sourceId])).rows[0];
    const finished = (await db.query<RoundRow>(
      `SELECT * FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state <> 'running' ORDER BY id DESC LIMIT ${ROUNDS_READ}`,
      [sourceId],
    )).rows;
    return { now, running, finished };
  }

  private wait(state: { now: Date; running?: RoundRow; finished: RoundRow[] }, schedule: FeedSchedule): number {
    if (state.running) return Math.max(1, state.running.lease_until!.getTime() - state.now.getTime());
    return Math.max(0, dueAt(state.finished.map(asFinished), schedule, state.now).getTime() - state.now.getTime());
  }

  async claim(source: string, schedule: FeedSchedule): Promise<FeedClaim> {
    // Before the client: resolving it may take a connection of its own, and claims run concurrently.
    const sourceId = await this.sourceId(source);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM ${this.schema}.feed_sources WHERE id = $1 FOR UPDATE`, [sourceId]);
      const state = await this.rounds(client, sourceId);
      const wait = this.wait(state, schedule);
      if (wait > 0) {
        await client.query('COMMIT');
        return { claimed: false, retryInMs: wait };
      }
      const { rows } = await client.query<{ id: string; since: Date | null }>(
        `INSERT INTO ${this.schema}.feed_rounds (source_id, state, lease_until) VALUES ($1, 'running', now() + $2 * interval '1 millisecond')
         RETURNING id, (SELECT max(started_at) FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state = 'done' AND rejected = 0) AS since`,
        [sourceId, schedule.leaseMs],
      );
      await client.query('COMMIT');
      return { claimed: true, roundId: Number(rows[0].id), ...(rows[0].since ? { since: rows[0].since } : {}) };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      // Another process started the round between our read and our insert.
      if ((e as { code?: string }).code === '23505') return { claimed: false, retryInMs: schedule.leaseMs };
      throw e;
    } finally {
      client.release();
    }
  }

  async dueIn(source: string, schedule: FeedSchedule): Promise<number> {
    return this.wait(await this.rounds(this.pool, await this.sourceId(source)), schedule);
  }

  async renew(roundId: number, schedule: FeedSchedule): Promise<void> {
    const { rowCount } = await this.pool.query(
      `UPDATE ${this.schema}.feed_rounds SET lease_until = now() + $2 * interval '1 millisecond'
       WHERE id = $1 AND state = 'running' AND lease_until >= now()`,
      [roundId, schedule.leaseMs],
    );
    if (!rowCount) throw new Error(`data feed round ${roundId} is no longer running: its lease ran out`);
  }

  async finish(roundId: number, counts: FeedRoundCounts, error?: string): Promise<void> {
    const { rows } = await this.pool.query<{ source_id: string }>(
      `UPDATE ${this.schema}.feed_rounds SET state = $2, finished_at = now(), lease_until = NULL,
         listed = $3, changed = $4, accepted = $5, rejected = $6, error = $7
       WHERE id = $1 AND state = 'running' AND lease_until >= now() RETURNING source_id`,
      [roundId, error ? 'failed' : 'done', counts.listed, counts.changed, counts.accepted, counts.rejected, error ?? null],
    );
    if (!rows[0]) return;
    await this.pool.query(
      `DELETE FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state <> 'running' AND started_at < now() - $2 * interval '1 millisecond'
         AND id <> COALESCE((SELECT max(id) FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state = 'done'), 0)
         AND id <> COALESCE((SELECT max(id) FROM ${this.schema}.feed_rounds WHERE source_id = $1 AND state = 'done' AND rejected = 0), 0)`,
      [rows[0].source_id, FEED_ROUND_RETENTION_MS],
    );
  }

  async changed(source: string, items: DataItem[]): Promise<ChangedItem[]> {
    if (!items.length) return [];
    const { rows } = await this.pool.query<{ ord: string; timestamp: string | null }>(
      `SELECT n.ord, i.timestamp
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS n(item, ord)
       LEFT JOIN ${this.schema}.feed_items i ON i.source_id = $1
         AND i.identifier_type = n.item->>'t' AND i.identifier_value = n.item->>'v' AND i.data_type = n.item->>'d'
       WHERE i.data IS DISTINCT FROM n.item->'data'
       ORDER BY n.ord`,
      [await this.sourceId(source), JSON.stringify(items.map((item) => wire(item)))],
    );
    return rows.map((r) => ({ item: items[Number(r.ord) - 1], ...(r.timestamp !== null ? { lastTimestamp: Number(r.timestamp) } : {}) }));
  }

  /**
   * Fenced by the round: written in one transaction only while the round still
   * holds its lease, with its row locked, so a process whose lease ran out
   * cannot overwrite what a newer round kept. A kept timestamp never goes back.
   */
  async accepted(source: string, roundId: number, items: StampedItem[]): Promise<void> {
    if (!items.length) return;
    const sourceId = await this.sourceId(source);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        `SELECT 1 FROM ${this.schema}.feed_rounds WHERE id = $1 AND source_id = $2 AND state = 'running' AND lease_until >= now() FOR UPDATE`,
        [roundId, sourceId],
      );
      if (!rowCount) throw new Error(`data feed round ${roundId} is no longer running: its lease ran out`);
      await client.query(
        `INSERT INTO ${this.schema}.feed_items (source_id, identifier_type, identifier_value, data_type, data, timestamp, updated_at)
         SELECT $1, x->>'t', x->>'v', x->>'d', x->'data', (x->>'ts')::bigint, now() FROM jsonb_array_elements($2::jsonb) AS x
         ON CONFLICT (source_id, identifier_type, identifier_value, data_type)
         DO UPDATE SET data = EXCLUDED.data, timestamp = EXCLUDED.timestamp, updated_at = now()
         WHERE ${this.schema}.feed_items.timestamp <= EXCLUDED.timestamp`,
        [sourceId, JSON.stringify(items.map(({ item, timestamp }) => wire(item, timestamp)))],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async status(source: string, schedule: FeedSchedule): Promise<FeedSourceStatus> {
    const state = await this.rounds(this.pool, await this.sourceId(source));
    const last = state.running ?? state.finished[0];
    return {
      source,
      ...(last ? { lastRound: record(last) } : {}),
      consecutiveFailures: consecutiveFailures(state.finished.map(asFinished)),
      nextDueAt: new Date(state.now.getTime() + this.wait(state, schedule)).toISOString(),
    };
  }
}
