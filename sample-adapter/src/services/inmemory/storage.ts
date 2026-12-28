import { Asset, BusinessError } from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { Authorization, HoldOperation, Transaction } from './model';
import { Account } from './accounts';

export class Storage {

  private transactions: Record<string, Transaction> = {};

  private assets: Record<string, Asset> = {};

  private accounts: Record<string, Account> = {};

  private holdOperations: Record<string, HoldOperation> = {};

  private authorizations: Record<string, Authorization> = {};

  registerTransaction(tx: Transaction) {
    this.transactions[tx.id] = tx;
  }

  getTransaction(id: string): Transaction | undefined {
    return this.transactions[id];
  }

  createAsset(assetId: string, asset: Asset) {
    this.assets[assetId] = asset;
  }

  checkAssetExists(assetId: string) {
    const asset = this.assets[assetId];
    if (asset === undefined) {
      throw new BusinessError(1, `Asset ${assetId} not found`);
    }
  }

  saveHoldOperation(operationId: string, finId: string, quantity: string) {
    this.holdOperations[operationId] = { finId, quantity };
  }

  getHoldOperation(operationId: string): HoldOperation | undefined {
    return this.holdOperations[operationId];
  }

  removeHoldOperation(operationId: string) {
    delete this.holdOperations[operationId];
  }

  saveAuthorization(relatedOperationId: string, authorization: Authorization) {
    this.authorizations[`${relatedOperationId}/${authorization.finId}/${authorization.assetId}`] = authorization;
  }

  getAuthorization(relatedOperationId: string, finId: string, assetId: string): Authorization | undefined {
    return this.authorizations[`${relatedOperationId}/${finId}/${assetId}`];
  }

  getBalance(finId: string, assetId: string): string {
    this.checkAssetExists(assetId);
    let account = this.accounts[finId];
    if (account === undefined) {
      return '0';
    }
    const balance = account.balance(assetId);
    return `${balance}`;
  }

  debit(from: string, quantity: string, assetId: string) {
    this.checkAssetExists(assetId);
    this.getAccount(from).debit(assetId, quantity);
  }

  credit(to: string, quantity: string, assetId: string) {
    this.checkAssetExists(assetId);
    this.getOrCreateAccount(to).credit(assetId, quantity);
  }

  move(from: string, to: string, quantity: string, assetId: string) {
    this.checkAssetExists(assetId);
    this.getAccount(from).debit(assetId, quantity);
    this.getOrCreateAccount(to).credit(assetId, quantity);
  }

  getAccount(finId: string): Account {
    let account = this.accounts[finId];
    if (account === undefined) {
      throw new BusinessError(1, `Account ${finId} not found`);
    }
    return account;
  }

  getOrCreateAccount(finId: string): Account {
    let account = this.accounts[finId];
    if (account !== undefined) {
      return account;
    }
    const newAccount = new Account();
    this.accounts[finId] = newAccount;
    return newAccount;
  }

}
