/**
 * @jest-environment node
 */
import { Asset, ExecutionContext, Signature } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { Storage } from '../src/services/inmemory/storage';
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

  test('a transfer without a contract is not checked', async () => {
    const result = await transferWith({});

    expect(result.type).toBe('success');
  });
});
