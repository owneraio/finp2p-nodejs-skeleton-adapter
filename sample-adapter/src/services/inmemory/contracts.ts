import {
  InstructionCapability, logger, NativeOrContractContext, Runners, defineContracts,
} from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { Storage } from './storage';
import { SAMPLE_CHAIN, WELL_KNOWN } from './well-known';

/** A call to an in-memory contract: it moves a holding on the ledger, as the contract would on a real one. */
export type ContractCall = (storage: Storage, from: string, to: string, quantity: string, assetId: string) => void;

const inMemoryContract = (address: string): ContractCall => (storage, from, to, quantity, assetId) => {
  logger.info(`Contract ${address} moves ${quantity} of ${assetId} from ${from} to ${to}`);
  storage.move(from, to, quantity, assetId);
};

/** The kind switch: per kind of the well-known file, the instruction it runs and the handle for an address. */
export const RUN = {
  'transfer-gate': { transfer: inMemoryContract },
  'swap-venue': { swap: inMemoryContract },
} satisfies Runners<typeof WELL_KNOWN>;

/**
 * Every instruction the sample implements also runs natively, since the adapter-tests base suites
 * send no contract. MOVE is left out: the sample does not implement it.
 */
export const CONTRACTS = defineContracts(WELL_KNOWN, RUN, ['issue', 'transfer', 'hold', 'release', 'rollback', 'redeem', 'swap']);

/** The context transfer gets: `exCtx.transfer` is the gate the router named, if it named one. */
export type TransferContext = NativeOrContractContext<typeof RUN, 'transfer'>;

/** The context swap gets: `exCtx.swap` is the venue the router named, if it named one. */
export type SwapContext = NativeOrContractContext<typeof RUN, 'swap'>;

/** The list every sample asset reports, at creation and from getCapabilities. */
export const sampleCapabilities = (): InstructionCapability[] => CONTRACTS.capabilities(SAMPLE_CHAIN, {
  transfer: WELL_KNOWN['transfer-gate'],
  swap: WELL_KNOWN['swap-venue'],
});
