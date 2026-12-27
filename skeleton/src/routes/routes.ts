import {
  CommonService,
  Destination,

  EscrowService,
  failedReceiptOperation,
  HealthService,
  AccountMappingService,
  NetworkAccountService,
  InvestorWhitelistService,
  NotSupportedError,
  PaymentService,
  PlanApprovalService,
  Source,
  TokenService,
  ValidationError,
  withMoveDestinationAsset,
} from '../models';
import { NotSupportedNetworkAccountService } from '../services/accounts';
import { Application } from 'express';
import { errorHandler } from './errors';
import {
  accountOperationToAPI,
  assetBindingFromAPI, assetDenominationOptFromAPI,
  assetFromAPI,
  balanceToAPI,
  bindInfoOptFromAPI,
  createAssetOperationToAPI,
  depositAssetFromAPI,
  depositOperationToAPI,
  destinationFromAPI,
  destinationOptFromAPI,
  executionContextOptFromAPI,
  operationStatusToAPI, planApprovalOperationToAPI, planProposalFromAPI,
  receiptOperationToAPI,
  relatedSwapFromAPI,
  signatureFromAPI,
  signatureOptFromAPI,
  sourceFromAPI,
  swapLegFromAPI,
  swapOperationToAPI,
} from './mapping';
import { components as LedgerAPI, operations as LedgerOperations } from './model-gen';
import {
  AccountMappingConfig, registerMappingRoutes,
  registerWhitelistRoutes,
} from './operational';

const basePath = 'api';

export interface RegisterOptions {
  mappingConfig?: AccountMappingConfig;
  mappingService?: AccountMappingService;
  /** Opt in to the investor-whitelist endpoints; the adapter supplies the
   *  implementation. Unauthenticated, like the mapping endpoints — guard them at
   *  the ingress. */
  whitelistService?: InvestorWhitelistService;
}

export const register = (app: Application,
  tokenService: TokenService,
  escrowService: EscrowService,
  commonService: CommonService,
  healthService: HealthService,
  paymentService: PaymentService,
  planService: PlanApprovalService,
  // Defaulted so the account surface is opt-in: an existing adapter that does
  // not pass one keeps compiling and its /accounts routes answer "not
  // supported", instead of this patch bump breaking every out-of-repo caller.
  networkAccountService: NetworkAccountService = new NotSupportedNetworkAccountService(),
  options?: RegisterOptions,
): void => {
  const { mappingConfig, mappingService, whitelistService } = options ?? {};
  if (mappingConfig && !mappingService) {
    throw new Error('mappingConfig requires a mappingService. Construct AccountMappingServiceImpl(store) and pass it in.');
  }

  app.get('/health/liveness', async (req, res) => {
    if (req.headers['skip-vendor'] !== 'true') {
      await healthService.liveness();
    }
    res.send('OK');
  },
  );

  app.get('/health/readiness', async (req, res) => {
    if (req.headers['skip-vendor'] !== 'true') {
      await healthService.readiness();
    }
    return res.send('OK');
  },
  );

  app.get('/health', async (req, res) => {
    res.send('OK');
  },
  );

  app.post<{},
  LedgerAPI['schemas']['ApproveExecutionPlanResponse'],
  LedgerAPI['schemas']['ApproveExecutionPlanRequest']>(
    `/${basePath}/plan/approve`,
    async (req, res) => {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined ?? '';
      const { executionPlan: { id } } = req.body;
      const approveOp = await planService.approvePlan(idempotencyKey, id);
      return res.send(planApprovalOperationToAPI(approveOp));
    },
  );

  app.post<{},
  LedgerAPI['schemas']['ApproveExecutionPlanResponse'],
  LedgerAPI['schemas']['executionPlanProposalRequest']>(
    `/${basePath}/plan/proposal`,
    async (req, res) => {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined ?? '';
      const { executionPlan: { id, proposal } } = req.body;
      let result;
      switch (proposal.proposalType) {
        case 'cancel':
          result = await planService.proposeCancelPlan(idempotencyKey, id);
          break;
        case 'reset':
          result = await planService.proposeResetPlan(idempotencyKey, id, proposal.proposedSequence);
          break;
        case 'instruction':
          result = await planService.proposeInstructionApproval(idempotencyKey, id, proposal.instructionSequence);
          break;
      }
      return res.send(planApprovalOperationToAPI(result));
    },
  );

  app.post<{},
  {},
  LedgerAPI['schemas']['executionPlanProposalStatusRequest']>(
    `/${basePath}/plan/proposal/status`,
    async (req, res) => {
      const { status, request: { executionPlan: { id, proposal } } } = req.body;
      await planService.proposalStatus(id, planProposalFromAPI(proposal), status);
      return res.status(204).send();
    },
  );

  app.post<{},
  LedgerAPI['schemas']['CreateAssetResponse'],
  LedgerAPI['schemas']['CreateAssetRequest']>(
    `/${basePath}/assets/create`,
    async (req, res, next) => {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined ?? '';
      const { asset, ledgerAssetBinding, metadata, name, issuerId, denomination } = req.body;

      const result = await tokenService.createAsset(
        idempotencyKey,
        asset.resourceId,
        assetBindingFromAPI(ledgerAssetBinding),
        metadata,
        name,
        issuerId,
        assetDenominationOptFromAPI(denomination),
      );
      return res.send(createAssetOperationToAPI(result));
    });

  app.post<{},
  LedgerAPI['schemas']['GetAssetBalanceResponse'],
  LedgerAPI['schemas']['GetAssetBalanceRequest']>(
    `/${basePath}/assets/getBalance`,
    async (req, res) => {
      const { owner: { finId, asset } } = req.body;
      const balance = await tokenService.getBalance(assetFromAPI(asset), finId);
      res.send({ asset, balance });
    });

  app.post<{}, LedgerAPI['schemas']['AssetBalanceInfoResponse'], LedgerAPI['schemas']['AssetBalanceInfoRequest']>(`/${basePath}/asset/balance`, async (req, res) => {
    const { asset, account } = req.body;
    const { finId } = account;
    const balance = await tokenService.balance(assetFromAPI(asset), finId);
    res.send(balanceToAPI(asset, account, balance));
  },
  );

  app.post<{},
  LedgerAPI['schemas']['IssueAssetsResponse'],
  LedgerAPI['schemas']['IssueAssetsRequest']>(
    `/${basePath}/assets/issue`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { quantity, destination, /*signature,*/ executionContext } = req.body;
      const asset = destination.asset;
      const ast = assetFromAPI(asset);
      const exCtx = executionContextOptFromAPI(executionContext);

      const rsp = await tokenService.issue(ik, ast, destinationFromAPI(destination), quantity, exCtx);

      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['TransferAssetResponse'],
  LedgerAPI['schemas']['TransferAssetRequest']>(
    `/${basePath}/assets/transfer`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, source, destination, quantity, signature, executionContext } = req.body;
      const src = sourceFromAPI(source);
      const dst = destinationFromAPI(destination);
      const ast = assetFromAPI(source.asset);
      const sgn = signatureFromAPI(signature);
      const exCtx = executionContextOptFromAPI(executionContext, destination.asset?.resourceId);

      const rsp = await tokenService.transfer(ik, nonce, src, dst, ast, quantity, sgn, exCtx);

      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['MoveAssetsResponse'],
  LedgerAPI['schemas']['MoveAssetsRequest']>(
    `/${basePath}/assets/move`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, operationId, source, destination, quantity, signature, executionContext } = req.body;

      // `move` is optional on TokenService so adapters without a conversion path keep
      // compiling. Answer the API's own failure envelope rather than letting Express
      // 404: the router reads a 404 as "no such adapter route" and retries the plan
      // elsewhere, where a failed receipt tells it this adapter cannot do the job.
      if (!tokenService.move) {
        res.json(receiptOperationToAPI(failedReceiptOperation(1, 'Move is not supported by this adapter')));
        return;
      }

      const src = sourceFromAPI(source);
      const dst = destinationFromAPI(destination);
      const ast = assetFromAPI(source.asset);
      // A move crosses asset bindings for one owner, so the destination binding is
      // its own argument rather than being reused from the source.
      const dstAst = assetFromAPI(destination.asset);
      const sgn = signatureFromAPI(signature);
      // Same slot `transfer` uses: it is what `receiptToAPI` reads to bind the
      // destination side of the receipt to the asset the holding moved into.
      const exCtx = executionContextOptFromAPI(executionContext, destination.asset?.resourceId);

      const rsp = await tokenService.move(ik, nonce, src, dst, ast, dstAst, quantity, sgn, operationId, exCtx);

      // An adapter that did not name the destination binding on its receipt gets the
      // request's, which is the one the router asked the holding to land in. Without
      // this the destination is inferred from the source and the router rejects the
      // receipt with 4001. The proxy does the same for a move that completes later.
      res.json(receiptOperationToAPI(withMoveDestinationAsset(rsp, dstAst)));
    });

  app.post<{},
  LedgerAPI['schemas']['SwapAssetsResponse'],
  LedgerAPI['schemas']['SwapAssetsRequest']>(
    `/${basePath}/assets/swap`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, operationId, asset, settlement, numberOfReceipts, deadline, executionContext, role } = req.body;
      // Legs mirror: we send `asset` (source is ours, destination the counterparty's)
      // and receive `settlement` (source is the counterparty's, destination ours).
      const exCtx = executionContextOptFromAPI(executionContext, asset.destination.asset?.resourceId, settlement.source.asset?.resourceId);

      const args = [ik, nonce, operationId,
        swapLegFromAPI(asset, 'source'), swapLegFromAPI(settlement, 'destination'),
        numberOfReceipts ?? 1, deadline, exCtx] as const;
      // `role` goes in only when the router sends it: the workflow proxy keys an operation on its
      // JSON arguments, and a trailing undefined would change the key of every plain swap.
      const rsp = role ? await tokenService.swap(...args, role) : await tokenService.swap(...args);

      res.json(swapOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['RedeemAssetsResponse'],
  LedgerAPI['schemas']['RedeemAssetsRequest']>(
    `/${basePath}/assets/redeem`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, source, quantity, operationId, signature, executionContext } = req.body;
      const ast = assetFromAPI(source.asset);
      const sgn = signatureFromAPI(signature);
      const exCtx = executionContextOptFromAPI(executionContext);

      const rsp = await tokenService.redeem(ik, nonce, sourceFromAPI(source), ast, quantity, operationId, sgn, exCtx);
      res.json(receiptOperationToAPI(rsp));
    });

  app.get<LedgerOperations['getReceipt']['parameters']['path'],
  LedgerAPI['schemas']['GetReceiptResponse'], {}>(
    `/${basePath}/assets/receipts/:transactionId`,
    async (req, res) => {
      const { transactionId } = req.params;
      const receiptResult = await commonService.getReceipt(transactionId);
      res.json(receiptOperationToAPI(receiptResult));
    });


  app.post<{},
  LedgerAPI['schemas']['HoldOperationResponse'],
  LedgerAPI['schemas']['HoldOperationRequest']>(
    `/${basePath}/assets/hold`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, source, destination, quantity, operationId, signature, executionContext } = req.body;
      const src = sourceFromAPI(source);
      const dst = destinationOptFromAPI(destination);
      const ast = assetFromAPI(source.asset);
      const sgn = signatureFromAPI(signature);
      const exCtx = executionContextOptFromAPI(executionContext, destination?.asset?.resourceId);

      const rsp = await escrowService.hold(ik, nonce, src, dst, ast, quantity, sgn, operationId, exCtx);
      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['AuthorizeOperationResponse'],
  LedgerAPI['schemas']['AuthorizeOperationRequest']>(
    `/${basePath}/assets/authorize`,
    async (req, res) => {
      if (!escrowService.authorize) {
        throw new NotSupportedError('Authorize is not supported by this adapter');
      }
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { nonce, operationId, source, destination, quantity, expiry, signature, executionContext, relatedInstruction } = req.body;
      if (relatedInstruction?.type !== 'swap') {
        throw new ValidationError(`Unsupported related instruction: ${(relatedInstruction as { type?: string } | undefined)?.type}`);
      }
      const src = sourceFromAPI(source);
      const dst = destinationOptFromAPI(destination);
      const ast = assetFromAPI(source.asset);
      const sgn = signatureFromAPI(signature);
      const exCtx = executionContextOptFromAPI(executionContext);

      const rsp = await escrowService.authorize(ik, nonce, src, dst, ast, quantity, sgn, operationId, expiry,
        relatedSwapFromAPI(relatedInstruction), exCtx);
      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['ReleaseOperationResponse'],
  LedgerAPI['schemas']['ReleaseOperationRequest']>(
    `/${basePath}/assets/release`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { source, destination, quantity, operationId, executionContext } = req.body;
      const src = sourceFromAPI(source);
      const dst = destinationFromAPI(destination);
      const ast = assetFromAPI(source.asset);
      const exCtx = executionContextOptFromAPI(executionContext, destination.asset?.resourceId);

      const rsp = await escrowService.release(ik, src, dst, ast, quantity, operationId, exCtx);

      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['RollbackOperationResponse'],
  LedgerAPI['schemas']['RollbackOperationRequest']>(
    `/${basePath}/assets/rollback`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { source, quantity, operationId, executionContext, rollbackType } = req.body;
      const src = sourceFromAPI(source);
      const ast = assetFromAPI(source.asset);
      const exCtx = executionContextOptFromAPI(executionContext);

      // An omitted rollbackType reverts a hold, as before. For 'authorize', operationId is the swapOperationId.
      if (rollbackType === 'authorize') {
        if (!escrowService.revertAuthorize) {
          throw new NotSupportedError('Revert of an authorization is not supported by this adapter');
        }
        res.json(receiptOperationToAPI(await escrowService.revertAuthorize(ik, src, ast, quantity, operationId, exCtx)));
        return;
      }

      const rsp = await escrowService.rollback(ik, src, ast, quantity, operationId, exCtx);

      res.json(receiptOperationToAPI(rsp));
    });

  app.post<{},
  LedgerAPI['schemas']['DepositInstructionResponse'],
  LedgerAPI['schemas']['DepositInstructionRequest']>(
    `/${basePath}/payments/depositInstruction/`,
    async (req, res) => {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined ?? '';
      const { owner, destination, asset, amount, details, nonce, signature } = req.body;
      const depositOp = await paymentService.getDepositInstruction(
        idempotencyKey,
        sourceFromAPI(owner),
        destinationFromAPI(destination),
        depositAssetFromAPI(asset),
        amount,
        details,
        nonce,
        signatureOptFromAPI(signature),
      );
      res.json(depositOperationToAPI(depositOp));
    });

  app.post<{},
  LedgerAPI['schemas']['PayoutResponse'],
  LedgerAPI['schemas']['PayoutRequest']>(
    `/${basePath}/payments/payout`,
    async (req, res) => {
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined ?? '';
      const { source, destination, quantity, asset, payoutInstruction, nonce, signature } = req.body;
      let description: string | undefined = undefined;
      if (payoutInstruction) {
        description = payoutInstruction.description;
      }
      const receiptOp = await paymentService.payout(
        idempotencyKey,
        sourceFromAPI(source),
        destinationOptFromAPI(destination),
        assetFromAPI(asset),
        quantity,
        description,
        nonce,
        signatureOptFromAPI(signature),
      );
      res.json(receiptOperationToAPI(receiptOp));
    });

  app.post<{},
  LedgerAPI['schemas']['AccountOperationAccepted'],
  LedgerAPI['schemas']['CreateAccountRequest']>(
    `/${basePath}/accounts/create`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { organizationId, assetId, finId, bindInfo } = req.body;

      const op = await networkAccountService.createAccount(ik, organizationId, assetId, finId, bindInfoOptFromAPI(bindInfo));

      res.status(202).json(accountOperationToAPI(op));
    });

  app.post(
    `/${basePath}/accounts/:cid/proof`,
    async () => {
      throw new NotSupportedError('ownership challenges are not supported by this adapter');
    });

  app.delete<LedgerOperations['removeAccount']['parameters']['path'],
  LedgerAPI['schemas']['AccountOperationAccepted'], {}>(
    `/${basePath}/accounts/:accountId`,
    async (req, res) => {
      const ik = req.headers['idempotency-key'] as string | undefined ?? '';
      const { accountId } = req.params;

      const op = await networkAccountService.removeAccount(ik, accountId);

      res.json(accountOperationToAPI(op));
    });

  app.get<LedgerOperations['getOperation']['parameters']['path'],
  LedgerAPI['schemas']['GetOperationStatusResponse'], {}>(
    `/${basePath}/operations/status/:cid`,
    async (req, res) => {
      const status = await commonService.operationStatus(req.params.cid);
      res.json(operationStatusToAPI(status));
    });

  if (mappingConfig) {
    registerMappingRoutes(app, mappingConfig, mappingService!);
  }

  if (whitelistService) {
    registerWhitelistRoutes(app, whitelistService);
  }

  app.use(errorHandler);
};
