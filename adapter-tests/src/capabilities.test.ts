import axios from 'axios';
import { LedgerAPI } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { LedgerAPIClient } from './api/api';
import { TestDataBuilder } from './utils/test-builders';
import { LedgerProfile, resolveLedgerProfile } from './utils/ledger-profile';
import { TestHelpers } from './utils/test-assertions';
import { TestFixtures } from './utils/test-fixtures';
import { ACTOR_NAMES, SCENARIOS } from './utils/test-constants';
import { generateId } from './utils/utils';
import { amountWithinLimits, limitsOrdered } from './utils/decimal';
import {
  CONTRACT_ADDRESS_FORMATS, isValidContractAddress, normalizeContractAddress, respellContractAddress, sameContract, unlistedContractAddress,
} from './utils/contract-address';

type Capabilities = LedgerAPI['schemas']['instructionCapabilities'][];
type Contract = LedgerAPI['schemas']['contractCapability'];

// The values the API accepts for instructionType; the router refuses any other,
// including INSTRUCTION_UNSPECIFIED and the router step INSTRUCTION_AWAIT.
const INSTRUCTION_TYPES = [
  'INSTRUCTION_HOLD', 'INSTRUCTION_TRANSFER', 'INSTRUCTION_RELEASE', 'INSTRUCTION_ISSUE',
  'INSTRUCTION_REVERT_HOLD', 'INSTRUCTION_REDEEM', 'INSTRUCTION_MOVE', 'INSTRUCTION_SWAP',
];
const ADDRESS = /^\S(.*\S)?$/;
const AMOUNT = /^[0-9]+(\.[0-9]+)?$/;
const TRANSFER = 'INSTRUCTION_TRANSFER';

/** The address in the form the router compares; one that does not parse stays as written. */
const comparable = ({ address, addressFormat }: Contract) => normalizeContractAddress(address, addressFormat) ?? address;

/** The contract key the router compares: its format and the normalized address. */
const contractKey = (contract: Contract) => `${contract.addressFormat}|${comparable(contract)}`;

/** Asserts a capability list follows the adapter API: ids, native or a contract, contract addresses and formats, limits. */
const expectValidCapabilities = (capabilities: Capabilities) => {
  const instructions = capabilities.map(({ instructionType }) => instructionType);
  expect(new Set(instructions).size).toBe(instructions.length);
  for (const { instructionType, contracts, native } of capabilities) {
    expect(INSTRUCTION_TYPES).toContain(instructionType);
    // the router refuses an instruction that is neither native nor lists a contract
    expect([undefined, true, false]).toContain(native);
    expect(native === true || (contracts ?? []).length > 0).toBe(true);
    const keys = (contracts ?? []).map(contractKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { address, addressFormat, restrictions } of contracts ?? []) {
      expect(address).toMatch(ADDRESS);
      expect(CONTRACT_ADDRESS_FORMATS).toContain(addressFormat);
      expect(isValidContractAddress(address, addressFormat)).toBe(true);
      for (const limit of [restrictions?.minAmount, restrictions?.maxAmount]) {
        if (limit !== undefined) {
          expect(limit).toMatch(AMOUNT);
        }
      }
      // the router refuses a minimum above the maximum
      expect(limitsOrdered(restrictions)).toBe(true);
    }
  }
};

/** Capabilities with every address in its normalized form, as the router would compare two lists. */
const normalized = (capabilities: Capabilities) => capabilities.map(({ instructionType, contracts, native }) => ({
  instructionType,
  native: native === true,
  contracts: contracts?.map((contract) => ({
    ...contract, address: comparable(contract),
  })),
}));

export interface CapabilitiesTestOptions {
  /**
   * Set to false when the adapter lists no TRANSFER contract that admits the amount the tests send;
   * the three contract-transfer tests are then skipped. The default runs them.
   */
  contractTransfers?: boolean;
}

/**
 * Opt-in suite for adapters that report asset capabilities. Unless `contractTransfers` is false,
 * the adapter must list a contract for `INSTRUCTION_TRANSFER` that admits the amount sent; the
 * suite runs a transfer through a listed contract, through another spelling of it, and one through
 * an unlisted address that must be refused, comparing addresses the way the router does:
 * normalized by format. It also sends a transfer with no contract: one the adapter does not mark
 * native must be refused, one it marks native must run. The base suites send ISSUE, TRANSFER, HOLD,
 * RELEASE, REVERT_HOLD and REDEEM (and SWAP with `swap`) with no contract, so with capabilities on
 * the adapter must list those instructions as native.
 */
export function capabilitiesTests(ledger?: Partial<LedgerProfile>, options?: CapabilitiesTestOptions) {
  describe('Asset Capabilities', () => {

    let client: LedgerAPIClient;
    let builder: TestDataBuilder;
    let fixtures: TestFixtures;
    let orgId: string;

    const scenario = SCENARIOS.CAPABILITIES;

    beforeAll(async () => {
      // @ts-ignore
      client = new LedgerAPIClient(global.serverAddress, global.callbackServer, global.serverBaseAddress);
      // @ts-ignore
      orgId = global.orgId;

      builder = new TestDataBuilder(orgId, resolveLedgerProfile(ledger), client);
      fixtures = new TestFixtures(client, builder);
    });

    const createAsset = async () => {
      const asset = builder.buildFinP2PAsset();
      const created = await TestHelpers.createAssetAndWait(client, builder.buildCreateAssetRequest({ asset }));
      return { asset, created };
    };

    const transferContracts = (capabilities: Capabilities): Contract[] =>
      capabilities.find(({ instructionType }) => instructionType === TRANSFER)?.contracts ?? [];

    /** The first TRANSFER contract whose limits admit the amount the tests send, compared as exact decimals. */
    const transferContract = (capabilities: Capabilities): Contract => {
      const contract = transferContracts(capabilities).find(({ restrictions }) => amountWithinLimits(String(scenario.AMOUNT), restrictions));
      if (!contract) {
        const reason = transferContracts(capabilities).length === 0
          ? `the adapter lists no contract for ${TRANSFER}`
          : `no contract listed for ${TRANSFER} admits the amount ${scenario.AMOUNT}`;
        throw new Error(`${reason}, so there is no contract to send; set contractTransfers: false to skip the contract-transfer tests`);
      }
      return contract;
    };

    // an adapter that lists no admitting contract turns these tests off, so the report shows them skipped
    const contractTest = options?.contractTransfers === false ? test.skip : test;

    const setupTransfer = async () => {
      const seller = await builder.buildActor(ACTOR_NAMES.SELLER);
      const buyer = await builder.buildActor(ACTOR_NAMES.BUYER);
      const { asset } = await fixtures.setupAssetWithBalance({ actor: seller, asset: builder.buildFinP2PAsset(), balance: scenario.ISSUED });
      const { capabilities } = await client.tokens.getCapabilities({ asset });
      return { seller, buyer, asset, capabilities };
    };

    const buildTransfer = (
      { seller, buyer, asset }: Awaited<ReturnType<typeof setupTransfer>>,
      contract: string,
      contractFormat: Contract['addressFormat'],
    ) => builder.buildSignedTransferRequest({
      seller, buyer, asset, amount: scenario.AMOUNT, settlementAmount: scenario.SETTLEMENT_AMOUNT,
      // the router always sends the format with the contract
      executionContext: { executionPlanId: generateId(), instructionSequenceNumber: 1, contract, contractFormat },
    });

    // the router names no contract for a native instruction, and sends neither contract nor contractFormat
    const buildContractlessTransfer = ({ seller, buyer, asset }: Awaited<ReturnType<typeof setupTransfer>>) =>
      builder.buildSignedTransferRequest({
        seller, buyer, asset, amount: scenario.AMOUNT, settlementAmount: scenario.SETTLEMENT_AMOUNT,
        executionContext: { executionPlanId: generateId(), instructionSequenceNumber: 1 },
      });

    test('create asset reports capabilities in the response', async () => {
      const { created } = await createAsset();

      expect(created.error).toBeUndefined();
      const capabilities = created.response?.capabilities;
      expect(capabilities).toBeDefined();
      expect(capabilities!.length).toBeGreaterThan(0);
      expectValidCapabilities(capabilities!);
    });

    test('getCapabilities returns the list reported at creation', async () => {
      const { asset, created } = await createAsset();

      const { capabilities } = await client.tokens.getCapabilities({ asset });

      expectValidCapabilities(capabilities);
      expect(normalized(capabilities)).toStrictEqual(normalized(created.response?.capabilities ?? []));
    });

    test('getCapabilities for an unknown asset answers 404 with error code 1101', async () => {
      const unknown = builder.buildFinP2PAsset();

      // raw axios: the client rejects with the message only, which drops the body
      const response = await axios.post(
        `${client.tokens.host}/assets/getCapabilities`,
        { asset: unknown },
        { headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, validateStatus: () => true },
      );

      expect(response.status).toBe(404);
      // 1101 (ResourceNotFoundErr) is the only code the router reads as an unknown asset
      expect(response.data?.errors?.[0]?.code).toBe(1101);
    });

    contractTest('a transfer through a listed contract address executes and moves the funds', async () => {
      const setup = await setupTransfer();
      const { seller, buyer, asset, capabilities } = setup;
      const contract = transferContract(capabilities);

      const receipt = await TestHelpers.transferAndGetReceipt(client, await buildTransfer(setup, contract.address, contract.addressFormat));

      expect(receipt.operationType).toBe('transfer');
      await client.expectBalance({ finId: seller.finId, asset }, scenario.ISSUED - scenario.AMOUNT);
      await client.expectBalance({ finId: buyer.finId, asset }, scenario.AMOUNT);
    });

    contractTest('a transfer through another spelling of a listed address executes', async () => {
      const setup = await setupTransfer();
      const { seller, buyer, asset, capabilities } = setup;
      const contract = transferContract(capabilities);
      const { address, addressFormat } = contract;
      const respelled = respellContractAddress(address, addressFormat);
      if (respelled === address) {
        // url and opaque addresses have a single spelling, so there is nothing to compare
        return;
      }
      expect(sameContract({ address: respelled, addressFormat }, { address, addressFormat })).toBe(true);

      const receipt = await TestHelpers.transferAndGetReceipt(client, await buildTransfer(setup, respelled, addressFormat));

      expect(receipt.operationType).toBe('transfer');
      await client.expectBalance({ finId: seller.finId, asset }, scenario.ISSUED - scenario.AMOUNT);
      await client.expectBalance({ finId: buyer.finId, asset }, scenario.AMOUNT);
    });

    contractTest('a transfer through an address the asset does not list is refused without moving funds', async () => {
      const setup = await setupTransfer();
      const { seller, buyer, asset, capabilities } = setup;
      const contract = transferContract(capabilities);
      // well formed for its format, so only a check against the list can refuse it
      const unlisted = unlistedContractAddress(contract, generateId());
      expect(isValidContractAddress(unlisted, contract.addressFormat)).toBe(true);
      for (const listed of transferContracts(capabilities)) {
        expect(sameContract({ address: unlisted, addressFormat: contract.addressFormat }, listed)).toBe(false);
      }
      const request = await buildTransfer(setup, unlisted, contract.addressFormat);

      const result = await TestHelpers.executeAndWaitForCompletion(client, () => client.tokens.transfer(request));

      expect(result.error).toBeDefined();
      expect(result.response).toBeUndefined();
      await client.expectBalance({ finId: seller.finId, asset }, scenario.ISSUED);
      await client.expectBalance({ finId: buyer.finId, asset }, 0);
    });

    test('a transfer with no contract is refused without moving funds when TRANSFER is not native', async () => {
      const setup = await setupTransfer();
      const { seller, buyer, asset, capabilities } = setup;
      const entry = capabilities.find(({ instructionType }) => instructionType === TRANSFER);
      if (entry?.native === true) {
        // the adapter runs TRANSFER natively; the next test covers that case
        return;
      }

      const result = await TestHelpers.executeAndWaitForCompletion(client, async () => client.tokens.transfer(await buildContractlessTransfer(setup)));

      expect(result.error).toBeDefined();
      expect(result.response).toBeUndefined();
      await client.expectBalance({ finId: seller.finId, asset }, scenario.ISSUED);
      await client.expectBalance({ finId: buyer.finId, asset }, 0);
    });

    test('a transfer with no contract executes and moves the funds when TRANSFER is native', async () => {
      const setup = await setupTransfer();
      const { seller, buyer, asset, capabilities } = setup;
      const entry = capabilities.find(({ instructionType }) => instructionType === TRANSFER);
      if (entry?.native !== true) {
        // the adapter does not mark TRANSFER native; the previous test covers that case
        return;
      }

      const receipt = await TestHelpers.transferAndGetReceipt(client, await buildContractlessTransfer(setup));

      expect(receipt.operationType).toBe('transfer');
      await client.expectBalance({ finId: seller.finId, asset }, scenario.ISSUED - scenario.AMOUNT);
      await client.expectBalance({ finId: buyer.finId, asset }, scenario.AMOUNT);
    });
  });
}
