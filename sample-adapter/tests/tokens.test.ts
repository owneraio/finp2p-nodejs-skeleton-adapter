/**
 * @jest-environment node
 */
import { Asset, ExecutionContext, InstructionCapability, Signature } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { Storage } from '../src/services/inmemory/storage';
import { contractRefusal } from '../src/services/inmemory/capabilities';
import { EscrowServiceImpl } from '../src/services/inmemory/escrow';
import { TokenServiceImpl } from '../src/services/inmemory/tokens';

const GATE = 'inmemory:mock:transfer-gate';
const URL_GATE = 'https://gate.sample.example/transfer';

const asset = {
  assetId: 'asset-1',
  assetType: 'finp2p',
  ledgerIdentifier: { assetIdentifierType: 'CAIP-19', network: 'inmemory', tokenId: 'asset-1', standard: 'mock' },
} as unknown as Asset;
const signature = {} as Signature;

const transferWith = async (contract: Partial<ExecutionContext>) => {
  const storage = new Storage();
  storage.createAsset(asset.assetId, asset);
  storage.credit('seller', '10', asset.assetId);
  const service = new TokenServiceImpl(storage, undefined);
  const exCtx = { executionPlanId: 'plan-1', instructionSequenceNumber: 1, ...contract } as ExecutionContext;

  return service.transfer('key', 'nonce', { finId: 'seller' }, { finId: 'buyer' }, asset, '1', signature, exCtx);
};

describe('transfer through a listed contract', () => {
  test.each([
    { name: 'listed caip10 address with its format', contract: GATE, contractFormat: 'caip10' as const, want: 'success' },
    { name: 'listed url address with its format', contract: URL_GATE, contractFormat: 'url' as const, want: 'success' },
    { name: 'listed address without a format uses the listed format', contract: GATE, contractFormat: undefined, want: 'success' },
    { name: 'caip10 address sent as opaque is not the listed caip10 contract', contract: GATE, contractFormat: 'opaque' as const, want: 'failure' },
    { name: 'caip10 address sent as url is not the listed caip10 contract', contract: GATE, contractFormat: 'url' as const, want: 'failure' },
    { name: 'url address sent as opaque is not the listed url contract', contract: URL_GATE, contractFormat: 'opaque' as const, want: 'failure' },
    { name: 'url address sent as caip10 is not the listed url contract', contract: URL_GATE, contractFormat: 'caip10' as const, want: 'failure' },
    { name: 'unlisted address', contract: 'inmemory:mock:other-gate', contractFormat: 'caip10' as const, want: 'failure' },
  ])('$name', async ({ contract, contractFormat, want }) => {
    const result = await transferWith({ contract, contractFormat });

    expect(result.type).toBe(want);
  });

  test('a transfer without a contract runs because the sample marks TRANSFER native', async () => {
    const result = await transferWith({});

    expect(result.type).toBe('success');
  });
});

describe('the sample capabilities', () => {
  test('every reported instruction is native or lists a contract, and TRANSFER keeps its two contracts', async () => {
    const storage = new Storage();
    storage.createAsset(asset.assetId, asset);
    const capabilities = await new TokenServiceImpl(storage, undefined).getCapabilities(asset);

    expect(capabilities.length).toBeGreaterThan(0);
    for (const { instructionType, native, contracts } of capabilities) {
      expect(native === true || (contracts ?? []).length > 0).toBe(true);
      expect(native).toBe(true);
      expect(contracts?.length ?? 0).toBe(instructionType === 'INSTRUCTION_TRANSFER' ? 2 : 0);
    }
  });
});

describe('contractRefusal', () => {
  const listed = { address: GATE, addressFormat: 'caip10' as const };
  const capabilities: InstructionCapability[] = [
    { instructionType: 'INSTRUCTION_TRANSFER', native: true, contracts: [listed] },
    { instructionType: 'INSTRUCTION_SWAP', contracts: [listed] },
    { instructionType: 'INSTRUCTION_HOLD', native: false, contracts: [listed] },
  ];
  const ctx = (contract?: string, contractFormat?: ExecutionContext['contractFormat']): ExecutionContext =>
    ({ planId: 'plan-1', sequence: 1, ...(contract !== undefined ? { contract } : {}), ...(contractFormat !== undefined ? { contractFormat } : {}) });

  test.each([
    { name: 'native instruction, no context', instruction: 'INSTRUCTION_TRANSFER', exCtx: undefined, refused: false },
    { name: 'native instruction, no contract', instruction: 'INSTRUCTION_TRANSFER', exCtx: ctx(), refused: false },
    { name: 'native instruction, listed contract', instruction: 'INSTRUCTION_TRANSFER', exCtx: ctx(GATE, 'caip10'), refused: false },
    { name: 'native instruction, unlisted contract', instruction: 'INSTRUCTION_TRANSFER', exCtx: ctx('inmemory:mock:other', 'caip10'), refused: true },
    { name: 'native flag absent, no contract', instruction: 'INSTRUCTION_SWAP', exCtx: ctx(), refused: true },
    { name: 'native false, no contract', instruction: 'INSTRUCTION_HOLD', exCtx: ctx(), refused: true },
    { name: 'native false, no context', instruction: 'INSTRUCTION_HOLD', exCtx: undefined, refused: true },
    { name: 'native false, listed contract', instruction: 'INSTRUCTION_HOLD', exCtx: ctx(GATE, 'caip10'), refused: false },
    { name: 'instruction not listed, no contract', instruction: 'INSTRUCTION_MOVE', exCtx: ctx(), refused: true },
  ])('$name', ({ instruction, exCtx, refused }) => {
    const reason = contractRefusal(capabilities, instruction, exCtx);

    expect(reason !== undefined).toBe(refused);
  });

  test('a contract-less request names the missing contract in its reason', () => {
    expect(contractRefusal(capabilities, 'INSTRUCTION_SWAP', ctx())).toBe('INSTRUCTION_SWAP needs a contract, it is not native');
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
    return { storage, tokens: new TokenServiceImpl(storage, undefined), escrow: new EscrowServiceImpl(storage, undefined) };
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
    { method: 'transfer', instruction: 'INSTRUCTION_TRANSFER' },
    { method: 'issue', instruction: 'INSTRUCTION_ISSUE' },
    { method: 'redeem', instruction: 'INSTRUCTION_REDEEM' },
    { method: 'swap', instruction: 'INSTRUCTION_SWAP' },
    { method: 'hold', instruction: 'INSTRUCTION_HOLD' },
    { method: 'release', instruction: 'INSTRUCTION_RELEASE' },
    { method: 'rollback', instruction: 'INSTRUCTION_REVERT_HOLD' },
  ];
  const exCtx = (contract?: string, contractFormat?: ExecutionContext['contractFormat']) =>
    ({ planId: 'plan-1', sequence: 1, ...(contract !== undefined ? { contract, contractFormat } : {}) });

  test.each(instructions)('$method ($instruction) refuses an unlisted contract and moves nothing', async ({ method }) => {
    const services = setup();

    const result = await run[method](services, exCtx('inmemory:mock:other-gate', 'caip10'));

    expect(result.type).toBe('failure');
    expect(services.storage.getBalance('seller', asset.assetId)).toBe('9');
    expect(services.storage.getBalance('buyer', asset.assetId)).toBe('0');
    expect(services.storage.getHoldOperation(OP)).toBeDefined();
    expect(services.storage.getHoldOperation('op-2')).toBeUndefined();
  });

  test.each(instructions)('$method ($instruction) refuses a contract listed only for transfer', async ({ method, instruction }) => {
    if (instruction === 'INSTRUCTION_TRANSFER') {
      return;
    }
    const services = setup();

    const result = await run[method](services, exCtx(GATE, 'caip10'));

    expect(result.type).toBe('failure');
    expect(services.storage.getBalance('buyer', asset.assetId)).toBe('0');
  });

  test.each(instructions)('$method ($instruction) runs with no contract', async ({ method }) => {
    const result = await run[method](setup(), exCtx());

    expect(result.type).toBe('success');
  });
});
