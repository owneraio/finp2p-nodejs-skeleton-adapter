import { Pool } from 'pg';
import { DataItem, FeedPublisher, PgFeedStore } from '../../src/feed';
import { migrateIfNeeded } from '../../src/workflows';

const SCHEMA = 'ledger_adapter';
const HOUR = 3_600_000;
const schedule = { intervalMs: HOUR, retryAfterMs: 60_000, leaseMs: 60_000 };
const counts = { listed: 1, changed: 1, accepted: 1, rejected: 0 };
const item = (isin: string, data: Record<string, unknown>): DataItem => ({ identifier: { identifierType: 'ISIN', identifierValue: isin }, dataType: 'assetHeader', data });
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('the data feed\'s state in Postgres', () => {
  let container: { connectionString: string; storageUser: string; cleanup: () => Promise<void> };
  let pool: Pool;
  let store: PgFeedStore;

  beforeAll(async () => {
    // @ts-ignore
    container = await global.startPostgresContainer();
    await migrateIfNeeded({
      connectionString: container.connectionString,
      // @ts-ignore
      gooseExecutablePath: await global.whichGoose(),
      migrationListTableName: 'finp2p_nodejs_skeleton_migrations',
      storageUser: container.storageUser,
      schemaName: SCHEMA,
    });
    pool = new Pool({ connectionString: container.connectionString });
    store = new PgFeedStore(pool, SCHEMA);
  });

  afterAll(async () => {
    await pool.end();
    await container.cleanup();
  });

  it('starts a round when one is due, then not again until the interval has passed since it started', async () => {
    const first = await store.claim('a', schedule);
    expect(first).toEqual({ claimed: true, roundId: expect.any(Number) });
    expect(await store.claim('a', schedule)).toEqual({ claimed: false, retryInMs: expect.any(Number) });
    if (!first.claimed) throw new Error('unreachable');
    await store.finish(first.roundId, counts);
    const again = await store.claim('a', schedule);
    expect(again.claimed).toBe(false);
    expect(again.claimed === false && again.retryInMs).toBeGreaterThan(HOUR - 60_000);
    expect(await store.status('a', schedule)).toMatchObject({ source: 'a', consecutiveFailures: 0, lastRound: { id: first.roundId, state: 'done', accepted: 1 } });
    // A due round is told when the last good one started.
    await pool.query(`UPDATE ${SCHEMA}.feed_rounds SET started_at = started_at - interval '2 hours'`);
    const due = await store.claim('a', schedule);
    expect(due).toEqual({ claimed: true, roundId: first.roundId + 1, since: expect.any(Date) });
  });

  it('lets exactly one of two concurrent claims start the round', async () => {
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claim('b', schedule)));
    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
  });

  it('counts a round whose lease ran out as failed, refuses to renew it, and backs off', async () => {
    const short = { ...schedule, leaseMs: 1 };
    const claim = await store.claim('c', short);
    if (!claim.claimed) throw new Error('not claimed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(store.renew(claim.roundId, short)).rejects.toThrow(/no longer running/);
    const next = await store.claim('c', short);
    expect(next.claimed).toBe(false);
    expect(next.claimed === false && next.retryInMs).toBeGreaterThan(50_000);
    expect(await store.status('c', short)).toMatchObject({ consecutiveFailures: 1, lastRound: { state: 'failed', error: expect.stringMatching(/lease expired/) } });
    // Finishing it late changes nothing: it already counts as failed.
    await store.finish(claim.roundId, counts);
    expect(await store.status('c', short)).toMatchObject({ lastRound: { state: 'failed' } });
  });

  it('diffs against the accepted data as jsonb: key order does not count, a value does', async () => {
    const a = item('US0000000001', { name: 'Bond', nested: { b: 1, a: [1, 2] } });
    expect(await store.changed('d', [a])).toEqual([{ item: a }]);
    await store.accepted('d', [{ item: a, timestamp: 1_000 }]);
    const reordered = item('US0000000001', { nested: { a: [1, 2], b: 1 }, name: 'Bond' });
    const renamed = item('US0000000001', { name: 'Renamed', nested: { b: 1, a: [1, 2] } });
    const other = item('US0000000002', { name: 'Other' });
    expect(await store.changed('d', [reordered, renamed, other])).toEqual([{ item: renamed, lastTimestamp: 1_000 }, { item: other }]);
    expect(await store.changed('e', [reordered])).toEqual([{ item: reordered }]);
    await store.accepted('d', [{ item: renamed, timestamp: 2_000 }]);
    expect(await store.changed('d', [renamed])).toEqual([]);
    const { rows } = await pool.query(`SELECT data, timestamp FROM ${SCHEMA}.feed_items i JOIN ${SCHEMA}.feed_sources s ON s.id = i.source_id WHERE s.source = 'd'`);
    expect(rows).toEqual([{ data: renamed.data, timestamp: '2000' }]);
  });

  it('keeps 30 days of rounds, and the last good one whatever its age', async () => {
    const r1 = await store.claim('f', schedule);
    if (!r1.claimed) throw new Error('not claimed');
    await store.finish(r1.roundId, counts);
    await pool.query(`UPDATE ${SCHEMA}.feed_rounds SET started_at = now() - interval '40 days' WHERE id = $1`, [r1.roundId]);
    const r2 = await store.claim('f', schedule);
    if (!r2.claimed) throw new Error('not claimed');
    await store.finish(r2.roundId, counts, 'failed once');
    await pool.query(`UPDATE ${SCHEMA}.feed_rounds SET started_at = now() - interval '35 days', finished_at = now() - interval '35 days' WHERE id = $1`, [r2.roundId]);
    const r3 = await store.claim('f', schedule);
    if (!r3.claimed) throw new Error('not claimed');
    await store.finish(r3.roundId, counts, 'failed again');
    const { rows } = await pool.query(`SELECT r.id FROM ${SCHEMA}.feed_rounds r JOIN ${SCHEMA}.feed_sources s ON s.id = r.source_id WHERE s.source = 'f' ORDER BY r.id`);
    expect(rows.map((r) => Number(r.id))).toEqual([r1.roundId, r3.roundId]);
  });

  it('fetches nothing after a restart before the source is due', async () => {
    let fetched = 0;
    const provider = { source: 'g', dataTypes: ['assetHeader'], async *items() { fetched += 1; yield [item('US0000000001', { name: 'Bond' })]; } };
    const ingest = async (_s: string, items: { item: DataItem }[]) => items.map(({ item: i }) => ({ identifier: i.identifier, dataType: i.dataType, status: 'accepted' as const }));
    const before = new FeedPublisher(ingest, new PgFeedStore(pool, SCHEMA), silent, { intervalMs: HOUR });
    (before as unknown as { providers: unknown[] }).providers = [provider];
    expect((await before.round())[0]).toMatchObject({ accepted: 1 });
    const after = new FeedPublisher(ingest, new PgFeedStore(pool, SCHEMA), silent, { intervalMs: HOUR });
    (after as unknown as { providers: unknown[] }).providers = [provider];
    expect(await after.round()).toEqual([]);
    expect(fetched).toBe(1);
    expect((await after.status()).sources[0]).toMatchObject({ source: 'g', lastRound: { state: 'done', accepted: 1 } });
  });

  it('keeps an item without its ignoreInDiff paths, and sees no change when only those changed', async () => {
    let fetchedAt = 1;
    const provider = { source: 'h', dataTypes: ['assetHeader'], ignoreInDiff: ['/fetchedAt'], async *items() { yield [item('US0000000001', { name: 'Bond', fetchedAt })]; } };
    const ingest = async (_s: string, items: { item: DataItem }[]) => items.map(({ item: i }) => ({ identifier: i.identifier, dataType: i.dataType, status: 'accepted' as const }));
    const publisher = new FeedPublisher(ingest, store, silent, { intervalMs: HOUR });
    (publisher as unknown as { providers: unknown[] }).providers = [provider];
    await publisher.round();
    const { rows } = await pool.query(`SELECT data FROM ${SCHEMA}.feed_items i JOIN ${SCHEMA}.feed_sources s ON s.id = i.source_id WHERE s.source = 'h'`);
    expect(rows).toEqual([{ data: { name: 'Bond' } }]);
    fetchedAt = 2;
    expect(await store.changed('h', [item('US0000000001', { name: 'Bond' })])).toEqual([]);
  });
});
