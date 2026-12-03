import express, { Application } from 'express';
import { Server } from 'http';
import axios from 'axios';
import { register } from '../../src/routes/routes';
import {
  Asset,
  AuthorizationProof,
  AuthorizeOperation,
  CommonService,
  Destination,
  EscrowService,
  ExecutionContext,
  HealthService,
  PaymentService,
  PlanApprovalService,
  RelatedSwap,
  Signature,
  Source,
  successfulAuthorizeOperation,
  TokenService,
} from '../../src/models';
import { components } from '../../src/routes/model-gen';

const finId = (n: string) => n.padEnd(66, '0');
const SELLER = finId('01');
const BUYER = finId('02');
const ASSET = 'bank-x:102:asset';
const SETTLEMENT = 'bank-x:102:settlement';

const li = { assetIdentifierType: 'CAIP-19', network: 'eip155:1', standard: 'ERC20', tokenId: '0x01' } as const;
const apiAsset = (resourceId: string): components['schemas']['asset'] =>
  ({ resourceId, ledgerIdentifier: li } as components['schemas']['asset']);

const leg = (srcFinId: string, dstFinId: string, assetId: string) => ({
  source: { finp2pAccount: { account: { finId: srcFinId }, asset: apiAsset(assetId) } },
  destination: { finp2pAccount: { account: { finId: dstFinId }, asset: apiAsset(assetId) } },
  amount: '10',
});

const signature: components['schemas']['signature'] = {
  template: { type: 'hashList', hashGroups: [], hash: '' },
  signature: '0xsig',
  hashFunc: 'sha3-256',
} as any;

const authorizeBody = (relatedInstruction: unknown): components['schemas']['AuthorizeOperationRequest'] => ({
  nonce: '0xnonce',
  operationId: 'op-1',
  source: { finId: SELLER, asset: apiAsset(ASSET), ledgerAccount: { type: 'walletAccount', address: '0xaaa' } },
  quantity: '10',
  signature,
  relatedInstruction,
} as any);

const swapRelatedInstruction = {
  type: 'swap',
  swapOperationId: 'swap-op-1',
  asset: leg(SELLER, BUYER, ASSET),
  settlement: leg(BUYER, SELLER, SETTLEMENT),
  deadline: 0,
};

type AuthorizeCall = { idempotencyKey: string; quantity: string; relatedSwap: RelatedSwap };

/** A TokenService that implements only what the authorize route touches, returning its own proof type. */
class AuthorizingTokenService {
  calls: AuthorizeCall[] = [];

  async authorize(idempotencyKey: string, _nonce: string, _source: Source, _destination: Destination | undefined,
    _asset: Asset, quantity: string, _signature: Signature, _operationId: string, _expiry: number | undefined,
    _exCtx: ExecutionContext | undefined, relatedSwap: RelatedSwap): Promise<AuthorizeOperation> {
    this.calls.push({ idempotencyKey, quantity, relatedSwap });
    const proof: AuthorizationProof = { type: 'erc20' };
    return successfulAuthorizeOperation(proof);
  }
}

/** An adapter whose ledger has no authorize primitive: the method is simply absent. */
class NoAuthorizeTokenService {}

const stub = <T>() => ({} as T);

describe('POST /api/assets/authorize', () => {
  let server: Server;
  let base: string;

  const start = (app: Application) => new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });

  const mount = async (tokenService: unknown) => {
    const app = express();
    app.use(express.json());
    register(app, tokenService as TokenService, stub<EscrowService>(), stub<CommonService>(),
      stub<HealthService>(), stub<PaymentService>(), stub<PlanApprovalService>());
    await start(app);
  };

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('maps the request onto TokenService.authorize and returns the service-supplied proof', async () => {
    const service = new AuthorizingTokenService();
    await mount(service);

    const res = await axios.post(`${base}/api/assets/authorize`, authorizeBody(swapRelatedInstruction), {
      headers: { 'Idempotency-Key': 'idem-1' },
    });

    expect(res.status).toBe(200);
    expect(res.data.isCompleted).toBe(true);
    expect(res.data.response).toEqual({ type: 'erc20' });
    expect(service.calls).toHaveLength(1);
    expect(service.calls[0].idempotencyKey).toBe('idem-1');
    expect(service.calls[0].quantity).toBe('10');
    expect(service.calls[0].relatedSwap.swapOperationId).toBe('swap-op-1');
  });

  test('rejects an unsupported relatedInstruction variant with 400, not 500 (K6)', async () => {
    await mount(new AuthorizingTokenService());

    const res = await axios.post(`${base}/api/assets/authorize`,
      authorizeBody({ ...swapRelatedInstruction, type: 'transfer' }), {
        headers: { 'Idempotency-Key': 'idem-2' },
        validateStatus: () => true,
      });

    expect(res.status).toBe(400);
  });

  test('an adapter without authorize answers 501, not 500 (K5)', async () => {
    await mount(new NoAuthorizeTokenService());

    const res = await axios.post(`${base}/api/assets/authorize`, authorizeBody(swapRelatedInstruction), {
      headers: { 'Idempotency-Key': 'idem-3' },
      validateStatus: () => true,
    });

    expect(res.status).toBe(501);
  });
});
