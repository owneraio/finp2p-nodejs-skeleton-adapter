import {
  BusinessError,
  ErrorCodes,
  OperationStatus,
  TransientError,
  isTransient,
  successfulReceiptOperation,
} from '../../src/models';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import { closeServiceProxy, createServiceProxyWith, jittered, migrateIfNeeded, WorkflowStorage } from '../../src/workflows';
import { errorHandler } from '../../src/routes/errors';
import { FinP2PClient } from '@owneraio/finp2p-client';
import { MockFinP2PServer } from '../support/mock-finp2p-server';
import { Pool } from 'pg';

let mockServer: MockFinP2PServer;
let finP2PClient: FinP2PClient;

beforeAll(async () => {
  mockServer = new MockFinP2PServer();
  const url = await mockServer.start();
  finP2PClient = new FinP2PClient(url, url);
});

afterAll(async () => {
  await mockServer.stop();
});

const receipt = (id: string) => ({
  id,
  asset: { assetId: 'test-asset', assetType: 'finp2p' as const },
  quantity: '100',
  timestamp: Date.now(),
  transactionDetails: {},
  tradeDetails: { executionContext: undefined },
  operationType: 'hold',
} as any);

const fast = (deadlineMs = 10_000) => createServiceProxyWith({ transientRetry: { deadlineMs, initialDelayMs: 20, maxDelayMs: 50 } });

async function waitForStatus(storage: WorkflowStorage, cid: string, status: 'succeeded' | 'failed', timeoutMs = 10_000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const op = await storage.getOperationByCid(cid);
    if (op && op.status === status) return op;
    await setTimeoutPromise(50);
  }
  throw new Error(`Operation ${cid} did not reach '${status}' within ${timeoutMs}ms`);
}

describe('isTransient', () => {
  test('the class, or anything marked transient: true; the cause chain is not searched', () => {
    expect(isTransient(new TransientError('down'))).toBe(true);
    expect(isTransient(Object.assign(new Error('plugin result'), { transient: true }))).toBe(true);
    expect(isTransient({ kind: 'transient', transient: true })).toBe(true);
    expect(isTransient(new Error('down'))).toBe(false);
    expect(isTransient(new BusinessError(4, 'no'))).toBe(false);
    expect(isTransient({ transient: 'yes' })).toBe(false);
    expect(isTransient(Object.assign(new Error('wrapped'), { cause: new TransientError('down') }))).toBe(false);
    expect(isTransient(null)).toBe(false);
    expect(new TransientError('down', { cause: 'econnrefused' }).cause).toBe('econnrefused');
  });
});

describe('jittered', () => {
  test('spreads a wait by 20% either way', () => {
    expect(jittered(1000, () => 0)).toBeCloseTo(800);
    expect(jittered(1000, () => 0.5)).toBeCloseTo(1000);
    expect(jittered(1000, () => 1)).toBeCloseTo(1200);
    const waits = Array.from({ length: 200 }, () => jittered(1000));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(800);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1200 + 1e-9);
    expect(new Set(waits).size).toBeGreaterThan(1);
  });
});

describe('sync transient failure', () => {
  const reply = (err: unknown) => {
    const res: any = { statusCode: 0, body: undefined };
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (body: unknown) => { res.body = body; return res; };
    errorHandler(err, {} as any, res, () => {});
    return res;
  };

  test('answers 503 so the router retries; business stays 200 with its code; other errors stay 500', () => {
    const transient = reply(new TransientError('ledger unreachable'));
    expect(transient.statusCode).toBe(503);
    expect(transient.body.error.message).toBe('ledger unreachable');
    expect(reply(Object.assign(new Error('marked'), { transient: true })).statusCode).toBe(503);
    const business = reply(new BusinessError(4, 'bad signature'));
    expect(business.statusCode).toBe(200);
    expect(business.body.error).toEqual({ code: 4, message: 'bad signature' });
    expect(reply(new Error('boom')).statusCode).toBe(500);
  });
});

describe('proxied transient failure', () => {
  let container = { connectionString: '', storageUser: '', cleanup: () => Promise.resolve() };
  let storage: WorkflowStorage;
  let pool: Pool;

  beforeEach(async () => {
    // @ts-ignore
    container = await global.startPostgresContainer();
    await migrateIfNeeded({
      connectionString: container.connectionString,
      // @ts-ignore
      gooseExecutablePath: await global.whichGoose(),
      migrationListTableName: 'finp2p_nodejs_skeleton_migrations',
      storageUser: container.storageUser,
      schemaName: 'ledger_adapter',
    });
    pool = new Pool({ connectionString: container.connectionString });
    storage = new WorkflowStorage(pool, 'ledger_adapter');
  });

  afterEach(async () => {
    await pool.end();
    await container.cleanup();
  });

  test('stays pending through transient failures, then finalizes the success once', async () => {
    let calls = 0;
    const service = {
      async hold(..._args: any[]): Promise<OperationStatus> {
        calls++;
        if (calls <= 2) throw new TransientError('ECONNREFUSED before submit');
        return successfulReceiptOperation(receipt('hold-1'));
      },
    };
    const proxy = fast()(() => Promise.resolve(), storage, finP2PClient, service, 'hold');

    const pending: any = await proxy.hold('idem-1', 'a', 'b');
    const cid = pending.correlationId;
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(calls).toBe(3);
    expect(done.outputs.receipt.id).toBe('hold-1');
    await setTimeoutPromise(200);
    expect(JSON.stringify(mockServer.getCallback(cid))).toContain('hold-1');
  });

  test('past the deadline it fails with LedgerOperatorActionRequired and the last message', async () => {
    let calls = 0;
    const service = {
      async hold(..._args: any[]): Promise<OperationStatus> {
        calls++;
        // a plain object marked transient, as a plugin without the class would throw
        throw Object.assign(new Error(`DTCC REL unreachable #${calls}`), { kind: 'transient', transient: true });
      },
    };
    const proxy = fast(300)(() => Promise.resolve(), storage, finP2PClient, service, 'hold');

    const pending: any = await proxy.hold('idem-2', 'a', 'b');
    const failed = await waitForStatus(storage, pending.correlationId, 'failed');
    expect(calls).toBeGreaterThan(2);
    expect(failed.outputs.error.code).toBe(ErrorCodes.LedgerOperatorActionRequired);
    expect(failed.outputs.error.code).toBe(7312);
    expect(failed.outputs.error.message).toBe(`the ledger cannot complete this until an operator acts: DTCC REL unreachable #${calls}`);
  });

  test('a restart resumes the retry and keeps the deadline from created_at', async () => {
    for (const [cid, age] of [['recent', '1 second'], ['stale', '1 hour']]) {
      await storage.saveOperation({ cid, method: 'hold', status: 'in_progress', inputs: [`idem-${cid}`], outputs: {} });
      await pool.query(`UPDATE ledger_adapter.operations SET created_at = now() - $2::interval WHERE cid = $1`, [cid, age]);
    }
    const calls = new Map<string, number>();
    const service = {
      async hold(key: string): Promise<OperationStatus> {
        const n = (calls.get(key) ?? 0) + 1;
        calls.set(key, n);
        if (key === 'idem-stale' || n === 1) throw new TransientError(`still down for ${key}`);
        return successfulReceiptOperation(receipt(key));
      },
    };
    // 10-minute deadline: the recent row has time left, the stale one ran out while the adapter was down.
    fast(10 * 60_000)(() => Promise.resolve(), storage, finP2PClient, service, 'hold');

    const recent = await waitForStatus(storage, 'recent', 'succeeded');
    expect(recent.outputs.receipt.id).toBe('idem-recent');
    expect(calls.get('idem-recent')).toBe(2);
    const stale = await waitForStatus(storage, 'stale', 'failed');
    expect(calls.get('idem-stale')).toBe(1);
    expect(stale.outputs.error.code).toBe(7312);
  });

  test('a business error or a plain error is final at once', async () => {
    const calls = { business: 0, plain: 0 };
    const service = {
      async hold(key: string): Promise<OperationStatus> {
        if (key === 'business') { calls.business++; throw new BusinessError(4, 'insufficient balance'); }
        calls.plain++;
        throw new Error('bug');
      },
    };
    const proxy = fast()(() => Promise.resolve(), storage, finP2PClient, service, 'hold');

    const business = await waitForStatus(storage, ((await proxy.hold('business')) as any).correlationId, 'failed');
    expect(business.outputs.error).toEqual({ code: 4, message: 'insufficient balance' });
    const plain = await waitForStatus(storage, ((await proxy.hold('plain')) as any).correlationId, 'failed');
    expect(plain.outputs.error.code).toBe(1);
    expect(plain.outputs.error.message).toBe('Error: bug');
    await setTimeoutPromise(200);
    expect(calls).toEqual({ business: 1, plain: 1 });
  });
});

describe('a proxy replaced by another (an adapter rebuilt on new settings)', () => {
  let container = { connectionString: '', storageUser: '', cleanup: () => Promise.resolve() };
  let storage: WorkflowStorage;
  let pool: Pool;

  beforeEach(async () => {
    // @ts-ignore
    container = await global.startPostgresContainer();
    await migrateIfNeeded({
      connectionString: container.connectionString,
      // @ts-ignore
      gooseExecutablePath: await global.whichGoose(),
      migrationListTableName: 'finp2p_nodejs_skeleton_migrations',
      storageUser: container.storageUser,
      schemaName: 'ledger_adapter',
    });
    pool = new Pool({ connectionString: container.connectionString });
    storage = new WorkflowStorage(pool, 'ledger_adapter');
  });

  afterEach(async () => {
    await pool.end();
    await container.cleanup();
  });

  const until = async (check: () => boolean, timeoutMs = 5_000) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
      await setTimeoutPromise(10);
    }
  };

  test('close stops the old retries, the row stays pending, and the new proxy finishes it once', async () => {
    let oldCalls = 0;
    let newCalls = 0;
    const oldService = { async hold(..._a: any[]): Promise<OperationStatus> { oldCalls++; throw new TransientError('down'); } };
    const newService = { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; return successfulReceiptOperation(receipt('after-close')); } };
    const old = fast(60_000)(() => Promise.resolve(), storage, finP2PClient, oldService, 'hold');
    const { correlationId: cid } = (await old.hold('idem-replaced', 'a')) as any;
    await until(() => oldCalls >= 2);

    await closeServiceProxy(old);
    const stoppedAt = oldCalls;
    expect((await storage.getOperationByCid(cid))?.status).toBe('in_progress');
    await expect(old.hold('idem-other', 'a')).rejects.toThrow('closed service proxy');

    fast(60_000)(() => Promise.resolve(), storage, finP2PClient, newService, 'hold');
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.outputs.receipt.id).toBe('after-close');
    await setTimeoutPromise(200);
    expect(oldCalls).toBe(stoppedAt);
    expect(newCalls).toBe(1);
  });

  test('the new proxy keeps the deadline from the first request', async () => {
    const old = fast(400)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { throw new TransientError('down'); } }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-deadline')) as any;
    await setTimeoutPromise(100);
    await closeServiceProxy(old);
    let newCalls = 0;
    fast(400)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; throw new TransientError('still down'); } }, 'hold');
    const failed = await waitForStatus(storage, cid, 'failed');
    expect(failed.outputs.error.code).toBe(7312);
    const created = (await storage.getOperationByCid(cid))!.created_at as Date;
    expect(Date.now() - created.getTime()).toBeLessThan(2_000);
    expect(newCalls).toBeGreaterThan(0);
  });

  test('an attempt running at close finalizes its answer, and the new proxy does not run the row again', async () => {
    let release!: (s: OperationStatus) => void;
    let oldCalls = 0;
    let newCalls = 0;
    const old = fast(60_000)(() => Promise.resolve(), storage, finP2PClient, {
      hold(..._a: any[]): Promise<OperationStatus> { oldCalls++; return new Promise(r => { release = r; }); },
    }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-inflight')) as any;
    await until(() => oldCalls === 1);

    let closed = false;
    const closing = closeServiceProxy(old).then(() => { closed = true; });
    // The new proxy starts before the old one has finished closing.
    fast(60_000)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; return successfulReceiptOperation(receipt('second')); } }, 'hold');
    await setTimeoutPromise(200);
    expect(closed).toBe(false);
    expect(newCalls).toBe(0);

    release(successfulReceiptOperation(receipt('first')));
    await closing;
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.outputs.receipt.id).toBe('first');
    await setTimeoutPromise(300);
    expect(newCalls).toBe(0);
  });

  test('an attempt running at close that fails transiently is not retried by the old proxy; the new one runs it', async () => {
    let fail!: (e: unknown) => void;
    let oldCalls = 0;
    let newCalls = 0;
    const old = fast(60_000)(() => Promise.resolve(), storage, finP2PClient, {
      hold(..._a: any[]): Promise<OperationStatus> { oldCalls++; return new Promise((_r, j) => { fail = j; }); },
    }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-inflight-transient')) as any;
    await until(() => oldCalls === 1);

    const closing = closeServiceProxy(old);
    fast(60_000)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; return successfulReceiptOperation(receipt('by-new')); } }, 'hold');
    fail(new TransientError('no answer'));
    await closing;
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.outputs.receipt.id).toBe('by-new');
    expect(oldCalls).toBe(1);
    expect(newCalls).toBe(1);
  });

  test('a duplicate request while retrying gets the same operation, with no second run', async () => {
    let calls = 0;
    const proxy = fast(60_000)(() => Promise.resolve(), storage, finP2PClient, {
      async hold(..._a: any[]): Promise<OperationStatus> {
        calls++;
        if (calls <= 3) throw new TransientError('down');
        return successfulReceiptOperation(receipt('once'));
      },
    }, 'hold');
    const first: any = await proxy.hold('idem-dup', 'a');
    await until(() => calls >= 1);
    const second: any = await proxy.hold('idem-dup', 'a');
    expect(second.correlationId).toBe(first.correlationId);
    await waitForStatus(storage, first.correlationId, 'succeeded');
    await setTimeoutPromise(300);
    expect(calls).toBe(4);
    const third: any = await proxy.hold('idem-dup', 'a');
    expect(third.receipt?.id ?? third.outputs?.receipt?.id).toBe('once');
  });

  test('a new proxy built while the old one still retries waits for it, and runs the row once the old one is closed', async () => {
    let oldCalls = 0;
    let newCalls = 0;
    const old = fast(60_000)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { oldCalls++; throw new TransientError('down'); } }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-overlap')) as any;
    await until(() => oldCalls >= 2);

    // As an adapter does on new settings: the new proxy first, then the old one closed.
    fast(60_000)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; return successfulReceiptOperation(receipt('after-overlap')); } }, 'hold');
    await setTimeoutPromise(300);
    expect(newCalls).toBe(0);
    expect((await storage.getOperationByCid(cid))?.status).toBe('in_progress');

    await closeServiceProxy(old);
    const stoppedAt = oldCalls;
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.outputs.receipt.id).toBe('after-overlap');
    await setTimeoutPromise(200);
    expect(oldCalls).toBe(stoppedAt);
    expect(newCalls).toBe(1);
  });

  test('a new proxy that is closed while it waits (its settings failed to start) stops at once; the old one goes on', async () => {
    let oldCalls = 0;
    let newCalls = 0;
    const old = fast(60_000)(() => Promise.resolve(), storage, finP2PClient, {
      async hold(..._a: any[]): Promise<OperationStatus> {
        oldCalls++;
        if (oldCalls < 6) throw new TransientError('down');
        return successfulReceiptOperation(receipt('by-old'));
      },
    }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-failed-start')) as any;
    await until(() => oldCalls >= 1);

    const replacement = fast(60_000)(() => Promise.resolve(), storage, finP2PClient,
      { async hold(..._a: any[]): Promise<OperationStatus> { newCalls++; return successfulReceiptOperation(receipt('by-new')); } }, 'hold');
    await setTimeoutPromise(100);
    const started = Date.now();
    await closeServiceProxy(replacement);
    expect(Date.now() - started).toBeLessThan(500);

    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.outputs.receipt.id).toBe('by-old');
    expect(newCalls).toBe(0);
  });

  test('an attempt held open on purpose is let go on close with a transient error, and stays pending past its deadline', async () => {
    let letGo!: () => void;
    const old = fast(100)(() => Promise.resolve(), storage, finP2PClient, {
      hold(..._a: any[]): Promise<OperationStatus> { return new Promise((_r, reject) => { letGo = () => reject(new TransientError('closing; left for an operator')); }); },
    }, 'hold');
    const { correlationId: cid } = (await old.hold('idem-held-open')) as any;
    await until(() => !!letGo);
    await setTimeoutPromise(300);
    const closing = closeServiceProxy(old);
    letGo();
    await closing;
    await setTimeoutPromise(200);
    expect((await storage.getOperationByCid(cid))?.status).toBe('in_progress');
  });

  test('closing a proxy that never ran anything resolves at once', async () => {
    const proxy = fast()(() => Promise.resolve(), storage, finP2PClient, { async hold(..._a: any[]): Promise<OperationStatus> { return successfulReceiptOperation(receipt('x')); } }, 'hold');
    await closeServiceProxy(proxy);
    await closeServiceProxy({});
  });
});
