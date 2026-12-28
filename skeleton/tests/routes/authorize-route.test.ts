import express from 'express';
import { Server } from 'http';
import axios from 'axios';
import { register } from '../../src/routes/routes';
import { createServiceProxy, WorkflowStorage } from '../../src/workflows';
import {
  Asset,
  CommonService,
  Destination,
  EscrowService,
  ExecutionContext,
  HealthService,
  PaymentService,
  PlanApprovalService,
  Receipt,
  ReceiptOperation,
  RelatedInstruction,
  Signature,
  Source,
  SwapOperation,
  TokenService,
} from '../../src/models';
import { components } from '../../src/routes/model-gen';

const finId = (n: string) => n.padEnd(66, '0');
const ledgerIdentifier = {
  assetIdentifierType: 'CAIP-19', network: 'eip155:1', standard: 'ERC20', tokenId: '0x01',
} as const;

const SELLER = finId('01');
const BUYER = finId('02');
const SELLER_ASSET = 'org1:102:asset';
const BUYER_ASSET = 'org2:102:asset';
const SELLER_CASH = 'org1:102:cash';
const BUYER_CASH = 'org2:102:cash';
const DEADLINE = 1771200000;

const apiAsset = (resourceId: string): components['schemas']['asset'] => ({ resourceId, ledgerIdentifier });

const legAccount = (fid: string, org: string, assetId: string): components['schemas']['ledgerAccountAsset'] => ({
  finp2pAccount: {
    account: { type: 'finId', finId: fid, orgId: org, custodian: { orgId: org } },
    asset: { id: assetId, ledgerIdentifier },
  },
});

const signature: components['schemas']['signature'] = {
  template: { type: 'hashList', hashGroups: [], hash: '' },
  signature: '0xsig',
  hashFunc: 'sha3-256',
} as any;

const relatedInstruction: components['schemas']['relatedSwapInstruction'] = {
  type: 'swap',
  swapOperationId: 'swap-op-1',
  asset: {
    source: { ...legAccount(SELLER, 'org1', SELLER_ASSET), networkAccount: { type: 'walletAccount', address: '0xaaa' } },
    destination: legAccount(BUYER, 'org2', BUYER_ASSET),
    amount: '10',
  },
  settlement: {
    source: legAccount(BUYER, 'org2', BUYER_CASH),
    destination: legAccount(SELLER, 'org1', SELLER_CASH),
    amount: '100',
  },
  deadline: DEADLINE,
};

const authorizeBody: components['schemas']['AuthorizeOperationRequest'] = {
  nonce: '0xnonce',
  operationId: 'auth-op-1',
  source: { finId: SELLER, asset: apiAsset(SELLER_ASSET) },
  destination: { finId: BUYER, asset: apiAsset(BUYER_ASSET) },
  quantity: '10',
  expiry: DEADLINE,
  signature,
  executionContext: { executionPlanId: 'plan-1', instructionSequenceNumber: 2 },
  relatedInstruction,
};

const rollbackBody: components['schemas']['RollbackOperationRequest'] = {
  operationId: 'swap-op-1',
  source: { finId: SELLER, asset: apiAsset(SELLER_ASSET) },
  quantity: '0',
  executionContext: { executionPlanId: 'plan-1', instructionSequenceNumber: 5 },
};

const receipt = (operationType: Receipt['operationType'], source: Source, asset: Asset, quantity: string,
  exCtx: ExecutionContext | undefined): Receipt => ({
  id: `r-${operationType}`,
  asset,
  source,
  destination: undefined,
  quantity,
  operationType,
  tradeDetails: { executionContext: exCtx },
  transactionDetails: { transactionId: `tx-${operationType}`, operationId: undefined },
  proof: undefined,
  timestamp: 0,
});

type AuthorizeCall = {
  idempotencyKey: string; nonce: string; source: Source; destination: Destination | undefined; asset: Asset;
  quantity: string; signature: Signature; operationId: string; expiry: number | undefined;
  relatedInstruction: RelatedInstruction; exCtx: ExecutionContext | undefined;
};

/** An EscrowService with the 2 optional methods. It records each call with all its arguments. */
class AuthorizingEscrowService {
  authorizeCalls: AuthorizeCall[] = [];

  revertCalls: any[][] = [];

  rollbackCalls: any[][] = [];

  async hold(): Promise<ReceiptOperation> {
    throw new Error('not used');
  }

  async release(): Promise<ReceiptOperation> {
    throw new Error('not used');
  }

  async rollback(...args: any[]): Promise<ReceiptOperation> {
    this.rollbackCalls.push(args);
    const [, source, asset, quantity, , exCtx] = args;
    return { operation: 'receipt', type: 'success', receipt: receipt('release', source, asset, quantity, exCtx) };
  }

  async authorize(idempotencyKey: string, nonce: string, source: Source, destination: Destination | undefined, asset: Asset,
    quantity: string, sgn: Signature, operationId: string, expiry: number | undefined,
    relatedInstruction: RelatedInstruction, exCtx: ExecutionContext | undefined): Promise<ReceiptOperation> {
    this.authorizeCalls.push({
      idempotencyKey, nonce, source, destination, asset, quantity, signature: sgn, operationId, expiry, relatedInstruction, exCtx,
    });
    return { operation: 'receipt', type: 'success', receipt: receipt('authorize', source, asset, quantity, exCtx) };
  }

  async revertAuthorize(...args: any[]): Promise<ReceiptOperation> {
    this.revertCalls.push(args);
    const [, source, asset, quantity, , exCtx] = args;
    return { operation: 'receipt', type: 'success', receipt: receipt('revertAuthorize', source, asset, quantity, exCtx) };
  }
}

/** An EscrowService of an adapter without AUTHORIZE: only the 3 required methods. */
class PlainEscrowService {
  rollbackCalls: any[][] = [];

  async hold(): Promise<ReceiptOperation> {
    throw new Error('not used');
  }

  async release(): Promise<ReceiptOperation> {
    throw new Error('not used');
  }

  async rollback(...args: any[]): Promise<ReceiptOperation> {
    this.rollbackCalls.push(args);
    const [, source, asset, quantity, , exCtx] = args;
    return { operation: 'receipt', type: 'success', receipt: receipt('release', source, asset, quantity, exCtx) };
  }
}

/** A TokenService that records the arguments of each swap call. */
class SwappingTokenService {
  swapCalls: any[][] = [];

  async swap(...args: any[]): Promise<SwapOperation> {
    this.swapCalls.push(args);
    return { operation: 'swap', type: 'pending', correlationId: 'cid-1', metadata: undefined };
  }
}

const stub = <T>() => ({} as T);

describe('AUTHORIZE routes', () => {
  let server: Server;
  let base: string;

  const mount = async (escrowService: unknown, tokenService: unknown = stub<TokenService>()) => {
    const app = express();
    app.use(express.json());
    register(app, tokenService as TokenService, escrowService as EscrowService, stub<CommonService>(),
      stub<HealthService>(), stub<PaymentService>(), stub<PlanApprovalService>());
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
        resolve();
      });
    });
  };

  const post = (path: string, body: unknown, ik: string) =>
    axios.post(`${base}${path}`, body, { headers: { 'Idempotency-Key': ik }, validateStatus: () => true });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('authorize maps the request onto EscrowService.authorize', async () => {
    const escrow = new AuthorizingEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/authorize', authorizeBody, 'idem-1');

    expect(res.status).toBe(200);
    expect(escrow.authorizeCalls).toHaveLength(1);
    const call = escrow.authorizeCalls[0];
    expect(call.idempotencyKey).toBe('idem-1');
    expect(call.nonce).toBe('0xnonce');
    expect(call.operationId).toBe('auth-op-1');
    expect(call.source).toEqual({ finId: SELLER });
    expect(call.destination).toEqual({ finId: BUYER });
    expect(call.asset.assetId).toBe(SELLER_ASSET);
    expect(call.quantity).toBe('10');
    expect(call.expiry).toBe(DEADLINE);
    expect(call.signature.signature).toBe('0xsig');
    expect(call.exCtx).toEqual(expect.objectContaining({ planId: 'plan-1', sequence: 2 }));
    expect(call.relatedInstruction).toEqual({
      type: 'swap',
      swapOperationId: 'swap-op-1',
      asset: {
        asset: { assetId: SELLER_ASSET, assetType: 'finp2p', ledgerIdentifier },
        destinationAsset: { assetId: BUYER_ASSET, assetType: 'finp2p', ledgerIdentifier },
        source: { finId: SELLER, account: { type: 'walletAccount', address: '0xaaa' } },
        destination: { finId: BUYER },
        amount: '10',
      },
      settlement: {
        asset: { assetId: BUYER_CASH, assetType: 'finp2p', ledgerIdentifier },
        destinationAsset: { assetId: SELLER_CASH, assetType: 'finp2p', ledgerIdentifier },
        source: { finId: BUYER },
        destination: { finId: SELLER },
        amount: '100',
      },
      deadline: DEADLINE,
    });
  });

  test('authorize answers an authorize receipt with no destination and no proof', async () => {
    await mount(new AuthorizingEscrowService());

    const res = await post('/api/assets/authorize', authorizeBody, 'idem-2');

    expect(res.data.isCompleted).toBe(true);
    expect(res.data.response.operationType).toBe('authorize');
    expect(res.data.response.source.finId).toBe(SELLER);
    expect(res.data.response).not.toHaveProperty('destination');
    expect(res.data.response).not.toHaveProperty('proof');
  });

  test('authorize answers 501 when the adapter has no authorize', async () => {
    await mount(new PlainEscrowService());

    const res = await post('/api/assets/authorize', authorizeBody, 'idem-3');

    expect(res.status).toBe(501);
  });

  test('authorize passes a related instruction type the skeleton does not know as unknown', async () => {
    const escrow = new AuthorizingEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/authorize',
      { ...authorizeBody, relatedInstruction: { type: 'transfer' } }, 'idem-4');

    expect(res.status).toBe(200);
    expect(escrow.authorizeCalls).toHaveLength(1);
    expect(escrow.authorizeCalls[0].relatedInstruction).toEqual({ type: 'unknown', receivedType: 'transfer' });
  });

  test('authorize answers 400 for no related instruction', async () => {
    const escrow = new AuthorizingEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/authorize', { ...authorizeBody, relatedInstruction: undefined }, 'idem-4b');

    expect(res.status).toBe(400);
    expect(escrow.authorizeCalls).toHaveLength(0);
  });

  test.each([
    ['without rollbackType', rollbackBody],
    ["with rollbackType 'hold'", { ...rollbackBody, rollbackType: 'hold' }],
  ])('rollback %s calls rollback with exactly 6 arguments', async (_name, body) => {
    const escrow = new AuthorizingEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/rollback', body, 'idem-5');

    expect(res.status).toBe(200);
    expect(escrow.revertCalls).toHaveLength(0);
    expect(escrow.rollbackCalls).toHaveLength(1);
    expect(escrow.rollbackCalls[0]).toHaveLength(6);
    expect(res.data.response.operationType).toBe('release');
  });

  test("rollback with rollbackType 'authorize' calls revertAuthorize with the operationId of the related instruction", async () => {
    const escrow = new AuthorizingEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/rollback', { ...rollbackBody, rollbackType: 'authorize' }, 'idem-6');

    expect(res.status).toBe(200);
    expect(escrow.rollbackCalls).toHaveLength(0);
    expect(escrow.revertCalls).toHaveLength(1);
    const [ik, source, asset, quantity, operationId, exCtx] = escrow.revertCalls[0];
    expect(escrow.revertCalls[0]).toHaveLength(6);
    expect(ik).toBe('idem-6');
    expect(source).toEqual({ finId: SELLER });
    expect(asset.assetId).toBe(SELLER_ASSET);
    expect(quantity).toBe('0');
    expect(operationId).toBe('swap-op-1');
    expect(exCtx).toEqual(expect.objectContaining({ planId: 'plan-1', sequence: 5 }));
    expect(res.data.response.operationType).toBe('revertAuthorize');
  });

  test("rollback with rollbackType 'authorize' answers 501 when the adapter has no revertAuthorize", async () => {
    const escrow = new PlainEscrowService();
    await mount(escrow);

    const res = await post('/api/assets/rollback', { ...rollbackBody, rollbackType: 'authorize' }, 'idem-7');

    expect(res.status).toBe(501);
    expect(escrow.rollbackCalls).toHaveLength(0);
  });

  const swapBody: components['schemas']['SwapAssetsRequest'] = {
    nonce: '0xnonce',
    operationId: 'swap-op-1',
    numberOfReceipts: 1,
    asset: {
      source: { finId: SELLER, asset: apiAsset(SELLER_ASSET) },
      destination: { finId: BUYER, asset: apiAsset(BUYER_ASSET) },
      quantity: '10',
      signature,
    },
    settlement: {
      source: { finId: BUYER, asset: apiAsset(BUYER_CASH) },
      destination: { finId: SELLER, asset: apiAsset(SELLER_CASH) },
      quantity: '100',
    },
    deadline: DEADLINE,
  };

  test('swap with a role passes it as argument 9', async () => {
    const tokens = new SwappingTokenService();
    await mount(new PlainEscrowService(), tokens);

    await post('/api/assets/swap', { ...swapBody, role: 'observer' }, 'idem-8');

    expect(tokens.swapCalls).toHaveLength(1);
    expect(tokens.swapCalls[0]).toHaveLength(9);
    expect(tokens.swapCalls[0][8]).toBe('observer');
  });

  test('swap without a role passes exactly 8 arguments', async () => {
    const tokens = new SwappingTokenService();
    await mount(new PlainEscrowService(), tokens);

    await post('/api/assets/swap', swapBody, 'idem-9');

    expect(tokens.swapCalls).toHaveLength(1);
    // The proxy keys an operation on JSON.stringify(args). A 9th undefined argument would add a
    // trailing null and change the key of every plain swap.
    expect(tokens.swapCalls[0]).toHaveLength(8);
  });
});

describe('AUTHORIZE through the workflow proxy', () => {
  /** Enough WorkflowStorage for the proxy's call sites, with no PostgreSQL. */
  const fakeStorage = (saved: any[]) => ({
    getPendingOperations: async () => [],
    saveOperation: async (op: any) => {
      saved.push(op);
      return [op, true];
    },
    completeOperation: async () => undefined,
  }) as unknown as WorkflowStorage;

  const ledgerAsset: Asset = { assetId: SELLER_ASSET, assetType: 'finp2p', ledgerIdentifier };

  test("'authorize' and 'revertAuthorize' are known proxied methods and answer a pending receipt", async () => {
    const saved: any[] = [];
    // `wrappedResponse` throws on a method it does not know, so a proxied method missing
    // there would fail here rather than return pending.
    const proxied = createServiceProxy(async () => undefined, fakeStorage(saved), undefined,
      new AuthorizingEscrowService() as unknown as EscrowService, 'authorize', 'revertAuthorize');

    const authorized = await proxied.authorize!('idem-10', '0xnonce', { finId: SELLER }, undefined, ledgerAsset,
      '10', signature as unknown as Signature, 'auth-op-1', DEADLINE,
      { type: 'swap', swapOperationId: 'swap-op-1', asset: {} as any, settlement: {} as any, deadline: DEADLINE }, undefined);
    const reverted = await proxied.revertAuthorize!('idem-11', { finId: SELLER }, ledgerAsset, '0', 'swap-op-1', undefined);

    expect(authorized).toEqual(expect.objectContaining({ operation: 'receipt', type: 'pending' }));
    expect(reverted).toEqual(expect.objectContaining({ operation: 'receipt', type: 'pending' }));
    expect(saved.map((op) => op.method)).toEqual(['authorize', 'revertAuthorize']);
  });

  test('an absent authorize stays absent through the proxy', () => {
    const proxied = createServiceProxy(async () => undefined, fakeStorage([]), undefined,
      new PlainEscrowService() as unknown as EscrowService, 'authorize', 'revertAuthorize');

    // The route's 501 branch is reached by this being undefined.
    expect(proxied.authorize).toBeUndefined();
    expect(proxied.revertAuthorize).toBeUndefined();
  });
});
