import express from 'express';
import { Wallet } from 'ethers';
import { logger as expressLogger } from 'express-winston';
import { format, transports } from 'winston';
import process from 'process';
import * as routes from '@owneraio/finp2p-nodejs-skeleton-adapter';
import {
  logger,
  PluginManager,
  PlanApprovalServiceImpl,
  PaymentsServiceImpl,
  ProofProvider,
  AccountMappingServiceImpl,
  NetworkAccountServiceImpl,
  NotSupportedNetworkAccountService,
  workflows,
  storage as skeletonStorage,
} from '@owneraio/finp2p-nodejs-skeleton-adapter';
import {
  CONTRACTS, TokenServiceImpl, EscrowServiceImpl, Storage,
} from './services/inmemory';
import { FinP2PClient } from '@owneraio/finp2p-client';
import { DelayedApprovals } from './plugins/delayed-approvals';
import { Pool } from 'pg';

function configureLogging(app: ReturnType<typeof express>) {
  app.use(expressLogger({
    transports: [new transports.Console()],
    format: format.combine(format.json()),
    meta: true,
    expressFormat: true,
    colorize: false,
  }));
}

export interface AppConfig {
  connectionString?: string;
  /**
   * PostgreSQL schema name for skeleton tables. Defaults to `'sample_adapter'`
   * for the reference adapter; operators can override at deploy time via
   * `LEDGER_SCHEMA` (handled by the entry point in `src/index.ts`).
   */
  schemaName?: string;
}

/** Default schema name baked into the sample adapter. Real adapters should
 *  pick their own (e.g. 'sepolia', 'heder'). */
export const SAMPLE_ADAPTER_SCHEMA = 'sample_adapter';

function createApp(orgId: string, finP2PClient: FinP2PClient | undefined, config?: AppConfig) {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  configureLogging(app);

  const { privateKey } = Wallet.createRandom();
  const signerPrivateKey = process.env.SIGNER_PRIVATE_KEY || privateKey;
  const proofProvider = new ProofProvider(orgId, finP2PClient, signerPrivateKey);

  const pluginManager = new PluginManager();
  if (finP2PClient) {
    pluginManager.registerPlanApprovalPlugin(new DelayedApprovals(logger));
  }

  const inmemory = new Storage();
  // serve checks the contract of each instruction and hands the method its handle. It sits under the
  // workflow proxies below, which store the plain context, so each run and each replay resolves it again.
  let tokenService: routes.TokenService & routes.CommonService & routes.HealthService =
    CONTRACTS.serve(new TokenServiceImpl(inmemory, proofProvider));
  let escrowService: routes.EscrowService = CONTRACTS.serve(new EscrowServiceImpl(inmemory, proofProvider));
  let paymentsService: routes.PaymentService = new PaymentsServiceImpl(pluginManager);
  let planApprovalService: routes.PlanApprovalService =
    new PlanApprovalServiceImpl(orgId, pluginManager, finP2PClient);

  let pool: Pool | undefined;
  let mappingService: routes.AccountMappingService | undefined;
  let mappingConfig: routes.AccountMappingConfig | undefined;
  let networkAccountService: routes.NetworkAccountService = new NotSupportedNetworkAccountService();

  if (config?.connectionString) {
    pool = new Pool({ connectionString: config.connectionString });

    const schemaName = config?.schemaName ?? SAMPLE_ADAPTER_SCHEMA;
    const workflowStorage = new workflows.WorkflowStorage(pool, schemaName);
    if (!finP2PClient) {
      logger.warning('Workflows enabled without FinP2PClient — callbacks will not be sent, router must poll for results');
    }
    const ready = () => Promise.resolve();
    planApprovalService = workflows.createServiceProxy(ready, workflowStorage, finP2PClient, planApprovalService,
      'approvePlan',
      'proposeCancelPlan',
      'proposeResetPlan',
      'proposeInstructionApproval',
    );
    tokenService = workflows.createServiceProxy(ready, workflowStorage, finP2PClient, tokenService,
      'createAsset',
      'issue',
      'transfer',
      'swap',
      'redeem',
    );
    escrowService = workflows.createServiceProxy(ready, workflowStorage, finP2PClient, escrowService,
      'hold',
      'release',
      'rollback',
    );
    paymentsService = workflows.createServiceProxy(ready, workflowStorage, finP2PClient, paymentsService,
      'getDepositInstruction',
      'payout',
    );
    // tokenService also implements CommonService (operationStatus / getReceipt) — wrap with no
    // method names so the proxy intercepts only operationStatus to read from the workflow store.
    tokenService = workflows.createServiceProxy(ready, workflowStorage, finP2PClient, tokenService);

    const accountStore = new skeletonStorage.PgAccountStore(pool, schemaName);
    mappingService = new AccountMappingServiceImpl(accountStore);
    const networkAccountStore = new skeletonStorage.PgNetworkAccountStore(pool, schemaName);
    networkAccountService = new NetworkAccountServiceImpl(networkAccountStore);
    mappingConfig = {
      fields: [
        {
          field: 'ledgerAccountId',
          description: 'In-memory account identifier (derived from finId)',
          exampleValue: '0x1a2b3c4d5e6f...',
        },
      ],
    };
  }

  routes.register(
    app as any,
    tokenService,
    escrowService,
    tokenService,
    tokenService,
    paymentsService,
    planApprovalService,
    networkAccountService,
    { mappingConfig, mappingService },
  );

  return { app, pool };
}

export default createApp;
