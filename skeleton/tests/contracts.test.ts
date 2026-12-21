import { BusinessError, ExecutionContext } from '../src/models';
import { ContractContext, NativeOrContractContext, Runners, defineContracts } from '../src/contracts';

const ALLOWANCE = 'eip155:11155111:0x23a3CA711f4AD7593b9558ff5e03B035b97DA023';
const PERMIT2 = 'eip155:11155111:0xB4f02d437373b4F1aE411b4f95b4d505D9e46559';
// on another chain, so the chain filter of the list has something to leave out
const MAINNET = 'eip155:1:0x1111111111111111111111111111111111111111';

const WELL_KNOWN = {
  'allowance-swap': [ALLOWANCE, MAINNET],
  'permit2-swap': [PERMIT2],
} as const;

/** What a swap handle stands for here: the venue at an address, and whether a leg expires at the deadline. */
type Venue = { address: string, expires: boolean };

const RUN = {
  'allowance-swap': { swap: (address): Venue => ({ address, expires: false }) },
  'permit2-swap': { swap: (address): Venue => ({ address, expires: true }) },
} satisfies Runners<typeof WELL_KNOWN>;

const CONTRACTS = defineContracts(WELL_KNOWN, RUN);
type SwapContext = ContractContext<typeof RUN, 'swap'>;

const ctx = (contract?: string, contractFormat?: ExecutionContext['contractFormat']): ExecutionContext =>
  ({ planId: 'plan-1', sequence: 1, ...(contract !== undefined ? { contract } : {}), ...(contractFormat !== undefined ? { contractFormat } : {}) });

/** The arguments of an instruction method: exCtx is always the last one. */
const args = (exCtx: ExecutionContext | null | undefined) => ['ik', 'nonce', 'op', {}, {}, 1, 0, exCtx];

/** A service that answers 'ran' and keeps the context each method got. */
const recording = () => {
  const seen: unknown[] = [];
  const service = {
    async swap(...a: unknown[]) { seen.push(a[a.length - 1]); return 'ran'; },
    async hold(...a: unknown[]) { seen.push(a[a.length - 1]); return 'ran'; },
  };
  return { seen, service };
};

describe('defineContracts serve', () => {
  test.each([
    { kind: 'allowance-swap', contract: ALLOWANCE, expires: false },
    { kind: 'permit2-swap', contract: PERMIT2, expires: true },
  ])('a $kind contract reaches swap with its handle under exCtx.swap', async ({ contract, expires }) => {
    const { seen, service } = recording();

    expect(await CONTRACTS.serve(service).swap(...args(ctx(contract, 'caip10')))).toBe('ran');

    const got = seen[0] as SwapContext;
    expect(got.swap).toEqual({ address: contract.split(':')[2], expires });
    expect(got.contract).toBe(contract);
    expect(got.planId).toBe('plan-1');
  });

  test.each([
    { name: 'no contract for a method that runs only through one', method: 'swap', exCtx: ctx(), reason: /INSTRUCTION_SWAP is not native here, and the request names no contract/ },
    { name: 'a replay, where an absent context comes back as null', method: 'swap', exCtx: null, reason: /names no contract/ },
    { name: 'an id in another spelling: compared byte for byte', method: 'swap', exCtx: ctx(ALLOWANCE.toLowerCase(), 'caip10'), reason: /not listed here for INSTRUCTION_SWAP/ },
    { name: 'a listed id sent as opaque: the format is part of the key', method: 'swap', exCtx: ctx(ALLOWANCE, 'opaque'), reason: /not listed/ },
    { name: 'a listed id with no format', method: 'swap', exCtx: ctx(ALLOWANCE), reason: /not listed/ },
    { name: 'an id the file does not know', method: 'swap', exCtx: ctx('eip155:11155111:0x0000000000000000000000000000000000000001', 'caip10'), reason: /not listed/ },
    { name: 'a contract named for a native method', method: 'hold', exCtx: ctx(ALLOWANCE, 'caip10'), reason: /not listed here for INSTRUCTION_HOLD/ },
  ])('refuses with 501: $name', async ({ method, exCtx, reason }) => {
    const { seen, service } = recording();
    const served = CONTRACTS.serve(service);

    const call = method === 'swap' ? served.swap(...args(exCtx)) : served.hold(...args(exCtx));

    await expect(call).rejects.toBeInstanceOf(BusinessError);
    await expect(call).rejects.toMatchObject({ code: 501, message: expect.stringMatching(reason) });
    expect(seen).toEqual([]);
  });

  test('a native method gets its context as sent, and a replayed null as undefined', async () => {
    const { seen, service } = recording();
    const served = CONTRACTS.serve(service);
    const sent = ctx();

    await served.hold(...args(sent));
    await served.hold(...args(null));

    expect(seen[0]).toBe(sent);
    expect(seen[1]).toBeUndefined();
  });

  test('a method the service does not implement stays absent, and other members pass through', () => {
    const served = CONTRACTS.serve({ ...recording().service, name: 'sample' });

    expect((served as { move?: unknown }).move).toBeUndefined();
    expect(served.name).toBe('sample');
  });

  test('a method listed in native runs with no contract and still resolves a listed one', async () => {
    const { seen, service } = recording();
    const served = defineContracts(WELL_KNOWN, RUN, ['swap', 'hold']).serve(service);

    await served.swap(...args(ctx()));
    await served.swap(...args(ctx(PERMIT2, 'caip10')));

    expect(seen[0]).toEqual(ctx());
    expect((seen[1] as SwapContext).swap.expires).toBe(true);
  });

  test('an id listed under two kinds runs through the kind that runs the method', async () => {
    const shared = { gate: [ALLOWANCE], venue: [ALLOWANCE] } as const;
    const run = {
      gate: { transfer: (address): Venue => ({ address, expires: false }) },
      venue: { swap: (address): Venue => ({ address, expires: true }) },
    } satisfies Runners<typeof shared>;
    const { seen, service } = recording();

    await defineContracts(shared, run).serve(service).swap(...args(ctx(ALLOWANCE, 'caip10')));

    expect((seen[0] as ContractContext<typeof run, 'swap'>).swap.expires).toBe(true);
  });

  test('the handle is not enumerable: JSON of the context, as the workflow store writes a receipt that carries it, is the context as sent', async () => {
    // a handle JSON cannot write
    const run = {
      'allowance-swap': { swap: (address) => ({ address, chainId: 11155111n }) },
      'permit2-swap': {},
    } satisfies Runners<typeof WELL_KNOWN>;
    const { seen, service } = recording();
    const sent = ctx(ALLOWANCE, 'caip10');

    await defineContracts(WELL_KNOWN, run).serve(service).swap(...args(sent));

    expect((seen[0] as ContractContext<typeof run, 'swap'>).swap.chainId).toBe(11155111n);
    expect(JSON.parse(JSON.stringify(seen[0]))).toEqual(sent);
  });
});

describe('defineContracts capabilities', () => {
  test('lists the 7 native instructions and the swap ids of the chain, each once', () => {
    // a duplicate, as a spread of two kinds can give
    const list = CONTRACTS.capabilities('eip155:11155111', { swap: [ALLOWANCE, MAINNET, PERMIT2, ALLOWANCE] });

    expect(list).toHaveLength(8);
    expect(list.filter(({ native }) => native).map(({ instructionType }) => instructionType)).toEqual([
      'INSTRUCTION_ISSUE', 'INSTRUCTION_TRANSFER', 'INSTRUCTION_HOLD', 'INSTRUCTION_RELEASE',
      'INSTRUCTION_REVERT_HOLD', 'INSTRUCTION_REDEEM', 'INSTRUCTION_MOVE',
    ]);
    expect(list.find(({ instructionType }) => instructionType === 'INSTRUCTION_SWAP')).toEqual({
      instructionType: 'INSTRUCTION_SWAP',
      native: false,
      contracts: [{ address: ALLOWANCE, addressFormat: 'caip10' }, { address: PERMIT2, addressFormat: 'caip10' }],
    });
  });

  test('a method that is not native and has no id on the chain is left out', () => {
    const list = CONTRACTS.capabilities('stellar:testnet', { swap: [ALLOWANCE] });

    expect(list).toHaveLength(7);
    expect(list.map(({ instructionType }) => instructionType)).not.toContain('INSTRUCTION_SWAP');
  });

  test('native lists exactly the methods it names, with their contracts', () => {
    const list = defineContracts(WELL_KNOWN, RUN, ['issue', 'swap']).capabilities('eip155:1', { swap: [MAINNET] });

    expect(list).toEqual([
      { instructionType: 'INSTRUCTION_ISSUE', native: true },
      { instructionType: 'INSTRUCTION_SWAP', native: true, contracts: [{ address: MAINNET, addressFormat: 'caip10' }] },
    ]);
  });
});

/** True only when A and B are the same type. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Extends<A, B> = [A] extends [B] ? true : false;
/** True when every field of ExecutionContext has the same type on C, except the two that serve sets. */
type KeepsFields<C> = false extends {
  [K in Exclude<keyof ExecutionContext, 'contract' | 'contractFormat'>]-?: Equal<C[K & keyof C], ExecutionContext[K]>
}[Exclude<keyof ExecutionContext, 'contract' | 'contractFormat'>] ? false : true;

describe('the typed context extends ExecutionContext', () => {
  test('at compile time: assignable to ExecutionContext, every field kept, the handle typed', () => {
    const assignable: Extends<SwapContext, ExecutionContext> = true;
    const nativeOrContractAssignable: Extends<NativeOrContractContext<typeof RUN, 'swap'>, ExecutionContext | undefined> = true;
    const everyKey: Extends<keyof ExecutionContext, keyof SwapContext> = true;
    const fieldsKept: KeepsFields<SwapContext> = true;
    // contract and contractFormat are narrowed: serve sets the handle only for a caip10 contract
    const contractNarrowed: Extends<SwapContext['contract'], ExecutionContext['contract']> = true;
    const formatNarrowed: Extends<SwapContext['contractFormat'], ExecutionContext['contractFormat']> = true;
    const handleTyped: Equal<SwapContext['swap'], Venue> = true;
    const asBase = (c: SwapContext): ExecutionContext => c;

    expect([assignable, nativeOrContractAssignable, everyKey, fieldsKept, contractNarrowed, formatNarrowed, handleTyped]).not.toContain(false);
    expect(asBase).toBeDefined();
  });

  test('at run time: a field serve does not know still reaches the method', async () => {
    const { seen, service } = recording();
    const served = CONTRACTS.serve(service);
    // a field ExecutionContext may get later, sent by a newer router
    const later = { routedBy: 'router-2' };

    await served.swap(...args({ ...ctx(ALLOWANCE, 'caip10'), ...later } as ExecutionContext));
    await served.hold(...args({ ...ctx(), ...later } as ExecutionContext));

    expect(seen[0]).toMatchObject({ ...later, contract: ALLOWANCE, swap: { expires: false } });
    expect(seen[1]).toMatchObject(later);
  });

  test('a native method narrows the handle by its presence', () => {
    const handle = (c: NativeOrContractContext<typeof RUN, 'swap'>): Venue | undefined => (c?.swap ? c.swap : undefined);

    expect(handle(undefined)).toBeUndefined();
    expect(handle(ctx())).toBeUndefined();
  });
});

describe('what does not compile', () => {
  test('the @ts-expect-error lines below are each a compile error', () => {
    // @ts-expect-error a kind of the file with no RUN entry
    const missingKind = { 'allowance-swap': { swap: (address: string) => address } } satisfies Runners<typeof WELL_KNOWN>;
    // @ts-expect-error a method name that is not an instruction method
    const wrongMethod = { 'allowance-swap': { swop: (address: string) => address }, 'permit2-swap': {} } satisfies Runners<typeof WELL_KNOWN>;
    // @ts-expect-error a swap context has no hold member
    const noHold = (c: SwapContext) => c.hold;
    // @ts-expect-error an id that is not in the file cannot be listed
    const unknownId = () => CONTRACTS.capabilities('eip155:1', { swap: ['eip155:1:0x2222222222222222222222222222222222222222'] });
    // @ts-expect-error the served method swap must be listed
    const swapMissing = () => CONTRACTS.capabilities('eip155:1', {});

    expect([missingKind, wrongMethod, noHold, unknownId, swapMissing]).toHaveLength(5);
  });
});
