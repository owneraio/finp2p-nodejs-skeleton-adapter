/**
 * @jest-environment node
 */
import {
  Asset, BusinessError, ReceiptOperation, RelatedInstruction, RelatedSwapInstruction, Signature, SwapLeg, SwapOperation,
} from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { EscrowServiceImpl, Storage, TokenServiceImpl } from '../src/services/inmemory';

const SELLER = '01'.padEnd(66, '0');
const BUYER = '02'.padEnd(66, '0');
const OTHER = '03'.padEnd(66, '0');
const SECURITY = 'org1:102:security';
const CASH = 'org1:102:cash';

const signature = { signature: '0xsig', hashFunc: 'sha3-256', template: { type: 'hashList', hash: '', hashGroups: [] } } as unknown as Signature;
const exCtx = { planId: 'plan-1', sequence: 2 };

type Ledger = { storage: Storage, tokens: TokenServiceImpl, escrow: EscrowServiceImpl, security: Asset, cash: Asset };

let ledger: Ledger;
let swapSeq = 0;

const newLedger = async (): Promise<Ledger> => {
  const storage = new Storage();
  const tokens = new TokenServiceImpl(storage, undefined);
  const escrow = new EscrowServiceImpl(storage, undefined);
  const asset = async (assetId: string): Promise<Asset> => {
    const created = await tokens.createAsset(`create-${assetId}`, assetId, undefined, undefined, undefined, undefined, undefined);
    if (created.type !== 'success') throw new Error(`createAsset ${assetId}: ${created.type}`);
    return { assetId, assetType: 'finp2p', ledgerIdentifier: created.result.ledgerIdentifier };
  };
  const security = await asset(SECURITY);
  const cash = await asset(CASH);
  await tokens.issue('issue-1', security, { finId: SELLER }, '100', undefined);
  await tokens.issue('issue-2', cash, { finId: BUYER }, '1000', undefined);
  return { storage, tokens, escrow, security, cash };
};

const balance = (finId: string, asset: Asset) => ledger.storage.getBalance(finId, asset.assetId);

/** The seller gives 10 security for 100 cash of the buyer. */
const relatedSwap = (deadline = Math.floor(Date.now() / 1000) + 3600): RelatedSwapInstruction => ({
  type: 'swap',
  swapOperationId: `swap-${++swapSeq}`,
  asset: {
    asset: ledger.security, destinationAsset: ledger.security, source: { finId: SELLER }, destination: { finId: BUYER }, amount: '10',
  },
  settlement: {
    asset: ledger.cash, destinationAsset: ledger.cash, source: { finId: BUYER }, destination: { finId: SELLER }, amount: '100',
  },
  deadline,
});

const authorizeAsset = (rs: RelatedSwapInstruction, operationId = `auth-asset-${rs.swapOperationId}`) =>
  ledger.escrow.authorize(`ik-${operationId}`, 'nonce', { finId: SELLER }, { finId: BUYER }, ledger.security, '10', signature,
    operationId, rs.deadline, rs, exCtx);

const authorizeSettlement = (rs: RelatedSwapInstruction) =>
  ledger.escrow.authorize(`ik-auth-settlement-${rs.swapOperationId}`, 'nonce', { finId: BUYER }, { finId: SELLER }, ledger.cash, '100',
    signature, `auth-settlement-${rs.swapOperationId}`, rs.deadline, rs, exCtx);

const revertAsset = (rs: RelatedSwapInstruction, quantity = '0') =>
  ledger.escrow.revertAuthorize(`ik-revert-${rs.swapOperationId}`, { finId: SELLER }, ledger.security, quantity, rs.swapOperationId, exCtx);

const swapLegs = (): [SwapLeg, SwapLeg] => [
  { asset: ledger.security, source: { finId: SELLER }, destination: { finId: BUYER }, quantity: '10' },
  { asset: ledger.cash, source: { finId: BUYER }, destination: { finId: SELLER }, quantity: '100', signature },
];

const swap = (rs: RelatedSwapInstruction, numberOfReceipts: number, role?: 'executor' | 'observer', deadline = rs.deadline) => {
  const [asset, settlement] = swapLegs();
  const args = [`ik-swap-${rs.swapOperationId}`, 'nonce', rs.swapOperationId, asset, settlement, numberOfReceipts, deadline, exCtx] as const;
  return role ? ledger.tokens.swap(...args, role) : ledger.tokens.swap(...args);
};

const receiptOf = (op: ReceiptOperation) => {
  if (op.type !== 'success') throw new Error(`expected a success, got ${JSON.stringify(op)}`);
  return op.receipt;
};

const receiptsOf = (op: SwapOperation) => {
  if (op.type !== 'success') throw new Error(`expected a success, got ${JSON.stringify(op)}`);
  return op.receipts;
};

beforeEach(async () => {
  ledger = await newLedger();
});

describe('authorize', () => {
  test('reserves the own leg and answers an authorize receipt with no destination and no proof', async () => {
    const rs = relatedSwap();
    const receipt = receiptOf(await authorizeAsset(rs));

    expect(receipt.operationType).toBe('authorize');
    expect(receipt.source?.finId).toBe(SELLER);
    expect(receipt.destination).toBeUndefined();
    expect(receipt.proof).toBeUndefined();
    expect(receipt.quantity).toBe('10');
    expect(receipt.asset.assetId).toBe(SECURITY);
    expect(receipt.transactionDetails.operationId).toBe(`auth-asset-${rs.swapOperationId}`);
    expect(balance(SELLER, ledger.security)).toBe('90');
    expect(balance(BUYER, ledger.security)).toBe('0');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('authorized');
  });

  test('reserves the settlement leg of the counterparty', async () => {
    const rs = relatedSwap();
    const receipt = receiptOf(await authorizeSettlement(rs));

    expect(receipt.source?.finId).toBe(BUYER);
    expect(receipt.asset.assetId).toBe(CASH);
    expect(balance(BUYER, ledger.cash)).toBe('900');
  });

  test.each([
    ['source', OTHER, SECURITY, '10'],
    ['asset', SELLER, CASH, '10'],
    ['quantity', SELLER, SECURITY, '11'],
    ['a fractional quantity', SELLER, SECURITY, '10.5'],
  ])('refuses a request that matches no leg by %s', async (_, finId, assetId, quantity) => {
    const rs = relatedSwap();
    const asset = assetId === SECURITY ? ledger.security : ledger.cash;
    await expect(ledger.escrow.authorize('ik', 'nonce', { finId }, undefined, asset, quantity, signature, 'auth-x', rs.deadline, rs, exCtx))
      .rejects.toThrow(BusinessError);

    expect(balance(SELLER, ledger.security)).toBe('100');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, finId, assetId)).toBeUndefined();
  });

  test('refuses a short balance and reserves nothing', async () => {
    const rs = relatedSwap();
    await ledger.tokens.transfer('ik-t', 'nonce', { finId: SELLER }, { finId: OTHER }, ledger.security, '95', signature, undefined);

    await expect(authorizeAsset(rs)).rejects.toThrow(BusinessError);
    expect(balance(SELLER, ledger.security)).toBe('5');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)).toBeUndefined();
  });

  test('refuses a related instruction type it does not handle and reserves nothing', async () => {
    const related: RelatedInstruction = { type: 'unknown', receivedType: 'transfer' };

    await expect(ledger.escrow.authorize('ik', 'nonce', { finId: SELLER }, undefined, ledger.security, '10', signature,
      'auth-u', undefined, related, exCtx)).rejects.toThrow('authorize for a transfer is not supported');
    expect(balance(SELLER, ledger.security)).toBe('100');
  });

  test('a replay answers the same receipt and reserves once', async () => {
    const rs = relatedSwap();
    const first = receiptOf(await authorizeAsset(rs));
    const replay = receiptOf(await authorizeAsset(rs, 'auth-reset'));

    expect(replay).toEqual(first);
    expect(balance(SELLER, ledger.security)).toBe('90');
  });

  test('a replay after the swap spent the reserve answers the same receipt', async () => {
    const rs = relatedSwap();
    const first = receiptOf(await authorizeAsset(rs));
    receiptsOf(await swap(rs, 1, 'executor'));

    expect(receiptOf(await authorizeAsset(rs))).toEqual(first);
    expect(balance(SELLER, ledger.security)).toBe('90');
  });

  test('refuses a new Authorize after the revert', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    await revertAsset(rs);

    await expect(authorizeAsset(rs)).rejects.toThrow('already reverted');
    expect(balance(SELLER, ledger.security)).toBe('100');
  });
});

describe('revertAuthorize', () => {
  test('quantity 0 gives the whole reserve back', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    const receipt = receiptOf(await revertAsset(rs, '0'));

    expect(receipt.operationType).toBe('revertAuthorize');
    expect(receipt.quantity).toBe('10');
    expect(receipt.source?.finId).toBe(SELLER);
    expect(receipt.destination).toBeUndefined();
    expect(receipt.proof).toBeUndefined();
    expect(receipt.transactionDetails.operationId).toBe(rs.swapOperationId);
    expect(balance(SELLER, ledger.security)).toBe('100');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('reverted');
  });

  test('the exact quantity gives the reserve back', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    receiptOf(await revertAsset(rs, '10'));

    expect(balance(SELLER, ledger.security)).toBe('100');
  });

  test('refuses a quantity that is not 0 and not the reserve', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);

    await expect(revertAsset(rs, '4')).rejects.toThrow(BusinessError);
    expect(balance(SELLER, ledger.security)).toBe('90');
  });

  test('refuses a fractional quantity instead of reading it as 0', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);

    await expect(revertAsset(rs, '0.9')).rejects.toThrow(BusinessError);
    expect(balance(SELLER, ledger.security)).toBe('90');
  });

  test('a second revert answers the same receipt and credits once', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    const first = receiptOf(await revertAsset(rs));
    const second = receiptOf(await revertAsset(rs));

    expect(second).toEqual(first);
    expect(balance(SELLER, ledger.security)).toBe('100');
  });

  test('refuses when there is no Authorize', async () => {
    const rs = relatedSwap();

    await expect(revertAsset(rs)).rejects.toThrow(`operation ${rs.swapOperationId} has no Authorize from ${SELLER}`);
    expect(balance(SELLER, ledger.security)).toBe('100');
  });

  test('refuses after the swap spent the reserve', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    receiptsOf(await swap(rs, 1, 'executor'));

    await expect(revertAsset(rs)).rejects.toThrow(`operation ${rs.swapOperationId} is already executed`);
    expect(balance(SELLER, ledger.security)).toBe('90');
    expect(balance(BUYER, ledger.security)).toBe('10');
  });
});

describe('swap with a role', () => {
  test.each(['executor', 'observer'] as const)('%s, 1 receipt: the own leg settles from the reserve', async (role) => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    const receipts = receiptsOf(await swap(rs, 1, role));

    expect(receipts).toHaveLength(1);
    expect(receipts[0].operationType).toBe('swap');
    expect(receipts[0].source?.finId).toBe(SELLER);
    expect(receipts[0].destination?.finId).toBe(BUYER);
    expect(receipts[0].transactionDetails.operationId).toBe(rs.swapOperationId);
    // the balance was debited once, by the Authorize
    expect(balance(SELLER, ledger.security)).toBe('90');
    expect(balance(BUYER, ledger.security)).toBe('10');
    // the settlement leg is the counterparty's: it does not move here
    expect(balance(BUYER, ledger.cash)).toBe('1000');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('executed');
  });

  test('numberOfReceipts 2: both reserves are spent and the receipts share a transaction id', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    await authorizeSettlement(rs);
    const receipts = receiptsOf(await swap(rs, 2, 'observer'));

    expect(receipts).toHaveLength(2);
    expect(receipts[1].transactionDetails.transactionId).toBe(receipts[0].transactionDetails.transactionId);
    expect(balance(SELLER, ledger.security)).toBe('90');
    expect(balance(BUYER, ledger.security)).toBe('10');
    expect(balance(BUYER, ledger.cash)).toBe('900');
    expect(balance(SELLER, ledger.cash)).toBe('100');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('executed');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, BUYER, CASH)?.state).toBe('executed');
  });

  test('a missing reserve fails the swap and moves nothing', async () => {
    const rs = relatedSwap();
    const op = await swap(rs, 1, 'executor');

    expect(op.type).toBe('failure');
    expect(balance(SELLER, ledger.security)).toBe('100');
    expect(balance(BUYER, ledger.security)).toBe('0');
  });

  test('numberOfReceipts 2 with 1 reserve fails and moves nothing', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    const op = await swap(rs, 2, 'executor');

    expect(op.type).toBe('failure');
    expect(balance(BUYER, ledger.security)).toBe('0');
    expect(balance(BUYER, ledger.cash)).toBe('1000');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('authorized');
  });

  test('a reverted reserve fails the swap', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    await revertAsset(rs);

    expect((await swap(rs, 1, 'executor')).type).toBe('failure');
    expect(balance(SELLER, ledger.security)).toBe('100');
    expect(balance(BUYER, ledger.security)).toBe('0');
  });

  test('a passed deadline fails the swap and the reserve stays for the revert', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    const op = await swap(rs, 1, 'executor', Math.floor(Date.now() / 1000) - 10);

    expect(op.type).toBe('failure');
    expect(balance(BUYER, ledger.security)).toBe('0');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('authorized');
    receiptOf(await revertAsset(rs));
    expect(balance(SELLER, ledger.security)).toBe('100');
  });
});

describe('swap with no role', () => {
  test('1 receipt moves the balance as before', async () => {
    const rs = relatedSwap();
    const receipts = receiptsOf(await swap(rs, 1));

    expect(receipts).toHaveLength(1);
    expect(balance(SELLER, ledger.security)).toBe('90');
    expect(balance(BUYER, ledger.security)).toBe('10');
  });

  test('2 receipts move both balances as before', async () => {
    const rs = relatedSwap();
    const receipts = receiptsOf(await swap(rs, 2));

    expect(receipts).toHaveLength(2);
    expect(balance(BUYER, ledger.security)).toBe('10');
    expect(balance(SELLER, ledger.cash)).toBe('100');
  });

  test('does not spend a reserve', async () => {
    const rs = relatedSwap();
    await authorizeAsset(rs);
    receiptsOf(await swap(rs, 1));

    expect(balance(SELLER, ledger.security)).toBe('80');
    expect(balance(BUYER, ledger.security)).toBe('10');
    expect(ledger.storage.getAuthorization(rs.swapOperationId, SELLER, SECURITY)?.state).toBe('authorized');
  });
});
