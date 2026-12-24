import { rehydrateEip712Definitions } from '../models';
import {
  OperationStatus,
  CommonService,
  pendingPlan,
  pendingAssetCreation,
  pendingDepositOperation,
  pendingReceiptOperation,
  TokenService,
  failedAssetCreation,
  PlanApprovalService,
  rejectedPlan,
  failedReceiptOperation,
  pendingSwapOperation,
  failedSwapOperation,
  EscrowService,
  PaymentService,
  failedDepositOperation,
  NetworkAccountService,
  pendingAccountOperation,
  failedAccountOperation,
  OperationResponseStrategy,
  OperationMetadata,
  withMoveDestinationAsset,
  Asset,
  BusinessError,
  ErrorCodes,
  isTransient,
} from '../models';
import { setTimeout as sleep } from 'node:timers/promises';
import { Operation as StorageOperation, WorkflowStorage, generateCid } from './storage';
import { operationStatusToAPI } from '../routes/mapping';
import { FinP2PClient } from '@owneraio/finp2p-client';
import { logger } from '../helpers';

const dbStatus = <
  T extends
  | { type: 'success' | 'pending' | 'failure' }
  | { type: 'approved' | 'rejected' | 'pending' },
>(
    obj: T,
  ): StorageOperation['status'] => {
  switch (obj.type) {
    case 'success':
    case 'approved':
      return 'succeeded';
    case 'pending':
      return 'in_progress';
    case 'failure':
    default:
      return 'failed';
  }
};


/**
 * Makes method names compiletime safe by adding `keyof` constraint. Better than using string literals
 */
const compiletimeMethodName = <T>(methodName: keyof T): string => String(methodName);

/**
 * Depending on the method name it will provide the proper return object. Can return either `pending` or `error` state depending on args
 */
const wrappedResponse = (methodName: string, opMetadata: OperationMetadata | undefined, args: [cid: string] | [cid: string, errorCode: number, errorMessage: string]): OperationStatus => {
  const pendingOrError = <R>(pending: (cid: string) => R, error: (cid: string, errorCode: number, errorMessage: string) => R): R => {
    if (args.length === 1) {
      return pending(...args);
    } else {
      return error(...args);
    }
  };

  switch (methodName) {
    case compiletimeMethodName<TokenService>('createAsset'):
      return pendingOrError(cid => pendingAssetCreation(cid, opMetadata), (cid, code, message) => failedAssetCreation(code, message));
    case compiletimeMethodName<TokenService>('issue'):
    case compiletimeMethodName<TokenService>('transfer'):
    case compiletimeMethodName<TokenService>('redeem'):
    case compiletimeMethodName<TokenService>('move'):
    case compiletimeMethodName<EscrowService>('hold'):
    case compiletimeMethodName<EscrowService>('release'):
    case compiletimeMethodName<EscrowService>('rollback'):
    case compiletimeMethodName<EscrowService>('authorize'):
    case compiletimeMethodName<EscrowService>('revertAuthorize'):
    case compiletimeMethodName<PaymentService>('payout'):
      return pendingOrError(cid => pendingReceiptOperation(cid, opMetadata), (cid, code, message) => failedReceiptOperation(code, message));
    case compiletimeMethodName<TokenService>('swap'):
      return pendingOrError(cid => pendingSwapOperation(cid, opMetadata), (cid, code, message) => failedSwapOperation(code, message));
    case compiletimeMethodName<PlanApprovalService>('approvePlan'):
    case compiletimeMethodName<PlanApprovalService>('proposeCancelPlan'):
    case compiletimeMethodName<PlanApprovalService>('proposeResetPlan'):
    case compiletimeMethodName<PlanApprovalService>('proposeInstructionApproval'):
      return pendingOrError(cid => pendingPlan(cid, opMetadata), (cid, code, message) => rejectedPlan(code, message));
    case compiletimeMethodName<PaymentService>('getDepositInstruction'):
      return pendingOrError(cid => pendingDepositOperation(cid, opMetadata), (cid, code, message) => failedDepositOperation(code, message));
    case compiletimeMethodName<NetworkAccountService>('createAccount'):
    case compiletimeMethodName<NetworkAccountService>('removeAccount'):
      return pendingOrError(cid => pendingAccountOperation(cid, opMetadata), (cid, code, message) => failedAccountOperation(cid, code, message));
    default:
      throw new Error(`Unknown proxied method '${methodName}' — add it to wrappedResponse()`);
  }
};

/**
 * Persist result to DB, then send callback to router.
 * Only sends the callback if the DB write succeeds — otherwise the row
 * stays in_progress and will be replayed on restart, which is correct.
 */
/**
 * Extract loggable fields from an error.
 * Plain Error has non-enumerable `message`/`stack` so JSON.stringify produces `{}`.
 * Axios/fetch errors carry extra details (status, response body) we want to surface.
 */
function describeError(err: unknown): Record<string, unknown> {
  if (err === null || err === undefined) return { error: String(err) };
  if (typeof err !== 'object') return { error: String(err) };

  const e = err as any;
  const out: Record<string, unknown> = {};
  if (e.name) out.name = e.name;
  if (e.message) out.message = e.message;
  if (e.code) out.code = e.code;
  if (typeof e.status === 'number') out.status = e.status;
  if (typeof e.statusCode === 'number') out.statusCode = e.statusCode;

  // Axios-style: err.response.{status,statusText,data}
  if (e.response) {
    const r = e.response;
    out.response = {
      status: r.status,
      statusText: r.statusText,
      data: r.data,
    };
  }
  // openapi-fetch style: err.cause might carry Response or body
  if (e.cause) {
    out.cause = describeError(e.cause);
  }
  // Request context (URL, method) if available
  if (e.config) {
    out.request = { url: e.config.url, method: e.config.method };
  }
  if (e.stack) {
    // Keep only the first few frames to avoid log noise
    out.stack = String(e.stack).split('\n').slice(0, 6).join('\n');
  }
  // Fallback: if nothing surfaced, preserve the raw JSON
  if (Object.keys(out).length === 0) {
    try {
      out.raw = JSON.stringify(err);
    } catch {
      out.raw = String(err);
    }
  }
  return out;
}

async function finalize(
  storage: WorkflowStorage,
  finP2PClient: FinP2PClient | undefined,
  cid: string,
  status: StorageOperation['status'],
  outputs: OperationStatus,
): Promise<void> {
  try {
    await storage.completeOperation(cid, status, outputs);
  } catch (err) {
    logger.error('Failed to persist operation result — skipping callback so restart can retry', { cid, ...describeError(err) });
    return;
  }
  if (finP2PClient) {
    const callbackPayload = operationStatusToAPI(outputs);
    logger.debug('Sending callback to router', { cid, status, outputsType: (outputs as any)?.type });
    try {
      const result = await finP2PClient.sendCallback(cid, callbackPayload);
      // openapi-fetch returns { data, error, response } instead of throwing on HTTP errors
      const httpError = (result as any)?.error;
      if (httpError) {
        const response = (result as any)?.response;
        logger.error('Callback rejected by router (HTTP error)', {
          cid,
          status: response?.status,
          statusText: response?.statusText,
          error: httpError,
          payload: callbackPayload,
        });
      }
    } catch (err) {
      logger.error('Failed to send callback to router', {
        cid,
        ...describeError(err),
        payload: callbackPayload,
      });
    }
  }
}

/**
 * Execute a service method and finalize the result (persist + callback).
 * Catches both sync throws and async rejections from the method.
 * Used by both crash recovery and the live proxy path.
 */
/**
 * The deferred half of what the `/assets/move` route does synchronously: a move that
 * went pending and completes here still needs its destination binding named, or
 * `receiptToAPI` infers it from the source and the router rejects the callback with
 * 4001. `destinationAsset` is argument index 5 of `TokenService.move`, and the replayed
 * inputs carry it too, so a move finished after a restart is covered as well.
 *
 * This is the one place the generic proxy knows a method by name beyond
 * `wrappedResponse`. It is kept to a guard that does nothing for every other method,
 * and `withMoveDestinationAsset` declines to touch a receipt that already names one.
 */
function nameMoveDestination(methodName: string, args: any[], outputs: OperationStatus): OperationStatus {
  if (methodName !== compiletimeMethodName<TokenService>('move')) return outputs;
  if (outputs.operation !== 'receipt') return outputs;
  const destinationAsset = args[5];
  if (!destinationAsset) return outputs;
  return withMoveDestinationAsset(outputs, destinationAsset as Asset);
}

/** How a proxied operation retries a transient failure (see `TransientError`). */
export interface TransientRetryOptions {
  /** Retries stop this long after the operation was first recorded (its created_at),
   *  so a restart does not reset the budget. Default 10 minutes. */
  deadlineMs?: number;
  /** First wait between attempts, doubled each time. Default 1 s. */
  initialDelayMs?: number;
  /** Longest wait between attempts. Default 60 s. */
  maxDelayMs?: number;
}

export interface ServiceProxyOptions {
  transientRetry?: TransientRetryOptions;
}

export const DEFAULT_TRANSIENT_DEADLINE_MS = 10 * 60_000;
const DEFAULT_TRANSIENT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_TRANSIENT_MAX_DELAY_MS = 60_000;
/** Each wait is spread by this fraction either way, so operations that failed together
 *  don't all hit a recovering ledger at the same moment. */
const JITTER = 0.2;

/** `ms` spread uniformly by ±20%. */
export const jittered = (ms: number, random: () => number = Math.random): number => ms * (1 - JITTER + 2 * JITTER * random());

type TransientRetry = Required<TransientRetryOptions>;

const transientRetryOf = (options: TransientRetryOptions = {}): TransientRetry => ({
  deadlineMs: options.deadlineMs ?? DEFAULT_TRANSIENT_DEADLINE_MS,
  initialDelayMs: options.initialDelayMs ?? DEFAULT_TRANSIENT_INITIAL_DELAY_MS,
  maxDelayMs: options.maxDelayMs ?? DEFAULT_TRANSIENT_MAX_DELAY_MS,
});

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)) || String(error);

/**
 * Run the method until it gives an answer, then finalize it (persist + callback).
 *
 * A transient throw (`isTransient`) means nothing reached the ledger, so the operation
 * stays in_progress and the same (method, inputs) runs again with jittered backoff, each
 * failure logged at warning. Past the
 * deadline, counted from the row's created_at, it fails with
 * `ErrorCodes.LedgerOperatorActionRequired` and the last message. A `BusinessError`
 * fails at once with its own code; any other throw fails at once with code 1.
 *
 * Once `stop` is aborted (the proxy was closed) no new attempt starts: the operation
 * stays in_progress for whoever serves it next. An attempt already running still
 * finalizes the answer it gives, unless that answer is transient, even past the
 * deadline: the next proxy decides then. So a service that holds an attempt open on
 * purpose (waiting for an operator) can let it go on close by throwing a transient error.
 */
async function executeAndFinalize(
  method: Function,
  args: any[],
  methodName: string,
  cid: string,
  createdAt: Date | undefined,
  opMetadata: OperationMetadata | undefined,
  storage: WorkflowStorage,
  finP2PClient: FinP2PClient | undefined,
  retry: TransientRetry,
  stop: AbortSignal,
): Promise<void> {
  const deadline = (createdAt instanceof Date ? createdAt.getTime() : Date.now()) + retry.deadlineMs;
  let delay = retry.initialDelayMs;
  for (let attempt = 1; ; attempt++) {
    if (stop.aborted) return;
    try {
      const outputs: OperationStatus = await method(...args);
      await finalize(storage, finP2PClient, cid, dbStatus(outputs), nameMoveDestination(methodName, args, outputs));
      return;
    } catch (error: any) {
      if (isTransient(error)) {
        // Closed: the row stays in_progress for the proxy that serves it next, whatever the deadline.
        if (stop.aborted) return;
        const left = deadline - Date.now();
        if (left > 0) {
          const wait = Math.max(0, Math.min(jittered(delay), left));
          logger.warning('Operation failed transiently, retrying', {
            method: methodName, cid, attempt, retryInMs: Math.round(wait), reason: messageOf(error), ...describeError(error),
          });
          try {
            await sleep(wait, undefined, { signal: stop });
          } catch {
            return;
          }
          delay = Math.min(delay * 2, retry.maxDelayMs);
          continue;
        }
        logger.error('Operation still failing transiently past its retry deadline', {
          method: methodName, cid, attempt, reason: messageOf(error), ...describeError(error),
        });
        const message = `the ledger cannot complete this until an operator acts: ${messageOf(error)}`;
        await finalize(storage, finP2PClient, cid, 'failed',
          wrappedResponse(methodName, opMetadata, [cid, ErrorCodes.LedgerOperatorActionRequired, message]));
        return;
      }
      logger.error('Operation failed', { method: methodName, cid, ...describeError(error) });
      const [code, message] = error instanceof BusinessError ? [error.code, error.message] : [1, String(error)];
      await finalize(storage, finP2PClient, cid, 'failed', wrappedResponse(methodName, opMetadata, [cid, code, message]));
      return;
    }
  }
}

/**
 * JSON.stringify drops the EIP-712 declaration (it hangs off the type map
 * non-enumerably), so an operation replayed after a restart would reach the
 * adapter with the map alone. Rebuild it on the way back in. The stored bytes
 * are untouched, so the `(method, inputs)` dedupe key is unchanged.
 */
const rehydrateInputs = (inputs: any): any => {
  if (Array.isArray(inputs)) {
    return inputs.map(rehydrateInputs);
  }
  if (inputs === null || typeof inputs !== 'object') {
    return inputs;
  }
  if (inputs.type === 'EIP712' && inputs.types && typeof inputs.types === 'object') {
    return { ...inputs, types: rehydrateEip712Definitions(inputs.types, inputs.domain) };
  }
  return Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, rehydrateInputs(v)]));
};

/** What a proxy is running, so `closeServiceProxy` can stop it and wait for it. */
interface ProxyRuns {
  ready: Promise<unknown>;
  stop: AbortController;
  running: Set<Promise<void>>;
}

const runsOf = new WeakMap<object, ProxyRuns>();

/**
 * The run of each operation in this process, by cid, and the proxy that runs it. An
 * adapter rebuilt on new settings builds its new proxy, which replays the pending rows,
 * while the old proxy may still be running them. So a run waits for another proxy's run
 * of the same row to end (the old proxy is closed next, which ends it), then runs only if
 * the row is still in_progress. One operation never runs twice at once in this process.
 * The wait ends early if the waiting proxy is itself closed.
 */
const runOf = new Map<string, { run: Promise<void>; by: ProxyRuns }>();

const abortedOf = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

function startRun(cid: string, storage: WorkflowStorage, runs: ProxyRuns, execute: () => Promise<void>): void {
  const before = runOf.get(cid);
  if (before?.by === runs) return;
  const run: Promise<void> = (async () => {
    if (before) {
      await Promise.race([before.run, abortedOf(runs.stop.signal)]);
      if (runs.stop.signal.aborted) return;
      const row = await storage.getOperationByCid(cid);
      if (row?.status !== 'in_progress') return;
    }
    await execute();
  })()
    .catch((error) => logger.error('Operation run failed', { cid, ...describeError(error) }))
    .finally(() => {
      if (runOf.get(cid)?.run === run) runOf.delete(cid);
      runs.running.delete(run);
    });
  runOf.set(cid, { run, by: runs });
  runs.running.add(run);
}

/**
 * Stop a proxy from `createServiceProxy`/`createServiceProxyWith` before another one
 * takes its place (an adapter rebuilt on new settings). Waiting retries stop at once and
 * their operations stay in_progress, for the next proxy to replay with their original
 * deadlines. An attempt already running is waited for, and its answer is finalized
 * unless it is transient. Calls after this are refused. Resolves when nothing of this
 * proxy runs any more.
 */
export async function closeServiceProxy(proxy: object): Promise<void> {
  const runs = runsOf.get(proxy);
  if (!runs) return;
  runs.stop.abort();
  await runs.ready.catch(() => undefined);
  while (runs.running.size) await Promise.all([...runs.running]);
}

/** `createServiceProxy` with options, e.g. `createServiceProxyWith({ transientRetry: { deadlineMs } })(...)`. */
export const createServiceProxyWith = (options: ServiceProxyOptions) => <T extends object>(
  migrationJob: () => Promise<void>,
  storage: WorkflowStorage,
  finP2PClient: FinP2PClient | undefined,
  service: T,
  ...methodsToProxy: (keyof T)[]
): T => {
  const retry = transientRetryOf(options.transientRetry);
  const opMetadata: OperationMetadata | undefined = finP2PClient ? { responseStrategy: 'callback' } : undefined;
  const runs: ProxyRuns = { ready: Promise.resolve(), stop: new AbortController(), running: new Set() };
  const { stop } = runs;

  // Wait for migrations, then replay pending operations (crash recovery). `ready` waits
  // until the pending rows are read (not until they finish), so a live call can't save
  // a row the replay then picks up and runs a second time.
  const ready = runs.ready = migrationJob().then(() => Promise.all(methodsToProxy.map(async (m) => {
    const raw = service[m];
    if (typeof raw !== 'function') return;
    const method = raw.bind(service);

    let operations;
    try {
      operations = await storage.getPendingOperations(String(m));
    } catch (error) {
      logger.error('Failed to fetch pending operations', { error });
      return;
    }
    if (stop.signal.aborted) return;
    for (const op of operations) {
      startRun(op.cid, storage, runs, () => executeAndFinalize(
        method, rehydrateInputs(op.inputs), op.method, op.cid, op.created_at, opMetadata, storage, finP2PClient, retry, stop.signal,
      ));
    }
  })));

  const getOperationStatusMethod: keyof CommonService = 'operationStatus';

  const proxy = new Proxy(service, {
    get(target: T, prop: string | symbol, receiver: any) {
      if (String(prop) === getOperationStatusMethod) {
        return async function (this: any, ...args: any[]) {
          await ready;
          if (args.length !== 1) throw new Error('Expected only 1 argument. Did the interface got changed?');
          const cid = args[0];
          if (typeof cid !== 'string') throw new Error('Expected string argument. Did the interface got changed?');

          const operation = await storage.getOperationByCid(cid);
          if (operation === undefined) throw new Error(`Operation with following cid not found: ${cid}`);

          return operation.outputs;
        };
      }

      const originalMethod = target[prop as keyof T];

      if (typeof originalMethod !== 'function') {
        return originalMethod;
      }

      const m = methodsToProxy.find((m) => m === String(prop));
      if (!m) {
        return originalMethod;
      }
      return async function (this: any, ...args: any[]) {
        await ready;
        if (stop.signal.aborted) throw new Error(`${String(prop)} was called on a closed service proxy`);

        const correlationId = generateCid();
        const pendingPlaceholder = wrappedResponse(String(prop), opMetadata, [correlationId]);

        const [storageOperation, inserted] = await storage.saveOperation({
          inputs: args, // <- already contains idempotency key
          method: String(prop),
          outputs: pendingPlaceholder,
          cid: correlationId,
          status: 'in_progress',
        });

        if (!inserted) {
          return storageOperation.outputs;
        }

        // Fire-and-forget: execute in background, finalize handles errors
        const bound = originalMethod.bind(this === receiver ? target : this);
        startRun(correlationId, storage, runs, () => executeAndFinalize(
          bound, args, String(prop), correlationId, storageOperation.created_at, opMetadata, storage, finP2PClient, retry, stop.signal,
        ));

        return pendingPlaceholder;
      };
    },
  });
  runsOf.set(proxy, runs);
  return proxy;
};

export function createServiceProxy<T extends object>(
  migrationJob: () => Promise<void>,
  storage: WorkflowStorage,
  finP2PClient: FinP2PClient | undefined,
  service: T,
  ...methodsToProxy: (keyof T)[]
): T {
  return createServiceProxyWith({})(migrationJob, storage, finP2PClient, service, ...methodsToProxy);
}
