import express from 'express';
import { Server } from 'http';
import axios from 'axios';
import { FinP2PClient } from '@owneraio/finp2p-client';
import { register } from '../../src/routes/routes';
import { createServiceProxy, WorkflowStorage } from '../../src/workflows';
import {
  AssetCreationStatus,
  CommonService,
  EscrowService,
  HealthService,
  InstructionCapability,
  PaymentService,
  PlanApprovalService,
  successfulAssetCreation,
  TokenService,
} from '../../src/models';

const ledgerIdentifier = { assetIdentifierType: 'CAIP-19', network: 'eip155:1', standard: 'ERC20', tokenId: '0x01' } as const;

const capabilities: InstructionCapability[] = [
  { instructionType: 'INSTRUCTION_SWAP', native: true },
  { instructionType: 'INSTRUCTION_AUTHORIZE', native: true },
  { instructionType: 'INSTRUCTION_REVERT_AUTHORIZE', native: true },
];

const created = (caps?: InstructionCapability[]): AssetCreationStatus => successfulAssetCreation({
  ledgerIdentifier, reference: undefined, ...(caps ? { capabilities: caps } : {}),
});

/** A TokenService that answers createAsset with a fixed result. */
class CreatingTokenService {
  constructor(private readonly status: AssetCreationStatus) {}

  async createAsset(): Promise<AssetCreationStatus> {
    return this.status;
  }
}

const createBody = {
  asset: { type: 'finp2p', resourceId: 'org1:102:asset' },
  ledgerAssetBinding: { type: 'tokenId', tokenId: '0x01' },
};

const stub = <T>() => ({} as T);

describe('POST /api/assets/create capabilities', () => {
  let server: Server;
  let base: string;

  const mount = async (tokenService: unknown) => {
    const app = express();
    app.use(express.json());
    register(app, tokenService as TokenService, stub<EscrowService>(), stub<CommonService>(),
      stub<HealthService>(), stub<PaymentService>(), stub<PlanApprovalService>());
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
        resolve();
      });
    });
  };

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('the answer carries the capability list of the adapter', async () => {
    await mount(new CreatingTokenService(created(capabilities)));

    const res = await axios.post(`${base}/api/assets/create`, createBody, { headers: { 'Idempotency-Key': 'idem-1' } });

    expect(res.data.response.capabilities).toEqual(capabilities);
  });

  test('an adapter that sends no list answers no capabilities field', async () => {
    await mount(new CreatingTokenService(created()));

    const res = await axios.post(`${base}/api/assets/create`, createBody, { headers: { 'Idempotency-Key': 'idem-2' } });

    expect(res.data.response).not.toHaveProperty('capabilities');
    expect(res.data.response.ledgerAssetInfo.ledgerIdentifier.tokenId).toBe('0x01');
  });
});

describe('createAsset callback capabilities', () => {
  test('a pending createAsset sends the capability list in its callback', async () => {
    const callbacks: any[] = [];
    let settle: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const storage = {
      getPendingOperations: async () => [],
      saveOperation: async (op: any) => [op, true],
      completeOperation: async () => undefined,
    } as unknown as WorkflowStorage;
    const finP2PClient = {
      sendCallback: async (_cid: string, payload: any) => {
        callbacks.push(payload);
        settle();
        return {};
      },
    } as unknown as FinP2PClient;

    const proxied = createServiceProxy(async () => undefined, storage, finP2PClient,
      new CreatingTokenService(created(capabilities)) as unknown as TokenService, 'createAsset');

    const pending = await proxied.createAsset('idem-3', 'org1:102:asset', { tokenId: '0x01' },
      undefined, undefined, undefined, undefined);
    await sent;

    expect(pending).toEqual(expect.objectContaining({ operation: 'createAsset', type: 'pending' }));
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0].type).toBe('createAsset');
    expect(callbacks[0].operation.response.capabilities).toEqual(capabilities);
  });
});
