import {
  BusinessError,
  ErrorCodes,
  OperationStatus,
  TransientError,
  isTransient,
  StepBusyError,
  successfulReceiptOperation,
} from '../../src/models';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import { createServiceProxyWith, jittered, migrateIfNeeded, WorkflowStorage } from '../../src/workflows';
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
    expect(isTransient(new StepBusyError('held elsewhere', 100))).toBe(true);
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

  test("sub_status is 'retrying' while a retry waits and cleared on completion; operationStatus stays pending", async () => {
    let up = false;
    let calls = 0;
    const service = {
      async hold(_key: string): Promise<OperationStatus> {
        calls++;
        if (!up) throw new TransientError(`REL unreachable #${calls}`);
        return successfulReceiptOperation(receipt('hold-s'));
      },
      async transfer(_key: string): Promise<OperationStatus> {
        return new Promise(() => {}); // still running its first attempt
      },
      async operationStatus(_cid: string): Promise<any> {},
    };
    const proxy = fast()(() => Promise.resolve(), storage, finP2PClient, service, 'hold', 'transfer');

    const running: any = await proxy.transfer('idem-r');
    const pending: any = await proxy.hold('idem-s');
    const cid = pending.correlationId;
    let row: any;
    for (let i = 0; i < 100 && row?.sub_status !== 'retrying'; i++) {
      await setTimeoutPromise(20);
      row = await storage.getOperationByCid(cid);
    }
    expect(row.status).toBe('in_progress');
    expect(row.sub_status).toBe('retrying');
    expect((await proxy.operationStatus(cid)).type).toBe('pending');
    const other = await storage.getOperationByCid(running.correlationId);
    expect(other!.status).toBe('in_progress');
    expect(other!.sub_status).toBeNull();

    up = true;
    const done = await waitForStatus(storage, cid, 'succeeded');
    expect(done.sub_status).toBeNull();
  });

  test('a run out of retries clears sub_status too', async () => {
    const service = { async hold(_key: string): Promise<OperationStatus> { throw new TransientError('down'); } };
    const proxy = fast(200)(() => Promise.resolve(), storage, finP2PClient, service, 'hold');
    const failed = await waitForStatus(storage, ((await proxy.hold('idem-x')) as any).correlationId, 'failed');
    expect(failed.outputs.error.code).toBe(7312);
    expect(failed.sub_status).toBeNull();
  });

  test('waits at least retryAfterMs, e.g. a step held elsewhere until its claim ages out', async () => {
    const at: number[] = [];
    const service = {
      async hold(_key: string): Promise<OperationStatus> {
        at.push(Date.now());
        if (at.length === 1) throw new StepBusyError('held by another process', 500);
        return successfulReceiptOperation(receipt('hold-b'));
      },
    };
    const proxy = fast()(() => Promise.resolve(), storage, finP2PClient, service, 'hold');
    await waitForStatus(storage, ((await proxy.hold('idem-b')) as any).correlationId, 'succeeded');
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(480); // backoff alone would be ~20 ms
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
