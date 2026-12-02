import { ExecutionContext, InstructionCapability } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { sameContract } from './contract-address';

export const INSTRUCTION_TRANSFER = 'INSTRUCTION_TRANSFER';
export const INSTRUCTION_ISSUE = 'INSTRUCTION_ISSUE';
export const INSTRUCTION_REDEEM = 'INSTRUCTION_REDEEM';
export const INSTRUCTION_HOLD = 'INSTRUCTION_HOLD';
export const INSTRUCTION_RELEASE = 'INSTRUCTION_RELEASE';
export const INSTRUCTION_REVERT_HOLD = 'INSTRUCTION_REVERT_HOLD';
export const INSTRUCTION_SWAP = 'INSTRUCTION_SWAP';

/**
 * Every sample asset lists every instruction the sample runs, each native. Transfers can also go
 * through two in-memory gates; the other instructions list no contract.
 */
export const sampleCapabilities = (): InstructionCapability[] => [
  {
    instructionType: INSTRUCTION_TRANSFER,
    native: true,
    contracts: [
      { address: 'inmemory:mock:transfer-gate', addressFormat: 'caip10', restrictions: { minAmount: '1' } },
      { address: 'https://gate.sample.example/transfer', addressFormat: 'url' },
    ],
  },
  { instructionType: INSTRUCTION_ISSUE, native: true },
  { instructionType: INSTRUCTION_REDEEM, native: true },
  { instructionType: INSTRUCTION_HOLD, native: true },
  { instructionType: INSTRUCTION_RELEASE, native: true },
  { instructionType: INSTRUCTION_REVERT_HOLD, native: true },
  { instructionType: INSTRUCTION_SWAP, native: true },
];

/**
 * Why the request cannot run, or undefined when it can. A named contract must be one the instruction
 * lists; a request with no contract needs the instruction to be marked native.
 */
export const contractRefusal = (
  capabilities: InstructionCapability[], instruction: string, exCtx: ExecutionContext | undefined,
): string | undefined => {
  if (exCtx?.contract === undefined) {
    return capabilities.some((c) => c.instructionType === instruction && c.native === true)
      ? undefined
      : `${instruction} needs a contract, it is not native`;
  }
  const { contract, contractFormat } = exCtx;
  const listed = capabilities.some((c) => c.instructionType === instruction
    && c.contracts?.some((k) => sameContract(k, { address: contract, addressFormat: contractFormat ?? k.addressFormat })));
  return listed ? undefined : `contract ${contract} is not listed for ${instruction}`;
};
