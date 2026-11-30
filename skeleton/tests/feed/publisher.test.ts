import {
  DataItem, DataProvider, FeedPublisher, FeedPublisherOptions, FeedResult, InMemoryFeedStore, IngestRefused,
  StampedItem, canonicalJson, dueAt, withoutPaths, feedPublisherFromEnv, feedSettings, routerIngest, withTimeout,
} from '../../src/feed';

const HOUR = 3_600_000;
const MINUTE = 60_000;

const header = (name: string) => ({ name, symbol: name.toUpperCase(), assetClass: 'BOND' });
const item = (isin: string, name = isin, dataType = 'assetHeader'): DataItem => ({ identifier: { identifierType: 'ISIN', identifierValue: isin }, dataType, data: header(name) });

/** A provider that lists the pages it is given, or throws after them. */
function provider(source: string, pages: () => DataItem[][], failure?: () => Error | undefined, dataTypes: string[] = ['assetHeader']): DataProvider {
  return {
    source,
    dataTypes,
    async *items() {
      for (const page of pages()) yield page;
      const e = failure?.();
      if (e) throw e;
    },
  };
}

const accept = (s: StampedItem): FeedResult => ({ identifier: s.item.identifier, dataType: s.item.dataType, status: 'accepted' });

/** A router that accepts everything unless told otherwise, and records what it was sent. */
function router(answer?: (source: string, items: StampedItem[]) => FeedResult[] | Error | undefined) {
  const calls: { source: string; isins: string[]; timestamps: number[] }[] = [];
  const ingest = async (source: string, items: StampedItem[]) => {
    calls.push({ source, isins: items.map((s) => s.item.identifier.identifierValue), timestamps: items.map((s) => s.timestamp) });
    const given = answer?.(source, items);
    if (given instanceof Error) throw given;
    return given ?? items.map(accept);
  };
  return { ingest, calls };
}

function logs() {
  const lines: { level: 'info' | 'warn' | 'error'; message: string }[] = [];
  const at = (level: 'info' | 'warn' | 'error') => (message: string) => { lines.push({ level, message }); };
  return { lines, logger: { info: at('info'), warn: at('warn'), error: at('error') } };
}

/** A publisher over an in-memory store on a clock the test moves: `later(ms)`. */
const publisherOf = (ingest: ReturnType<typeof router>['ingest'], batchSize?: number, options: Partial<FeedPublisherOptions> = {}) => {
  const { logger, lines } = logs();
  const clock = { t: 1_800_000_000_000 };
  const store = new InMemoryFeedStore(() => clock.t);
  const publisher = new FeedPublisher(ingest, store, logger, { intervalMs: HOUR, now: () => clock.t, ...(batchSize ? { batchSize } : {}), ...options });
  const later = (ms: number) => { clock.t += ms; };
  return { publisher, lines, store, clock, later };
};

/** Gives the publisher its providers without starting its schedule, so a test runs the rounds itself. */
const give = (publisher: FeedPublisher, providers: DataProvider[]) => { (publisher as unknown as { providers: DataProvider[] }).providers = providers; };

describe('publishing providers\' items to the router', () => {
  it('sends every listed item under the provider\'s source, in batches', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest, 2);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002')], [item('US0000000003')]])]);
    const [round] = await publisher.round();
    expect(round).toEqual({ source: 'ownera:dtcc', listed: 3, changed: 3, accepted: 3, rejected: 0 });
    expect(calls.map((c) => [c.source, c.isins])).toEqual([
      ['ownera:dtcc', ['US0000000001', 'US0000000002']],
      ['ownera:dtcc', ['US0000000003']],
    ]);
  });

  it('runs a source\'s round only when it is due: an interval after the last good one started', async () => {
    const { ingest, calls } = router();
    const { publisher, later } = publisherOf(ingest);
    let pages = 0;
    give(publisher, [provider('ownera:dtcc', () => { pages += 1; return [[item('US0000000001')]]; })]);
    expect(await publisher.round()).toHaveLength(1);
    later(HOUR - 1);
    expect(await publisher.round()).toEqual([]);
    later(1);
    expect(await publisher.round()).toHaveLength(1);
    expect(pages).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it('fetches nothing after a restart before the source is due: the store decides, not the process', async () => {
    const { ingest } = router();
    const { publisher, store, clock, later } = publisherOf(ingest);
    let pages = 0;
    const dtcc = provider('ownera:dtcc', () => { pages += 1; return [[item('US0000000001')]]; });
    give(publisher, [dtcc]);
    await publisher.round();
    // A new process over the same store.
    const restarted = new FeedPublisher(ingest, store, logs().logger, { intervalMs: HOUR, now: () => clock.t });
    give(restarted, [dtcc]);
    later(MINUTE);
    expect(await restarted.round()).toEqual([]);
    expect(pages).toBe(1);
    expect((await restarted.status()).sources[0]).toMatchObject({ source: 'ownera:dtcc', consecutiveFailures: 0, lastRound: { state: 'done', accepted: 1 } });
  });

  it('tells the provider when its last good round started, so a source that can may fetch only what changed', async () => {
    const { ingest } = router();
    const { publisher, clock, later } = publisherOf(ingest);
    const asked: (Date | undefined)[] = [];
    give(publisher, [{ source: 'ownera:dtcc', dataTypes: ['assetHeader'], async *items(context) { asked.push(context.since); yield []; } }]);
    const first = clock.t;
    await publisher.round();
    later(HOUR);
    await publisher.round();
    expect(asked).toEqual([undefined, new Date(first)]);
  });

  it('lists a rejected item again for a source that fetches incrementally: the cursor stays before it', async () => {
    let reject = true;
    const { ingest, calls } = router((_s, items) => items.map((s) => (reject ? { ...accept(s), status: 'rejected' as const } : accept(s))));
    const { publisher, clock, later } = publisherOf(ingest);
    const changedAt = clock.t;
    // Lists only what changed after `since`: the item changed once, before the first round.
    give(publisher, [{ source: 'ownera:incremental', dataTypes: ['assetHeader'], async *items({ since }) { yield !since || since.getTime() <= changedAt ? [item('US0000000001')] : []; } }]);
    expect((await publisher.round())[0]).toMatchObject({ rejected: 1 });
    reject = false;
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ listed: 1, accepted: 1 });
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ listed: 0 });
    expect(calls).toHaveLength(2);
  });

  it('refuses to keep what a round accepted after its lease ran out, and ends the round', async () => {
    const { publisher, later } = publisherOf(async (_s, items) => { later(6 * MINUTE); return items.map(accept); });
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 0, error: expect.stringMatching(/no longer running: its lease ran out/) });
  });

  it('sends only what is new or changed on the next round', async () => {
    const { ingest, calls } = router();
    const { publisher, later } = publisherOf(ingest);
    let listed = [item('US0000000001'), item('US0000000002')];
    give(publisher, [provider('ownera:dtcc', () => [listed])]);
    await publisher.round();
    listed = [item('US0000000001'), item('US0000000002', 'renamed'), item('US0000000003')];
    later(HOUR);
    const [round] = await publisher.round();
    expect(round).toMatchObject({ listed: 3, changed: 2, accepted: 2 });
    expect(calls[1].isins).toEqual(['US0000000002', 'US0000000003']);
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ changed: 0, accepted: 0 });
    expect(calls).toHaveLength(2);
  });

  it('sends an item the router rejected again on the next round, and says why it was rejected', async () => {
    let reject = true;
    const { ingest, calls } = router((_s, items) => items.map((s) => (
      reject && s.item.identifier.identifierValue === 'US0000000002'
        ? { ...accept(s), status: 'rejected' as const, reason: 'issuanceMode is required' }
        : accept(s))));
    const { publisher, lines, later } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002')]])]);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 1, rejected: 1 });
    expect(lines.find((l) => l.level === 'warn')?.message).toMatch(/ISIN US0000000002 assetHeader: issuanceMode is required/);
    reject = false;
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ changed: 1, accepted: 1, rejected: 0 });
    expect(calls[1].isins).toEqual(['US0000000002']);
  });

  it('leaves a batch the router did not take for the round after the backoff, without throwing', async () => {
    let down = true;
    const { ingest, calls } = router(() => (down ? new Error('ECONNREFUSED') : undefined));
    const { publisher, lines, later } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    const [failed] = await publisher.round();
    expect(failed).toMatchObject({ accepted: 0, error: 'ECONNREFUSED' });
    expect(lines.find((l) => l.level === 'warn')?.message).toMatch(/ended early/);
    down = false;
    later(MINUTE);
    expect((await publisher.round())[0]).toMatchObject({ changed: 1, accepted: 1 });
    expect(calls).toHaveLength(2);
  });

  it('keeps what the router accepted before the source stopped answering', async () => {
    const { ingest } = router();
    const { publisher, later } = publisherOf(ingest, 1);
    let broken: Error | undefined = new Error('DTCC answered 503');
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]], () => broken)]);
    expect((await publisher.round())[0]).toMatchObject({ listed: 1, accepted: 1, error: 'DTCC answered 503' });
    broken = undefined;
    later(MINUTE);
    expect((await publisher.round())[0]).toMatchObject({ listed: 1, changed: 0 });
  });

  it('keeps one source\'s items and schedule apart from another\'s, and goes on after one fails', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest);
    give(publisher, [
      provider('ownera:first', () => [], () => new Error('login expired')),
      provider('ownera:second', () => [[item('US0000000001')]]),
    ]);
    const rounds = await publisher.round();
    expect(rounds.map((r) => [r.source, r.accepted, r.error])).toEqual([['ownera:first', 0, 'login expired'], ['ownera:second', 1, undefined]]);
    expect(calls.map((c) => [c.source, c.isins])).toEqual([['ownera:second', ['US0000000001']]]);
    expect((await publisher.status()).sources).toEqual([
      expect.objectContaining({ source: 'ownera:first', consecutiveFailures: 1, lastRound: expect.objectContaining({ state: 'failed', error: 'login expired' }) }),
      expect.objectContaining({ source: 'ownera:second', consecutiveFailures: 0, lastRound: expect.objectContaining({ state: 'done', accepted: 1 }) }),
    ]);
  });

  it('counts a batch the router refuses outright as rejected and goes on to the next, so one bad batch does not hold the rest', async () => {
    const { ingest, calls } = router((_s, items) => (items[0].item.identifier.identifierValue === 'US0000000001' ? new IngestRefused(400, 'malformed') : undefined));
    const { publisher, lines } = publisherOf(ingest, 1);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002')]])]);
    const [round] = await publisher.round();
    expect(round).toEqual({ source: 'ownera:dtcc', listed: 2, changed: 2, accepted: 1, rejected: 1 });
    expect(calls.map((c) => c.isins)).toEqual([['US0000000001'], ['US0000000002']]);
    expect(lines.find((l) => l.level === 'warn')?.message).toMatch(/a batch of 1 from ISIN US0000000001 assetHeader: the router refused the batch: HTTP 400 malformed/);
    expect((await publisher.status()).sources[0]).toMatchObject({ consecutiveFailures: 0 });
  });

  it('ends the round on a refusal worth sending again: the router overloaded, rate limiting or failing', async () => {
    for (const status of [408, 429, 500, 503]) {
      const { ingest, calls } = router(() => new IngestRefused(status, ''));
      const { publisher } = publisherOf(ingest, 1);
      give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002')]])]);
      expect((await publisher.round())[0]).toMatchObject({ accepted: 0, rejected: 0, error: expect.stringContaining(`HTTP ${status}`) });
      expect(calls).toHaveLength(1);
    }
  });

  it('ends the round when the router does not answer in time', async () => {
    let hang = true;
    const ingest = async (_source: string, items: StampedItem[]) => {
      if (hang) await new Promise(() => undefined);
      return items.map(accept);
    };
    const { publisher, later } = publisherOf(ingest, undefined, { ingestTimeoutMs: 20 });
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    expect((await publisher.round())[0]).toMatchObject({ error: 'the router did not answer within 0s' });
    hang = false;
    later(MINUTE);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 1 });
  });

  it('ends the round when the source does not give a page in time', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest, undefined, { pageTimeoutMs: 20 });
    const stuck: DataProvider = {
      source: 'ownera:dtcc',
      dataTypes: ['assetHeader'],
      items: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<DataItem[]>>(() => undefined) }) }),
    };
    give(publisher, [stuck]);
    expect((await publisher.round())[0]).toMatchObject({ listed: 0, error: 'ownera:dtcc\'s list did not answer within 0s' });
    expect(calls).toEqual([]);
  });

  it('backs off after failed rounds, longer each time up to the interval, and logs an error from the third in a row', async () => {
    let down = true;
    const { ingest } = router(() => (down ? new Error('ECONNREFUSED') : undefined));
    const { publisher, lines, store, later } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    const waits: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      expect(await publisher.round()).toHaveLength(1);
      const wait = await store.dueIn('ownera:dtcc', { intervalMs: HOUR, retryAfterMs: MINUTE, leaseMs: 5 * MINUTE });
      waits.push(wait);
      later(wait - 1);
      expect(await publisher.round()).toEqual([]);
      later(1);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((m) => m * MINUTE));
    expect(lines.filter((l) => l.message.includes('ended early')).map((l) => l.level).slice(0, 4)).toEqual(['warn', 'warn', 'error', 'error']);
    expect(lines.find((l) => l.level === 'error')?.message).toMatch(/3 rounds in a row/);
    down = false;
    await publisher.round();
    expect((await publisher.status()).sources[0]).toMatchObject({ consecutiveFailures: 0, lastRound: { state: 'done', accepted: 1 } });
  });

  it('holds a source while its round runs, and counts a round whose process stopped renewing as failed once its lease runs out', async () => {
    const { ingest } = router();
    const { publisher, store, later } = publisherOf(ingest);
    const schedule = { intervalMs: HOUR, retryAfterMs: MINUTE, leaseMs: 5 * MINUTE };
    // A process that claimed the round and died.
    expect(await store.claim('ownera:dtcc', schedule)).toMatchObject({ claimed: true });
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    expect(await publisher.round()).toEqual([]);
    later(5 * MINUTE + 1);
    expect(await publisher.round()).toEqual([]); // the lease ran out: a failed round, then the backoff
    expect((await publisher.status()).sources[0]).toMatchObject({ consecutiveFailures: 1, lastRound: { state: 'failed', error: expect.stringMatching(/lease expired/) } });
    later(MINUTE);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 1 });
  });

  it('ends a round that lost its lease rather than run it unheld', async () => {
    const { ingest } = router();
    const { publisher, later } = publisherOf(ingest, 1);
    give(publisher, [provider('ownera:dtcc', () => {
      later(6 * MINUTE); // the round stalls past its lease before its first page
      return [[item('US0000000001')]];
    })]);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 0, error: expect.stringMatching(/no longer running: its lease ran out/) });
  });

  it('runs each source on its own interval when its provider has one', async () => {
    const { ingest } = router();
    const { publisher, later } = publisherOf(ingest);
    const fetched: string[] = [];
    const counting = (source: string, intervalMs?: number): DataProvider => ({
      source, dataTypes: ['assetHeader'], ...(intervalMs ? { intervalMs } : {}), async *items() { fetched.push(source); yield []; },
    });
    give(publisher, [counting('headers'), counting('prices', 15 * MINUTE)]);
    await publisher.round();
    for (let i = 0; i < 4; i += 1) { later(15 * MINUTE); await publisher.round(); }
    expect(fetched.filter((s) => s === 'prices')).toHaveLength(5);
    expect(fetched.filter((s) => s === 'headers')).toHaveLength(2);
    expect(() => publisher.use([counting('fast', 59_999)])).toThrow(/interval under 60 s/);
  });

  it('runs due sources at once, so a slow one does not hold the others back', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest);
    let release: () => void = () => undefined;
    const slow: DataProvider = { source: 'slow', dataTypes: ['assetHeader'], async *items() { await new Promise<void>((r) => { release = r; }); yield [item('US0000000001')]; } };
    give(publisher, [slow, provider('fast', () => [[item('US0000000002')]])]);
    const pass = publisher.round();
    for (let i = 0; i < 20 && !calls.length; i += 1) await new Promise((r) => setImmediate(r));
    expect(calls.map((c) => c.source)).toEqual(['fast']);
    release();
    expect((await pass).map((r) => [r.source, r.accepted])).toEqual([['slow', 1], ['fast', 1]]);
  });

  it('runs one pass at a time', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    const [a, b] = await Promise.all([publisher.round(), publisher.round()]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
  });

  it('starts what is due when it is given providers', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest);
    publisher.use([provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    await new Promise((resolve) => setImmediate(resolve));
    await publisher.round();
    expect(calls).toHaveLength(1);
    publisher.stop();
  });

  it('reads nothing and sends nothing while it holds no provider', async () => {
    const { ingest, calls } = router();
    const { publisher } = publisherOf(ingest);
    publisher.use([]);
    expect(await publisher.round()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses two providers with one source, and a provider with no source or no data types', async () => {
    const { ingest } = router();
    const { publisher } = publisherOf(ingest);
    expect(() => publisher.use([provider('ownera:dtcc', () => []), provider('ownera:dtcc', () => [])])).toThrow(/two providers share the source ownera:dtcc/);
    expect(() => publisher.use([provider('', () => [])])).toThrow(/has no source/);
    expect(() => publisher.use([provider('ownera:dtcc', () => [], undefined, [])])).toThrow(/declares no data types/);
    expect((await publisher.status()).sources).toEqual([]);
  });
});

describe('the item timestamps and the diff', () => {
  it('stamps each item strictly after the timestamp it was last accepted with, whatever the clock says', async () => {
    const { ingest, calls } = router();
    const stamps = { now: 0 };
    const { publisher, later } = publisherOf(ingest, undefined, { now: () => stamps.now });
    let name = 'a';
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001', name)]])]);
    const sent: number[] = [];
    for (const [at, next] of [[1_000, 'b'], [1_000, 'c'], [500, 'd'], [5_000, 'e']] as const) {
      stamps.now = at;
      await publisher.round();
      sent.push(calls[calls.length - 1].timestamps[0]);
      name = next;
      later(HOUR);
    }
    // same clock: one past the last; clock went back: still one past; clock ahead: the clock
    expect(sent).toEqual([1_000, 1_001, 1_002, 5_000]);
  });

  it('keeps an item only once the router accepted it', async () => {
    const { ingest, calls } = router((_s, items) => items.map((s) => (s.item.identifier.identifierValue === 'US0000000002' ? { ...accept(s), status: 'rejected' as const } : accept(s))));
    const { publisher, store, later } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002')]])]);
    await publisher.round();
    expect([...store.items.keys()]).toEqual([JSON.stringify(['ownera:dtcc', 'ISIN', 'US0000000001', 'assetHeader'])]);
    later(HOUR);
    await publisher.round();
    expect(calls[1].isins).toEqual(['US0000000002']);
  });

  it('does not keep an item the router gave no result for, or a result for another data type', async () => {
    const { ingest } = router((_s, items) => items.map((s) => ({ ...accept(s), dataType: 'pricing' })));
    const { publisher, store } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001')]])]);
    expect((await publisher.round())[0]).toMatchObject({ accepted: 0, rejected: 1 });
    expect(store.items.size).toBe(0);
  });

  it('keeps each data type of the same asset apart', async () => {
    const { ingest, calls } = router();
    const { publisher, later } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000001', 'US0000000001', 'pricing')]], undefined, ['assetHeader', 'pricing'])]);
    expect((await publisher.round())[0]).toMatchObject({ changed: 2, accepted: 2 });
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ changed: 0 });
    expect(calls).toHaveLength(1);
  });

  it('sees no change when only the order of the data\'s keys changed', async () => {
    const { ingest, calls } = router();
    const { publisher, later } = publisherOf(ingest);
    let data: Record<string, unknown> = { name: 'Bond', nested: { b: 1, a: [{ y: 2, x: 1 }] } };
    give(publisher, [provider('ownera:dtcc', () => [[{ identifier: { identifierType: 'ISIN', identifierValue: 'US0000000001' }, dataType: 'assetHeader', data }]])]);
    await publisher.round();
    data = { nested: { a: [{ x: 1, y: 2 }], b: 1 }, name: 'Bond' };
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ changed: 0 });
    expect(calls).toHaveLength(1);
  });
});

describe('fields that change on every fetch', () => {
  it('leaves the provider\'s ignoreInDiff paths out of the diff, and still sends them with an item that changed', async () => {
    const sent: Record<string, unknown>[] = [];
    const { ingest, calls } = router((_s, items) => { sent.push(...items.map((s) => s.item.data)); return undefined; });
    const { publisher, store, later } = publisherOf(ingest);
    let name = 'Bond';
    let fetches = 0;
    give(publisher, [{
      source: 'ownera:dtcc',
      dataTypes: ['assetHeader'],
      ignoreInDiff: ['/fetchedAt', '/quotes/*/at'],
      async *items() {
        fetches += 1;
        yield [{ identifier: { identifierType: 'ISIN', identifierValue: 'US0000000001' }, dataType: 'assetHeader', data: { name, fetchedAt: fetches, quotes: [{ px: 1, at: fetches }] } }];
      },
    }]);
    await publisher.round();
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ listed: 1, changed: 0 });
    name = 'Renamed';
    later(HOUR);
    expect((await publisher.round())[0]).toMatchObject({ changed: 1, accepted: 1 });
    expect(calls).toHaveLength(2);
    expect(sent).toEqual([
      { name: 'Bond', fetchedAt: 1, quotes: [{ px: 1, at: 1 }] },
      { name: 'Renamed', fetchedAt: 3, quotes: [{ px: 1, at: 3 }] },
    ]);
    expect([...store.items.values()].map((v) => JSON.parse(v.data))).toEqual([{ name: 'Renamed', quotes: [{ px: 1 }] }]);
  });

  it('refuses an ignoreInDiff path that is not a JSON Pointer', () => {
    const { ingest } = router();
    const { publisher } = publisherOf(ingest);
    expect(() => publisher.use([{ ...provider('ownera:dtcc', () => []), ignoreInDiff: ['fetchedAt'] }])).toThrow(/'fetchedAt' is not a JSON Pointer/);
  });

  it('removes a path at any depth, through every element or key at a *, and leaves the rest and the input alone', () => {
    const data = { a: 1, b: { c: 2, d: 3 }, list: [{ x: 1, y: 2 }, { x: 3, y: 4 }], map: { k1: { t: 1, v: 1 }, k2: { t: 2, v: 2 } }, 'sl/ash': 1 };
    expect(withoutPaths(data, ['/a', '/b/c', '/list/*/y', '/map/*/t', '/sl~1ash', '/missing/deep'])).toEqual({
      b: { d: 3 }, list: [{ x: 1 }, { x: 3 }], map: { k1: { v: 1 }, k2: { v: 2 } },
    });
    expect(data.b).toEqual({ c: 2, d: 3 });
    expect(withoutPaths(data)).toBe(data);
  });
});

describe('what a provider lists', () => {
  it('refuses an item of a data type the provider did not declare, without sending it', async () => {
    const { ingest, calls } = router();
    const { publisher, lines } = publisherOf(ingest);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001'), item('US0000000002', 'x', 'pricing')]])]);
    expect((await publisher.round())[0]).toEqual({ source: 'ownera:dtcc', listed: 2, changed: 1, accepted: 1, rejected: 1 });
    expect(calls[0].isins).toEqual(['US0000000001']);
    expect(lines.find((l) => l.level === 'warn')?.message).toMatch(/ISIN US0000000002 pricing: data type not declared by ownera:dtcc/);
  });

  it('sends an item listed twice in a round once, the first listed, and says so', async () => {
    const { ingest, calls } = router();
    const { publisher, lines } = publisherOf(ingest, 1);
    give(publisher, [provider('ownera:dtcc', () => [[item('US0000000001', 'first')], [item('US0000000001', 'second')]])]);
    expect((await publisher.round())[0]).toMatchObject({ listed: 2, changed: 1, accepted: 1 });
    expect(calls.map((c) => c.isins)).toEqual([['US0000000001']]);
    expect(lines.find((l) => l.level === 'warn')?.message).toMatch(/listed more than once in a round, sent once: ISIN US0000000001 assetHeader/);
  });
});

describe('the schedule', () => {
  const schedule = { intervalMs: HOUR, retryAfterMs: MINUTE, leaseMs: 5 * MINUTE };
  const at = (ms: number) => new Date(ms);

  it('is due at once with no round, an interval after a good round started, and after a capped backoff after failures', () => {
    expect(dueAt([], schedule, at(5))).toEqual(at(5));
    expect(dueAt([{ state: 'done', startedAt: at(0), finishedAt: at(10) }], schedule, at(5))).toEqual(at(HOUR));
    const failed = (n: number) => Array.from({ length: n }, () => ({ state: 'failed' as const, startedAt: at(0), finishedAt: at(100) }));
    expect(dueAt(failed(1), schedule, at(0))).toEqual(at(100 + MINUTE));
    expect(dueAt(failed(3), schedule, at(0))).toEqual(at(100 + 4 * MINUTE));
    expect(dueAt(failed(40), schedule, at(0))).toEqual(at(100 + HOUR));
  });
});

describe('the canonical JSON', () => {
  it('sorts keys at every depth, keeps array order, and drops undefined as JSON does', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { f: 1, e: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"e":2,"f":1}]},"b":1}');
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });
});

describe('the router\'s ingest call', () => {
  const clientOf = (answer: { data?: unknown; error?: unknown; status?: number }) => {
    const posted: { path: string; body: unknown }[] = [];
    const client = { finAPIClient: { apiClient: { POST: async (path: string, init: { body: unknown }) => {
      posted.push({ path, body: init.body });
      return { data: answer.data, error: answer.error, response: { status: answer.status ?? 200 } };
    } } } };
    return { ingest: routerIngest(client as never), posted };
  };

  it('posts one entry per item, with its source and timestamp, and reads each result', async () => {
    const { ingest, posted } = clientOf({ data: { results: [
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000001' }, dataType: 'assetHeader', status: 'accepted' },
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000002' }, dataType: 'pricing', status: 'rejected', error: { code: 1, message: 'bad price' } },
    ] } });
    const results = await ingest('ownera:dtcc', [{ item: item('US0000000001'), timestamp: 10 }, { item: item('US0000000002', 'x', 'pricing'), timestamp: 11 }]);
    expect(results).toEqual([
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000001' }, dataType: 'assetHeader', status: 'accepted' },
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000002' }, dataType: 'pricing', status: 'rejected', reason: 'bad price' },
    ]);
    expect(posted).toEqual([{ path: '/data/assets/ingest', body: { source: 'ownera:dtcc', assets: [
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000001' }, data: [{ dataType: 'assetHeader', data: header('US0000000001'), source: 'ownera:dtcc', timestamp: 10 }] },
      { identifier: { identifierType: 'ISIN', identifierValue: 'US0000000002' }, data: [{ dataType: 'pricing', data: header('x'), source: 'ownera:dtcc', timestamp: 11 }] },
    ] } }]);
  });

  it('throws when the router does not take the batch', async () => {
    const { ingest } = clientOf({ error: { errors: [{ code: 400, message: 'invalid' }] }, status: 400 });
    const refused = await ingest('ownera:dtcc', [{ item: item('US0000000001'), timestamp: 1 }]).catch((e) => e);
    expect(refused).toBeInstanceOf(IngestRefused);
    expect(refused.message).toMatch(/HTTP 400/);
    expect(refused.final).toBe(true);
  });

  it('tells a refusal that would repeat from one worth sending again', () => {
    expect([400, 401, 403, 404, 413, 422].map((s) => new IngestRefused(s, '').final)).toEqual([true, true, true, true, true, true]);
    expect([408, 429, 500, 502, 503, 504].map((s) => new IngestRefused(s, '').final)).toEqual([false, false, false, false, false, false]);
  });
});

describe('a call that must answer in time', () => {
  it('gives the answer, or fails once the time is up', async () => {
    expect(await withTimeout(Promise.resolve('ok'), 1_000, 'the router')).toBe('ok');
    await expect(withTimeout(new Promise(() => undefined), 10, 'the router')).rejects.toThrow('the router did not answer within 0s');
    await expect(withTimeout(Promise.reject(new Error('refused')), 1_000, 'the router')).rejects.toThrow('refused');
  });
});

describe('the feed\'s settings', () => {
  const { logger } = logs();

  it('is off unless the deployment turns it on, daily by default', () => {
    expect(feedSettings({})).toEqual({ enabled: false, intervalMs: 86_400_000 });
    expect(feedSettings({ DATA_FEED_ENABLED: 'true', DATA_FEED_INTERVAL_SECONDS: '300' })).toEqual({ enabled: true, intervalMs: 300_000 });
    expect(feedPublisherFromEnv({}, {} as never, logger, new InMemoryFeedStore())).toBeUndefined();
  });

  it('refuses a switch that is neither true nor false, and an interval under a minute', () => {
    expect(() => feedSettings({ DATA_FEED_ENABLED: 'yes' })).toThrow(/expected true or false/);
    expect(() => feedSettings({ DATA_FEED_INTERVAL_SECONDS: '5' })).toThrow(/60 or more/);
  });

  it('publishes nothing without a router to write to', () => {
    expect(feedPublisherFromEnv({ DATA_FEED_ENABLED: 'true' }, undefined, logger, new InMemoryFeedStore())).toBeUndefined();
    expect(feedPublisherFromEnv({ DATA_FEED_ENABLED: 'true' }, {} as never, logger, new InMemoryFeedStore())).toBeInstanceOf(FeedPublisher);
  });

  it('logs a warning through `warning` when the logger has no `warn`, as the skeleton\'s own does', () => {
    const lines: string[] = [];
    const syslog = { info: () => undefined, error: () => undefined, warning: (m: string) => { lines.push(m); } };
    feedPublisherFromEnv({ DATA_FEED_ENABLED: 'true' }, undefined, syslog, new InMemoryFeedStore());
    expect(lines).toEqual([expect.stringMatching(/no router client/)]);
  });
});
