import { CommonServiceImpl } from './common';
import {
  Asset, BusinessError,
  Destination, EscrowService,
  ExecutionContext,
  ReceiptOperation,
  RelatedInstruction,
  RelatedSwapInstruction,
  Signature,
  Source,
  successfulReceiptOperation,
} from '@owneraio/finp2p-nodejs-skeleton-adapter';

import { HoldOperation, Transaction } from './model';
import { Storage } from './storage';
import { sameQuantity } from './utils';
import { logger, ProofProvider } from '@owneraio/finp2p-nodejs-skeleton-adapter';


export class EscrowServiceImpl extends CommonServiceImpl implements EscrowService {

  proofProvider: ProofProvider | undefined;

  constructor(accountService: Storage, proofProvider: ProofProvider | undefined) {
    super(accountService);
    this.proofProvider = proofProvider;
  }

  public async hold(idempotencyKey: string, nonce: string, source: Source, destination: Destination | undefined, asset: Asset,
    quantity: string, signature: Signature, operationId: string, exCtx: ExecutionContext | undefined,
  ): Promise<ReceiptOperation> {
    logger.info('Hold operation', { nonce, source, destination, asset, quantity, operationId, executionContext: exCtx });
    // const signer = source.finId;
    // if (!await verifySignature(signature, signer)) {
    //   return failedReceiptOperation(1, 'Signature verification failed');
    // }
    this.storage.saveHoldOperation(operationId, source.finId, quantity);

    this.storage.debit(source.finId, quantity, asset.assetId);

    const tx = new Transaction(quantity, asset, source, undefined, exCtx, 'hold', operationId);
    this.storage.registerTransaction(tx);

    let receipt = tx.toReceipt();
    if (this.proofProvider) {
      receipt = await this.proofProvider.ledgerProof(receipt);
    }
    return successfulReceiptOperation(receipt);
  }

  public async release(idempotencyKey: string, source: Source, destination: Destination, asset: Asset, quantity: string, operationId: string, exCtx: ExecutionContext | undefined,
  ): Promise<ReceiptOperation> {

    logger.info('Release hold operation', { destination, asset, quantity, operationId, executionContext: exCtx });

    const hold = this.storage.getHoldOperation(operationId);
    if (hold === undefined) {
      throw new BusinessError(1, `unknown operation: ${operationId}`);
    }
    if (source.finId !== hold.finId) {
      throw new BusinessError(1, `operation ${operationId} does not belong to source ${source.finId}`);
    }
    this.storage.credit(destination.finId, quantity, asset.assetId);

    this.storage.removeHoldOperation(operationId);

    const holdSource: Source = { finId: hold.finId };
    const tx = new Transaction(quantity, asset, holdSource, destination, exCtx, 'release', operationId);
    this.storage.registerTransaction(tx);

    let receipt = tx.toReceipt();
    if (this.proofProvider) {
      receipt = await this.proofProvider.ledgerProof(receipt);
    }
    return successfulReceiptOperation(receipt);
  }

  public async rollback(idempotencyKey: string, source: Source, asset: Asset, quantity: string, operationId: string, exCtx: ExecutionContext | undefined,
  ): Promise<ReceiptOperation> {
    logger.info('Rollback hold operation', { asset, quantity, operationId, exCtx });

    const hold = this.storage.getHoldOperation(operationId);
    if (hold === undefined) {
      throw new BusinessError(1, `unknown operation: ${operationId}`);
    }
    const holdSource: Source = { finId: hold.finId };
    this.storage.credit(hold.finId, quantity, asset.assetId);

    this.storage.removeHoldOperation(operationId);

    const tx = new Transaction(quantity, asset, holdSource, undefined, exCtx, 'release', operationId);
    this.storage.registerTransaction(tx);

    let receipt = tx.toReceipt();
    if (this.proofProvider) {
      receipt = await this.proofProvider.ledgerProof(receipt);
    }
    return successfulReceiptOperation(receipt);
  }

  /**
   * AUTHORIZE: reserve what `relatedInstruction` takes from `source`. Swap is the only variant today.
   * The receipt has no destination and no proof. A replay answers the same receipt.
   */
  public async authorize(idempotencyKey: string, nonce: string, source: Source, destination: Destination | undefined, asset: Asset,
    quantity: string, signature: Signature, operationId: string, expiry: number | undefined,
    relatedInstruction: RelatedInstruction, exCtx: ExecutionContext | undefined,
  ): Promise<ReceiptOperation> {
    // No default: the skeleton answers 400 for a type it does not know, and a new variant in the
    // union fails this build until it gets its own case.
    switch (relatedInstruction.type) {
      case 'swap':
        return this.authorizeSwap(source, asset, quantity, operationId, relatedInstruction, exCtx);
    }
  }

  /** The own leg of the swap, a hold that a role swap spends later. */
  private authorizeSwap(source: Source, asset: Asset, quantity: string, operationId: string,
    relatedSwap: RelatedSwapInstruction, exCtx: ExecutionContext | undefined,
  ): ReceiptOperation {
    const { swapOperationId } = relatedSwap;
    logger.info('Authorize operation', { source, asset, quantity, operationId, swapOperationId, executionContext: exCtx });

    const leg = [relatedSwap.asset, relatedSwap.settlement].find((l) =>
      l.source.finId === source.finId && l.asset.assetId === asset.assetId && sameQuantity(l.amount, quantity));
    if (leg === undefined) {
      throw new BusinessError(1, `no leg of swap ${swapOperationId} takes ${quantity} of ${asset.assetId} from ${source.finId}`);
    }

    const authorization = this.storage.getAuthorization(swapOperationId, source.finId, asset.assetId);
    if (authorization !== undefined) {
      // A replay answers the lock receipt again, also after the swap spent the reserve.
      if (authorization.state !== 'reverted' && sameQuantity(authorization.quantity, quantity)) {
        return successfulReceiptOperation(this.storage.getTransaction(authorization.lockTx)!.toReceipt());
      }
      throw new BusinessError(1, `swap ${swapOperationId}: the leg of ${source.finId} is already ${authorization.state}`);
    }

    this.storage.debit(source.finId, quantity, asset.assetId);
    const tx = new Transaction(quantity, asset, source, undefined, exCtx, 'authorize', operationId);
    this.storage.registerTransaction(tx);
    this.storage.saveAuthorization(swapOperationId, {
      finId: source.finId, assetId: asset.assetId, quantity, state: 'authorized', lockTx: tx.id,
    });
    return successfulReceiptOperation(tx.toReceipt());
  }

  /**
   * REVERT_AUTHORIZE: give the reserve for `operationId`, the operation id of the related instruction (for a
   * swap, its `swapOperationId`), back to `source`. Quantity '0' means the whole reserve.
   * A second revert answers the same receipt. After the related instruction spent the reserve the revert is refused.
   */
  public async revertAuthorize(idempotencyKey: string, source: Source, asset: Asset, quantity: string, operationId: string,
    exCtx: ExecutionContext | undefined,
  ): Promise<ReceiptOperation> {
    logger.info('Revert authorize operation', { source, asset, quantity, operationId, executionContext: exCtx });

    const authorization = this.storage.getAuthorization(operationId, source.finId, asset.assetId);
    if (authorization === undefined) {
      throw new BusinessError(1, `operation ${operationId} has no Authorize from ${source.finId}`);
    }
    if (!sameQuantity(quantity, '0') && !sameQuantity(quantity, authorization.quantity)) {
      throw new BusinessError(1, `operation ${operationId}: revert quantity ${quantity} is not the authorized ${authorization.quantity}`);
    }
    if (authorization.state === 'executed') {
      throw new BusinessError(1, `operation ${operationId} is already executed`);
    }
    if (authorization.state === 'reverted') {
      return successfulReceiptOperation(this.storage.getTransaction(authorization.unlockTx!)!.toReceipt());
    }

    this.storage.credit(authorization.finId, authorization.quantity, authorization.assetId);
    const tx = new Transaction(authorization.quantity, asset, source, undefined, exCtx, 'revertAuthorize', operationId);
    this.storage.registerTransaction(tx);
    authorization.state = 'reverted';
    authorization.unlockTx = tx.id;
    return successfulReceiptOperation(tx.toReceipt());
  }

}

