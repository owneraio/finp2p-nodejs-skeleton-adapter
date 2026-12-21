import { BusinessError, ExecutionContext, InstructionCapability } from './models';

/** The service method of each instruction that takes an execution context; REVERT_HOLD is `rollback`. */
export const INSTRUCTION_OF = {
  issue: 'INSTRUCTION_ISSUE',
  transfer: 'INSTRUCTION_TRANSFER',
  hold: 'INSTRUCTION_HOLD',
  release: 'INSTRUCTION_RELEASE',
  rollback: 'INSTRUCTION_REVERT_HOLD',
  redeem: 'INSTRUCTION_REDEEM',
  move: 'INSTRUCTION_MOVE',
  swap: 'INSTRUCTION_SWAP',
} as const;

export type InstructionMethod = keyof typeof INSTRUCTION_OF;

const METHODS = Object.keys(INSTRUCTION_OF) as InstructionMethod[];

/** An adapter's hardcoded contracts: kind name to the CAIP-10 ids of its deployments, spelled as the asset lists them. */
export type WellKnown = { readonly [kind: string]: readonly string[] };

/** The kind switch: per kind of the file, per method the kind runs, the handle built from the address part of an id. */
export type Runners<W extends WellKnown> = {
  readonly [K in keyof W]: { readonly [M in InstructionMethod]?: (address: string) => unknown }
};

type MethodsOf<R> = { [K in keyof R]: keyof R[K] }[keyof R] & InstructionMethod;
type KindsFor<R, M> = { [K in keyof R]: M extends keyof R[K] ? K : never }[keyof R];
type HandleOf<R, M extends InstructionMethod> = {
  [K in keyof R]: R[K] extends { readonly [P in M]: (address: string) => infer H } ? H : never
}[keyof R];

/**
 * The context of a method that runs only through a contract: `ExecutionContext`, the contract the
 * router named, and its handle under the method's name (`exCtx.swap` on swap). It is an intersection,
 * so a field added to `ExecutionContext` is here too.
 */
export type ContractContext<R, M extends InstructionMethod> =
  ExecutionContext & { contract: string, contractFormat: 'caip10' } & { readonly [P in M]: HandleOf<R, M> };

/** The context of a method that runs natively too: the handle is set only when the request names a contract. */
export type NativeOrContractContext<R, M extends InstructionMethod> =
  ContractContext<R, M> | (ExecutionContext & { readonly [P in M]?: undefined }) | undefined;

/**
 * Registers an adapter's contracts once, at app creation. `native` lists the methods that run with
 * no contract; it defaults to every method that no kind runs.
 */
export function defineContracts<W extends WellKnown, R extends Runners<W>>(
  wellKnown: W, runners: R, native?: readonly InstructionMethod[],
) {
  const served = new Set<string>(Object.values(runners).flatMap((kind) => Object.keys(kind as object)));
  const natives = new Set<string>(native ?? METHODS.filter((method) => !served.has(method)));

  /** The context a method gets: as sent when it names no contract, with the handle when it names a listed one. */
  const resolve = (method: InstructionMethod, ctx: ExecutionContext | null | undefined): ExecutionContext | undefined => {
    if (ctx?.contract === undefined) {
      if (!natives.has(method)) throw new BusinessError(501, `${INSTRUCTION_OF[method]} is not native here, and the request names no contract`);
      return ctx ?? undefined;
    }
    const id = ctx.contract;
    // the router sends the id exactly as the asset lists it, so it is compared byte for byte; an id may sit under several kinds
    const kinds = ctx.contractFormat === 'caip10' ? Object.keys(wellKnown).filter((k) => wellKnown[k].includes(id)) : [];
    const make = kinds.map((k) => (runners[k] as Runners<W>[keyof W])[method]).find((run) => run !== undefined);
    if (!make) throw new BusinessError(501, `contract ${id} is not listed here for ${INSTRUCTION_OF[method]}`);
    // a contract is immutable and a handle only keeps its address: no cache. The handle is not enumerable,
    // so JSON (the workflow store, a receipt that carries the context, a log line) sees the plain context.
    return Object.defineProperty({ ...ctx }, method, { value: make(id.split(':')[2]) });
  };

  return {
    /**
     * Wraps a service so that each instruction method gets its resolved context. Wrap it inside the
     * workflow proxy: the proxy stores the plain context, and each run and each replay resolves it.
     */
    serve<S extends object>(service: S): S {
      return new Proxy(service, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function' || typeof prop !== 'string' || !Object.prototype.hasOwnProperty.call(INSTRUCTION_OF, prop)) return value;
          // exCtx is the last argument of every instruction method; a replayed undefined comes back as null
          return async (...args: unknown[]) => value.apply(target,
            [...args.slice(0, -1), resolve(prop as InstructionMethod, args[args.length - 1] as ExecutionContext | null | undefined)]);
        },
      });
    },

    /**
     * The capability list of an asset on `chain` (CAIP-2): each method with its listed ids on that
     * chain, each id once, native when it runs with no contract. A method with neither is left out.
     */
    capabilities(chain: string, listed: { readonly [M in MethodsOf<R>]: readonly W[KindsFor<R, M> & keyof W][number][] }): InstructionCapability[] {
      return METHODS.flatMap((method): InstructionCapability[] => {
        const instructionType = INSTRUCTION_OF[method];
        // a contract listed twice makes the router drop the list
        const ids = [...new Set((listed as { readonly [M in InstructionMethod]?: readonly string[] })[method] ?? [])];
        const contracts = ids.filter((id) => id.startsWith(`${chain}:`)).map((address) => ({ address, addressFormat: 'caip10' as const }));
        if (contracts.length === 0) return natives.has(method) ? [{ instructionType, native: true }] : [];
        return [{ instructionType, native: natives.has(method), contracts }];
      });
    },
  };
}
