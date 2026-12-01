
import { businessLogicTests } from './business-logic.test';
import { tokenLifecycleTests } from './token-lifecycle.test';
import { insufficientBalanceTest } from './insufficient-balance.test';
import { mappingOperationsTests } from './mapping-operations.test';
import { swapOperationsTests } from './swap-operations.test';
import { capabilitiesTests } from './capabilities.test';
import { LedgerProfile } from './utils/ledger-profile';

export * as callbackServer from './callback-server/server';
export * as contractAddress from './utils/contract-address';
export * as decimal from './utils/decimal';
export { LedgerProfile, DEFAULT_LEDGER_PROFILE } from './utils/ledger-profile';

export interface AdapterTestConfig {
  mapping?: boolean;
  /** Runs the `POST /assets/swap` suite; only for adapters implementing `TokenService.swap`. */
  swap?: boolean;
  /**
   * Runs the asset capabilities suite (create-asset capabilities, `POST /assets/getCapabilities`,
   * `executionContext.contract`); only for adapters implementing `TokenService.getCapabilities`.
   * The base suites send ISSUE, TRANSFER, HOLD, RELEASE, REVERT_HOLD and REDEEM (and SWAP with
   * `swap`) with no contract, so the adapter must list those instructions as native.
   */
  capabilities?: boolean;
  /**
   * With `capabilities`, set to false when the adapter lists no TRANSFER contract that admits the
   * amount the tests send: the contract-transfer tests are skipped. Defaults to true.
   */
  contractTransfers?: boolean;
  /**
   * Ledger-specific identifier formats (network, standard, tokenId generator)
   * and signing parameters. Merged over `global.ledgerProfile` (set by the
   * adapter's jest test environment) and the built-in EVM defaults.
   */
  ledger?: Partial<LedgerProfile>;
}

/**
 * `config.mapping` gates ONLY the mapping-CRUD test suite
 * (`mappingOperationsTests`) — depth-asserts on the mapping API that
 * on-chain-credential-only adapters can't satisfy.
 *
 * Actor pre-registration via `TestDataBuilder.buildActor` is independent
 * of this flag: it always POSTs the actor's `finId → ledgerAccountId`
 * to keep buildActor-style fixtures derivation-independent, and it's
 * idempotent for adapters that map-then-derive.
 */
export function runAdapterTests(config?: AdapterTestConfig) {
  describe('FinP2P Adapter Test Suite', () => {
    businessLogicTests(config?.ledger);
    tokenLifecycleTests(config?.ledger);
    insufficientBalanceTest(config?.ledger);
    if (config?.mapping) {
      mappingOperationsTests();
    }
    if (config?.swap) {
      swapOperationsTests(config?.ledger);
    }
    if (config?.capabilities) {
      capabilitiesTests(config?.ledger, { contractTransfers: config.contractTransfers });
    }
  });
}

