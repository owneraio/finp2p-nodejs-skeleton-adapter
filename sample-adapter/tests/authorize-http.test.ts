// Runs in the custom environment (Postgres and goose): the workflow proxy of src/app.ts serves
// authorize and revertAuthorize, so each answers pending and the result is read by its cid.

const baseUrl = (): string => (global as any).serverAddress;

const SELLER = '01'.padEnd(66, '0');
const BUYER = '02'.padEnd(66, '0');
const SECURITY = 'my-org:102:authorize-http-security';
const CASH = 'my-org:102:authorize-http-cash';
const SWAP_ID = 'authorize-http-swap-1';
const ledgerIdentifier = { assetIdentifierType: 'CAIP-19', network: 'inmemory', standard: 'mock', tokenId: '' };

const post = async (path: string, body: unknown, idempotencyKey: string): Promise<any> => {
  const rsp = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(body),
  });
  expect(rsp.status).toBe(200);
  return rsp.json();
};

/** The operation of a pending answer, read until it completes. */
const completed = async (pending: any): Promise<any> => {
  expect(pending.isCompleted).toBe(false);
  expect(pending.cid).toBeTruthy();
  for (let i = 0; i < 50; i++) {
    const rsp = await fetch(`${baseUrl()}/operations/status/${pending.cid}`);
    const status: any = await rsp.json();
    if (status.operation?.isCompleted) return status;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`operation ${pending.cid} did not complete`);
};

const apiAsset = (resourceId: string) => ({ resourceId, ledgerIdentifier });

const legAccount = (finId: string, assetId: string) => ({
  finp2pAccount: {
    account: { type: 'finId', finId, orgId: 'my-org', custodian: { orgId: 'my-org' } },
    asset: { id: assetId, ledgerIdentifier },
  },
});

const signature = { template: { type: 'hashList', hashGroups: [], hash: '' }, signature: '0xsig', hashFunc: 'sha3-256' };

const createAndIssue = async (resourceId: string, finId: string, quantity: string) => {
  const created = await completed(await post('/assets/create', { asset: { type: 'finp2p', resourceId } }, `create-${resourceId}`));
  expect(created.operation.response).toBeDefined();
  const issued = await completed(await post('/assets/issue', {
    nonce: '0xnonce', destination: { finId, asset: apiAsset(resourceId) }, quantity,
    signature, executionContext: { executionPlanId: 'plan-1', instructionSequenceNumber: 1 },
  }, `issue-${resourceId}`));
  expect(issued.operation.response.operationType).toBe('issue');
};

const balanceOf = async (finId: string, resourceId: string): Promise<string> => {
  const rsp = await fetch(`${baseUrl()}/assets/getBalance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner: { finId, asset: apiAsset(resourceId) } }),
  });
  const body: any = await rsp.json();
  return body.balance;
};

describe('AUTHORIZE over HTTP with the workflow proxy', () => {
  test('authorize and the authorize revert answer pending and complete by cid', async () => {
    await createAndIssue(SECURITY, SELLER, '100');
    await createAndIssue(CASH, BUYER, '1000');

    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const authorize = await completed(await post('/assets/authorize', {
      nonce: '0xnonce',
      operationId: 'authorize-http-op-1',
      source: { finId: SELLER, asset: apiAsset(SECURITY) },
      destination: { finId: BUYER, asset: apiAsset(SECURITY) },
      quantity: '10',
      expiry: deadline,
      signature,
      executionContext: { executionPlanId: 'plan-1', instructionSequenceNumber: 2 },
      relatedInstruction: {
        type: 'swap',
        swapOperationId: SWAP_ID,
        asset: { source: legAccount(SELLER, SECURITY), destination: legAccount(BUYER, SECURITY), amount: '10' },
        settlement: { source: legAccount(BUYER, CASH), destination: legAccount(SELLER, CASH), amount: '100' },
        deadline,
      },
    }, 'authorize-http-ik-1'));

    expect(authorize.type).toBe('receipt');
    expect(authorize.operation.error).toBeUndefined();
    expect(authorize.operation.response.operationType).toBe('authorize');
    expect(authorize.operation.response.destination).toBeUndefined();
    expect(await balanceOf(SELLER, SECURITY)).toBe('90');

    const revert = await completed(await post('/assets/rollback', {
      operationId: SWAP_ID,
      source: { finId: SELLER, asset: apiAsset(SECURITY) },
      quantity: '0',
      rollbackType: 'authorize',
      executionContext: { executionPlanId: 'plan-1', instructionSequenceNumber: 5 },
    }, 'authorize-http-ik-2'));

    expect(revert.type).toBe('receipt');
    expect(revert.operation.error).toBeUndefined();
    expect(revert.operation.response.operationType).toBe('revertAuthorize');
    expect(revert.operation.response.quantity).toBe('10');
    expect(await balanceOf(SELLER, SECURITY)).toBe('100');
  });
});
