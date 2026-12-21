/**
 * @jest-environment node
 */
import { Asset, ExecutionContext, Signature } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { Storage } from '../src/services/inmemory/storage';
import { CONTRACTS } from '../src/services/inmemory/contracts';
import { SAMPLE_CHAIN, WELL_KNOWN } from '../src/services/inmemory/well-known';
import { isValidContractAddress } from '../src/services/inmemory/contract-address';
import { EscrowServiceImpl } from '../src/services/inmemory/escrow';
import { TokenServiceImpl } from '../src/services/inmemory/tokens';

const GATE = 'inmemory:mock:transfer-gate';
const VENUE = 'inmemory:mock:swap-venue';

const asset = {
  assetId: 'asset-1',
  assetType: 'finp2p',
  ledgerIdentifier: { assetIdentifierType: 'CAIP-19', network: 'inmemory', tokenId: 'asset-1', standard: 'mock' },
} as unknown as Asset;
const signature = {} as Signature;

/** The services as the app wires them: serve checks the contract and hands the method its handle. */
const served = (storage: Storage) => ({
  tokens: CONTRACTS.serve(new TokenServiceImpl(storage, undefined)),
  escrow: CONTRACTS.serve(new EscrowServiceImpl(storage, undefined)),
});

const transferWith = async (contract: Partial<ExecutionContext>) => {
  const storage = new Storage();
  storage.createAsset(asset.assetId, asset);
  storage.credit('seller', '10', asset.assetId);
  const exCtx = { planId: 'plan-1', sequence: 1, ...contract } as ExecutionContext;

  return served(storage).tokens.transfer('key', 'nonce', { finId: 'seller' }, { finId: 'buyer' }, asset, '1', signature, exCtx);
};

/** A refusal of serve: a 501, which fails the operation, and the method never runs. */
const refused = { code: 501 };

describe('the well-known file', () => {
  test('lists each id once, valid caip10 on the in-memory ledger', () => {
    const ids: string[] = Object.values(WELL_KNOWN).flat();

    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(isValidContractAddress(id, 'caip10')).toBe(true);
      expect(id.startsWith(`${SAMPLE_CHAIN}:`)).toBe(true);
    }
  });
});

describe('transfer through a listed contract', () => {
  test('the listed caip10 gate with its format runs', async () => {
    const result = await transferWith({ contract: GATE, contractFormat: 'caip10' });

    expect(result.type).toBe('success');
  });

  test.each([
    { name: 'listed address without a format', contract: GATE, contractFormat: undefined },
    { name: 'caip10 address sent as opaque is not the listed caip10 contract', contract: GATE, contractFormat: 'opaque' as const },
    { name: 'caip10 address sent as url is not the listed caip10 contract', contract: GATE, contractFormat: 'url' as const },
    { name: 'the swap venue is not listed for transfer', contract: VENUE, contractFormat: 'caip10' as const },
    { name: 'unlisted address', contract: 'inmemory:mock:other-gate', contractFormat: 'caip10' as const },
  ])('refuses $name', async ({ contract, contractFormat }) => {
    await expect(transferWith({ contract, contractFormat })).rejects.toMatchObject(refused);
  });

  test('a transfer without a contract runs because the sample marks TRANSFER native', async () => {
    const result = await transferWith({});

    expect(result.type).toBe('success');
  });
});

describe('the sample capabilities', () => {
  test('every implemented instruction is native, TRANSFER lists the gate and SWAP the venue', async () => {
    const storage = new Storage();
    storage.createAsset(asset.assetId, asset);
    const capabilities = await new TokenServiceImpl(storage, undefined).getCapabilities(asset);

    expect(capabilities.map(({ instructionType }) => instructionType)).toEqual([
      'INSTRUCTION_ISSUE', 'INSTRUCTION_TRANSFER', 'INSTRUCTION_HOLD', 'INSTRUCTION_RELEASE',
      'INSTRUCTION_REVERT_HOLD', 'INSTRUCTION_REDEEM', 'INSTRUCTION_SWAP',
    ]);
    const listed: Record<string, string[]> = { INSTRUCTION_TRANSFER: [GATE], INSTRUCTION_SWAP: [VENUE] };
    for (const { instructionType, native, contracts } of capabilities) {
      expect(native).toBe(true);
      expect(contracts ?? []).toEqual((listed[instructionType] ?? []).map((address) => ({ address, addressFormat: 'caip10' })));
    }
  });
});

describe('every instruction checks the contract it is sent', () => {
  const OP = 'op-1';
  const future = Math.floor(Date.now() / 1000) + 3600;

  /** A seller holding 10, a buyer with nothing, and a hold of 1 for the release and rollback cases. */
  const setup = () => {
    const storage = new Storage();
    storage.createAsset(asset.assetId, asset);
    storage.credit('seller', '10', asset.assetId);
    storage.debit('seller', '1', asset.assetId);
    storage.saveHoldOperation(OP, 'seller', '1');
    return { storage, ...served(storage) };
  };
  type Services = ReturnType<typeof setup>;

  const seller = { finId: 'seller' };
  const buyer = { finId: 'buyer' };
  const leg = { asset, source: seller, destination: buyer, quantity: '1' };
  const run: Record<string, (s: Services, exCtx: ExecutionContext | undefined) => Promise<{ type: string }>> = {
    transfer: ({ tokens }, c) => tokens.transfer('key', 'nonce', seller, buyer, asset, '1', signature, c),
    issue: ({ tokens }, c) => tokens.issue('key', asset, buyer, '1', c),
    redeem: ({ tokens }, c) => tokens.redeem('key', 'nonce', seller, asset, '1', undefined, signature, c),
    swap: ({ tokens }, c) => tokens.swap('key', 'nonce', 'swap-1', leg, leg, 1, future, c),
    hold: ({ escrow }, c) => escrow.hold('key', 'nonce', seller, buyer, asset, '1', signature, 'op-2', c),
    release: ({ escrow }, c) => escrow.release('key', seller, buyer, asset, '1', OP, c),
    rollback: ({ escrow }, c) => escrow.rollback('key', seller, asset, '1', OP, c),
  };
  const instructions = [
    { method: 'transfer', instruction: 'INSTRUCTION_TRANSFER', listed: GATE },
    { method: 'issue', instruction: 'INSTRUCTION_ISSUE' },
    { method: 'redeem', instruction: 'INSTRUCTION_REDEEM' },
    { method: 'swap', instruction: 'INSTRUCTION_SWAP', listed: VENUE },
    { method: 'hold', instruction: 'INSTRUCTION_HOLD' },
    { method: 'release', instruction: 'INSTRUCTION_RELEASE' },
    { method: 'rollback', instruction: 'INSTRUCTION_REVERT_HOLD' },
  ];
  const exCtx = (contract?: string, contractFormat?: ExecutionContext['contractFormat']) =>
    ({ planId: 'plan-1', sequence: 1, ...(contract !== undefined ? { contract, contractFormat } : {}) });

  /** Nothing moved: the balances and the holds of setup. */
  const expectUntouched = ({ storage }: Services) => {
    expect(storage.getBalance('seller', asset.assetId)).toBe('9');
    expect(storage.getBalance('buyer', asset.assetId)).toBe('0');
    expect(storage.getHoldOperation(OP)).toBeDefined();
    expect(storage.getHoldOperation('op-2')).toBeUndefined();
  };

  test.each(instructions)('$method ($instruction) refuses an unlisted contract and moves nothing', async ({ method }) => {
    const services = setup();

    await expect(run[method](services, exCtx('inmemory:mock:other-gate', 'caip10'))).rejects.toMatchObject(refused);

    expectUntouched(services);
  });

  test.each(instructions)('$method ($instruction) refuses a contract listed only for another instruction', async ({ method, instruction }) => {
    const services = setup();
    const other = instruction === 'INSTRUCTION_TRANSFER' ? VENUE : GATE;

    await expect(run[method](services, exCtx(other, 'caip10'))).rejects.toMatchObject(refused);

    expectUntouched(services);
  });

  test.each(instructions)('$method ($instruction) runs with no contract', async ({ method }) => {
    const result = await run[method](setup(), exCtx());

    expect(result.type).toBe('success');
  });

  test.each(instructions.filter(({ listed }) => listed !== undefined))('$method ($instruction) runs through its listed contract and moves the holding', async ({ method, listed }) => {
    const services = setup();

    const result = await run[method](services, exCtx(listed, 'caip10'));

    expect(result.type).toBe('success');
    expect(services.storage.getBalance('seller', asset.assetId)).toBe('8');
    expect(services.storage.getBalance('buyer', asset.assetId)).toBe('1');
  });
});
