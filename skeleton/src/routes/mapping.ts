import {
  Asset,
  Source,
  Destination,
  Signature,
  ExecutionContext,
  AssetCreationStatus,
  ReceiptOperation,
  Balance, Receipt, OperationStatus, EIP712Template, EIP712Domain, EIP712Message, EIP712Types, TradeDetails,
  attachEip712Definitions, eip712Definitions,
  TransactionDetails, ProofPolicy, PlanApprovalStatus, DepositOperation, DepositInstruction, DepositAsset,
  HashListTemplate, SignatureTemplate, PaymentMethod, PaymentMethodInstruction, WireDetails,
  AssetBind, AssetDenomination, LedgerReference, AdditionalContractDetails, LedgerAccount,
  AssetCreationResult, OperationMetadata, ValidationError, PlanProposal,
  NetworkAccount, NetworkAccountRecord, BindInfo, AccountOperation,
  AccountInvalidShapeError,
  SwapLeg, SwapOperation, InstructionCapability,
} from '../models';
import { components } from './model-gen';
import { LedgerAPI } from './index';

export const assetFromAPI = (asset: components['schemas']['asset'] | components['schemas']['finp2pAsset']): Asset => {
  const assetId = 'resourceId' in asset ? asset.resourceId : asset.id;
  return { assetId, assetType: 'finp2p', ledgerIdentifier: asset.ledgerIdentifier };
};

/** The asset of a request body; a missing or malformed asset is a validation error, not a fault. */
export const requiredAssetFromAPI = (asset: unknown): Asset => {
  const fields = (typeof asset === 'object' && asset !== null ? asset : {}) as Record<string, unknown>;
  const assetId = fields.resourceId ?? fields.id;
  if (typeof assetId !== 'string' || assetId === '') {
    throw new ValidationError('asset is required and must carry a resourceId');
  }
  const { ledgerIdentifier } = fields;
  if (ledgerIdentifier !== undefined && (typeof ledgerIdentifier !== 'object' || ledgerIdentifier === null)) {
    throw new ValidationError('asset.ledgerIdentifier must be an object');
  }
  return assetFromAPI(asset as components['schemas']['asset']);
};

export const depositAssetFromAPI = (asset: components['schemas']['depositAsset']): DepositAsset => {
  if (asset.type === 'custom') {
    return { assetType: 'custom' };
  }
  return { assetId: asset.resourceId, assetType: 'finp2p' };
};

export const assetToAPI = (asset: Asset): components['schemas']['asset'] => {
  return { resourceId: asset.assetId, ledgerIdentifier: asset.ledgerIdentifier };
};

export const depositAssetToAPI = (asset: DepositAsset): components['schemas']['depositAsset'] => {
  if (asset.assetType === 'custom') {
    return { type: 'custom' };
  }
  return { type: 'finp2p', resourceId: asset.assetId };
};

type AccountLike = components['schemas']['account'] | components['schemas']['depositPayoutAccount'];

type LedgerAccountAPI =
  components['schemas']['walletLedgerAccount']
  | components['schemas']['caip10LedgerAccount']
  | components['schemas']['custodialLedgerAccount'];

const ledgerAccountFromAPI = (ledgerAccount: LedgerAccountAPI): LedgerAccount => {
  switch (ledgerAccount.type) {
    case 'walletAccount':
      return { type: ledgerAccount.type, address: ledgerAccount.address };
    case 'caip10Account':
      return { type: ledgerAccount.type, network: ledgerAccount.network, address: ledgerAccount.address };
    case 'custodialAccount':
      return {
        type: ledgerAccount.type,
        provider: ledgerAccount.provider,
        vaultAccountId: ledgerAccount.vaultAccountId,
        ...(ledgerAccount.assetId !== undefined ? { assetId: ledgerAccount.assetId } : {}),
      };
    default:
      throw new Error(`unsupported ledger account type: ${(ledgerAccount as { type: string }).type}`);
  }
};

const ledgerAccountToAPI = (ledgerAccount: LedgerAccount | undefined): LedgerAccountAPI | undefined => {
  if (!ledgerAccount) {
    return undefined;
  }
  switch (ledgerAccount.type) {
    case 'walletAccount':
      return { type: ledgerAccount.type, address: ledgerAccount.address };
    case 'caip10Account':
      return { type: ledgerAccount.type, network: ledgerAccount.network, address: ledgerAccount.address };
    case 'custodialAccount':
      return {
        type: ledgerAccount.type,
        provider: ledgerAccount.provider,
        vaultAccountId: ledgerAccount.vaultAccountId,
        ...(ledgerAccount.assetId !== undefined ? { assetId: ledgerAccount.assetId } : {}),
      };
    default:
      // Without this, an unknown type returns undefined — which means "no
      // account" here, so the receipt leg would silently lose it.
      throw new Error(`unsupported ledger account type: ${(ledgerAccount as { type: string }).type}`);
  }
};

export const sourceFromAPI = (source: AccountLike): Source => {
  const { finId } = source;
  const result: Source = { finId };
  if ('ledgerAccount' in source && source.ledgerAccount) {
    result.account = ledgerAccountFromAPI(source.ledgerAccount);
  }
  return result;
};

export const destinationFromAPI = (destination: AccountLike): Destination => {
  const { finId } = destination;
  const result: Destination = { finId };
  if ('ledgerAccount' in destination && destination.ledgerAccount) {
    result.account = ledgerAccountFromAPI(destination.ledgerAccount);
  }
  return result;
};

export const destinationOptFromAPI = (destination: AccountLike | undefined): Destination | undefined => {
  if (!destination) {
    return undefined;
  }
  return destinationFromAPI(destination);
};

export const depositPayoutAccountToAPI = (dest: Destination): components['schemas']['depositPayoutAccount'] => {
  const { finId } = dest;
  return { finId, account: { type: 'finId', finId } };
};

const CONTRACT_ADDRESS_FORMATS: readonly string[] = ['caip10', 'url', 'opaque'];

export const executionContextFromAPI = (
  ep: components['schemas']['executionContext'],
  counterpartyAssetId?: string,
  counterpartySettlementId?: string,
): ExecutionContext => {
  const { executionPlanId, instructionSequenceNumber, contract, contractFormat } = ep;
  if (contract !== undefined && typeof contract !== 'string') {
    throw new ValidationError('executionContext.contract must be a string');
  }
  if (contractFormat !== undefined && !CONTRACT_ADDRESS_FORMATS.includes(contractFormat)) {
    throw new ValidationError(`executionContext.contractFormat must be one of ${CONTRACT_ADDRESS_FORMATS.join(', ')}`);
  }
  if (contract !== undefined && contract.trim() === '') {
    throw new ValidationError('executionContext.contract must not be blank');
  }
  return {
    planId: executionPlanId,
    sequence: instructionSequenceNumber,
    counterpartyAssetId,
    counterpartySettlementId,
    ...(contract !== undefined ? { contract } : {}),
    ...(contract !== undefined && contractFormat !== undefined ? { contractFormat } : {}),
  };
};

export const executionContextOptFromAPI = (
  ep: components['schemas']['executionContext'] | undefined,
  counterpartyAssetId?: string,
  counterpartySettlementId?: string,
): ExecutionContext | undefined => {
  if (!ep) {
    return undefined;
  }
  return executionContextFromAPI(ep, counterpartyAssetId, counterpartySettlementId);
};

export const assetBindingFromAPI = (assetBind: components['schemas']['ledgerAssetBinding'] | undefined): AssetBind => {
  const { tokenId, network, standard } = assetBind ?? {};
  return { tokenId, network, standard };
};

export const assetDenominationFromAPI = (denom: components['schemas']['assetDenomination']): AssetDenomination => {
  const { type, code } = denom;
  return { type: type as AssetDenomination['type'], code };
};

export const assetDenominationOptFromAPI = (denom: components['schemas']['assetDenomination'] | undefined): AssetDenomination | undefined => {
  if (!denom) {
    return undefined;
  }
  return assetDenominationFromAPI(denom);
};


export const hashListTemplateFromAPI = (template: components['schemas']['hashListTemplate']): HashListTemplate => {
  const { hash, hashGroups } = template;
  return {
    type: 'hashList',
    hash, hashGroups,
  } as HashListTemplate;
};

const eip712TypesFromAPI = (types: components['schemas']['EIP712Types']): EIP712Types => {
  if (!types.definitions) {
    throw new ValidationError('EIP712 types definitions are missing');
  }
  const map = types.definitions
    .filter(d => d.name && d.name !== 'EIP712Domain')
    .reduce((d, { name, fields }) => {
      d[name!] = fields as EIP712Types[string];
      return d;
    }, {} as EIP712Types);

  // Adapters read the declaration, not the map.
  return attachEip712Definitions(map, types.definitions);
};

export const eip712TemplateFromAPI = (template: components['schemas']['EIP712Template']): EIP712Template => {
  const { domain, primaryType, message, types, hash } = template;
  return {
    type: 'EIP712',
    primaryType,
    domain: domain as EIP712Domain,
    message: message as EIP712Message,
    types: eip712TypesFromAPI(types),
    hash,
  } as EIP712Template;
};

export const signatureFromAPI = (sg: components['schemas']['signature']): Signature => {
  const { template, signature, hashFunc } = sg;
  switch (template.type) {
    case 'hashList':
      return {
        signature,
        hashFunc,
        template: hashListTemplateFromAPI(template),
      };

    case 'EIP712':
      return {
        signature,
        hashFunc,
        template: eip712TemplateFromAPI(template),
      };
  }
};

export const signatureOptFromAPI = (sg: components['schemas']['signature'] | undefined): Signature | undefined => {
  if (!sg) {
    return undefined;
  }
  return signatureFromAPI(sg);
};


export const metadataToAPI = (metadata: OperationMetadata): components['schemas']['OperationMetadata'] => {
  const { responseStrategy } = metadata;
  switch (responseStrategy) {
    case 'polling':
      return {
        operationResponseStrategy: {
          type: 'poll',
          polling: {
            type: 'random',
          },
        },
      };
    case 'callback':
      return {
        operationResponseStrategy: {
          type: 'callback',
          callback: {
            type: 'endpoint',
          },
        },
      };
  }

};

export const metadataOptToAPI = (metadata: OperationMetadata | undefined): components['schemas']['OperationMetadata'] | undefined => {
  if (!metadata) {
    return undefined;
  }
  return metadataToAPI(metadata);
};

export const planApprovalOperationToAPI = (status: PlanApprovalStatus): components['schemas']['ExecutionPlanApprovalOperation'] => {
  switch (status.type) {
    case 'approved':
      return {
        isCompleted: true,
        cid: '',
        approval: {
          status: 'approved',
        },
      };

    case 'rejected':
      const { code, message } = status.error;
      return {
        isCompleted: true,
        cid: '',
        approval: {
          status: 'rejected',
          failure: {
            failureType: 'validationFailure',
            code, message,
          },
        },
      };

    case 'pending':
      const { correlationId, metadata } = status;
      return {
        isCompleted: false,
        cid: correlationId,
        operationMetadata: metadataOptToAPI(metadata),
      };
  }

};

export const contractDetailsToAPI = (details: AdditionalContractDetails): components['schemas']['finP2PEVMOperatorDetails'] => {
  const { finP2POperatorContractAddress, allowanceRequired } = details;
  return {
    FinP2POperatorContractAddress: finP2POperatorContractAddress,
    allowanceRequired,
  };
};

export const contractDetailsOptToAPI = (details: AdditionalContractDetails | undefined): components['schemas']['finP2PEVMOperatorDetails'] | undefined => {
  if (!details) {
    return undefined;
  }
  return contractDetailsToAPI(details);
};

export const ledgerReferenceToAPI = (reference: LedgerReference): components['schemas']['contractDetails'] => {
  const { address, tokenStandard, additionalContractDetails: details } = reference;
  return {
    type: 'contractDetails',
    address,
    TokenStandard: tokenStandard,
    additionalContractDetails: contractDetailsOptToAPI(details),
  };
};

export const ledgerReferenceOptToAPI = (reference: LedgerReference | undefined): components['schemas']['contractDetails'] | undefined => {
  if (!reference) {
    return undefined;
  }
  return ledgerReferenceToAPI(reference);
};

export const capabilitiesToAPI = (
  list: InstructionCapability[],
): components['schemas']['instructionCapabilities'][] => list.map(({ instructionType, contracts, native }) => ({
  instructionType,
  native: native === true,
  ...(contracts !== undefined ? {
    contracts: contracts.map(({ address, addressFormat, restrictions }) => ({
      address,
      addressFormat,
      ...(restrictions !== undefined ? {
        restrictions: {
          ...(restrictions.minAmount !== undefined ? { minAmount: restrictions.minAmount } : {}),
          ...(restrictions.maxAmount !== undefined ? { maxAmount: restrictions.maxAmount } : {}),
        },
      } : {}),
    })),
  } : {}),
}));

export const assetCreateResultToAPI = (result: AssetCreationResult): components['schemas']['assetCreateResponse'] => {
  const { ledgerIdentifier, reference, capabilities } = result;
  return {
    ledgerAssetInfo: {
      ledgerIdentifier: {
        assetIdentifierType: 'CAIP-19',
        network: ledgerIdentifier.network,
        tokenId: ledgerIdentifier.tokenId,
        standard: ledgerIdentifier.standard,
      },
      ledgerReference: ledgerReferenceOptToAPI(reference),
    },
    ...(capabilities !== undefined ? { capabilities: capabilitiesToAPI(capabilities) } : {}),
  };
};

export const createAssetOperationToAPI = (status: AssetCreationStatus): components['schemas']['CreateAssetResponse'] => {
  switch (status.type) {
    case 'success':
      const { result } = status;
      return {
        isCompleted: true,
        cid: '',
        response: assetCreateResultToAPI(result),
      };
    case 'failure':
      const { code, message } = status.error;
      return {
        isCompleted: true,
        cid: '',
        error: { code, message },
      };
    case 'pending':
      const { correlationId: cid, metadata } = status;
      return {
        isCompleted: false, cid,
        operationMetadata: metadataOptToAPI(metadata),
      };
  }
};


export const executionContextOptToAPI = (ep: ExecutionContext | undefined): components['schemas']['executionContext'] | undefined => {
  if (!ep) {
    return undefined;
  }
  const { planId, sequence } = ep;
  return { executionPlanId: planId, instructionSequenceNumber: sequence };
};

export const tradeDetailsToAPI = (tradeDetails: TradeDetails): components['schemas']['receiptTradeDetails'] => {
  const { executionContext } = tradeDetails;
  return {
    executionContext: executionContextOptToAPI(executionContext),
  };
};

export const transactionDetailsToAPI = (details: TransactionDetails): components['schemas']['transactionDetails'] => {
  const { transactionId, operationId } = details;
  return {
    transactionId,
    operationId,
  };
};

export const hashListTemplateToAPI = (template: HashListTemplate): components['schemas']['hashListTemplate'] => {
  const { hash, hashGroups } = template;
  return {
    type: 'hashList',
    hash, hashGroups,
  };
};


const isPrimitive = (value: any): boolean => {
  return value !== Object(value);
};

export const eip712MessageToAPI = (message: EIP712Message): {
  [name: string]: LedgerAPI['schemas']['EIP712TypedValue'];
} => {
  const result: Record<string, LedgerAPI['schemas']['EIP712TypedValue']> = {};
  Object.entries(message).forEach(([name, value]) => {
    if (isPrimitive(value)) {
      result[name] = value;
    } else if (typeof value === 'object' && value !== null) {
      result[name] = { ...value } as LedgerAPI['schemas']['EIP712TypeObject'];
    }
  });
  return result;
};

export const eip712TypesToAPI = (types: EIP712Types): LedgerAPI['schemas']['EIP712Types'] => {
  // Echo the router's declaration; rebuilding from the map drops EIP712Domain.
  const definitions = eip712Definitions(types);
  if (definitions) {
    return { definitions: definitions.map(d => ({ ...d })) };
  }
  return {
    definitions: Object.entries(types)
      .map(([name, fields]) => {
        return { name, fields: fields as EIP712Types[string] };
      }),
  };
};

export const eip712TemplateToAPI = (template: EIP712Template): components['schemas']['EIP712Template'] => {
  const { domain, primaryType, message, types, hash } = template;
  return {
    type: 'EIP712',
    domain: domain,
    primaryType,
    message: eip712MessageToAPI(message),
    hash,
    types: eip712TypesToAPI(types),
  };
};

export const signatureTemplateToAPI = (template: SignatureTemplate): components['schemas']['signatureTemplate'] => {
  switch (template.type) {
    case 'hashList':
      return hashListTemplateToAPI(template);
    case 'EIP712':
      return eip712TemplateToAPI(template);
  }
};

export const proofPolicyToAPI = (proof: ProofPolicy): components['schemas']['proofPolicy'] => {
  switch (proof.type) {
    case 'no-proof':
      return {
        type: 'noProofPolicy',
      };
    case 'signature-proof':
      const { signature, hashFunc, template } = proof;
      return {
        type: 'signatureProofPolicy',
        signature: {
          template: signatureTemplateToAPI(template),
          hashFunc, signature,
        },
      };
  }
};

export const proofPolicyOptToAPI = (proof: ProofPolicy | undefined): components['schemas']['proofPolicy'] | undefined => {
  if (!proof) {
    return undefined;
  }
  return proofPolicyToAPI(proof);
};

export const receiptToAPI = (receipt: Receipt): components['schemas']['receipt'] => {
  const {
    id,
    asset,
    destinationAsset: explicitDestinationAsset,
    source,
    destination,
    quantity,
    operationType,
    tradeDetails,
    transactionDetails,
    proof,
    timestamp,
  } = receipt;
  const ownAsset = assetToAPI(asset);
  // Cross-org DvP: each side binds the same on-chain token as its own FinP2P
  // resource. The service receives the counterparty's binding via
  // `exCtx.counterpartyAssetId` / `counterpartySettlementId` and lets it ride
  // through on the in-memory receipt's tradeDetails.executionContext. Here we
  // use it to populate the counterparty's side of the wire account schema; the
  // wire executionContext gets stripped to {planId, sequence} by
  // `executionContextOptToAPI`. Which side is the counterparty's follows
  // `direction`: outbound (transfer, swap asset leg) is sent from here, so the
  // counterparty is the destination; inbound (swap settlement leg) arrives here,
  // so the counterparty is the source.
  const { counterpartyAssetId, counterpartySettlementId, direction } = tradeDetails.executionContext ?? {};
  // `bound` reuses our own ledgerIdentifier under the counterparty's resource id, which
  // holds only because both sides bind the SAME on-chain token. A move does not: the two
  // ends are different tokens with different ledgerIdentifiers, so a receipt that knows
  // its destination binding states it outright and skips the inference. It also works
  // without an executionContext, which a direct move has none of.
  const bound = (resourceId: string | undefined) => (resourceId ? { ...ownAsset, resourceId } : ownAsset);
  const [sourceAsset, destinationAsset] = explicitDestinationAsset
    ? [ownAsset, assetToAPI(explicitDestinationAsset)]
    : direction === 'inbound'
      ? [bound(counterpartySettlementId), ownAsset]
      : [ownAsset, bound(counterpartyAssetId)];
  return {
    id,
    quantity,
    timestamp,
    source: source ? { finId: source.finId, asset: sourceAsset, ledgerAccount: ledgerAccountToAPI(source.account) } : undefined,
    destination: destination ? { finId: destination.finId, asset: destinationAsset, ledgerAccount: ledgerAccountToAPI(destination.account) } : undefined,
    operationType: operationType as components['schemas']['operationType'],
    tradeDetails: tradeDetailsToAPI(tradeDetails),
    transactionDetails: transactionDetailsToAPI(transactionDetails),
    proof: proofPolicyOptToAPI(proof),
  };
};

export const receiptOperationToAPI = (op: ReceiptOperation): components['schemas']['receiptOperation'] => {
  switch (op.type) {
    case 'pending':
      const { correlationId: cid, metadata } = op;
      return {
        isCompleted: false, cid,
        operationMetadata: metadataOptToAPI(metadata),
      };
    case 'failure':
      const { code, message } = op.error;
      return {
        isCompleted: true,
        cid: '',
        error: { code, message },
      };
    case 'success':
      const { receipt } = op;
      return {
        isCompleted: true,
        cid: '',
        response: receiptToAPI(receipt),
      };
  }
};

/**
 * `own` is the side bound under THIS adapter's resource id; the other side carries the
 * counterparty's binding. Legs mirror: the asset leg is sent from here (`source` is ours),
 * the settlement leg arrives here (`destination` is ours).
 */
export const swapLegFromAPI = (
  leg: components['schemas']['swapAssetLeg'] | components['schemas']['swapSettlementLeg'],
  own: 'source' | 'destination',
): SwapLeg => {
  return {
    asset: assetFromAPI(leg[own].asset),
    source: sourceFromAPI(leg.source),
    destination: destinationFromAPI(leg.destination),
    quantity: leg.quantity,
    signature: leg.signature ? signatureFromAPI(leg.signature) : undefined,
  };
};

export const swapOperationToAPI = (op: SwapOperation): components['schemas']['swapReceiptOperation'] => {
  switch (op.type) {
    case 'pending': {
      const { correlationId: cid, metadata } = op;
      return {
        isCompleted: false, cid,
        operationMetadata: metadataOptToAPI(metadata),
      };
    }
    case 'failure': {
      const { code, message } = op.error;
      return {
        isCompleted: true,
        cid: '',
        error: { code, message },
      };
    }
    case 'success':
      return {
        isCompleted: true,
        cid: '',
        response: {
          receipts: op.receipts.map(receiptToAPI),
        },
      };
  }
};

export const wireDetailsToAPI = (details: WireDetails):
components['schemas']['ibanAccountDetails'] | components['schemas']['swiftAccountDetails'] | components['schemas']['sortCodeDetails'] => {
  switch (details.type) {
    case 'iban': {
      const { iban } = details;
      return { type: 'iban', iban };
    }
    case 'swift': {
      const { swiftCode, accountNumber } = details;
      return { type: 'swift', swiftCode, accountNumber };
    }
    case 'sortCode': {
      const { code, accountNumber } = details;
      return { type: 'sortCode', code, accountNumber };
    }
  }
};

export const paymentMethodInstructionToAPI = (method: PaymentMethodInstruction):
components['schemas']['wireTransfer'] | components['schemas']['wireTransferUSA'] | components['schemas']['cryptoTransfer'] | components['schemas']['paymentInstructions'] => {
  switch (method.type) {
    case 'wireTransfer': {
      const { accountHolderName, bankName, wireDetails, line1, city, postalCode, country } = method;
      return {
        type: 'wireTransfer',
        accountHolderName,
        bankName,
        wireDetails: wireDetailsToAPI(wireDetails),
        line1,
        city,
        postalCode,
        country,
      };
    }
    case 'wireTransferUSA': {
      const { accountNumber, routingNumber, line1, city, postalCode, country, state } = method;
      return {
        type: 'wireTransferUSA',
        accountNumber,
        routingNumber,
        line1,
        city,
        postalCode,
        country,
        state,
      };
    }
    case 'cryptoTransfer': {
      const { network, contractAddress, walletAddress } = method;
      return {
        type: 'cryptoTransfer',
        network,
        contractAddress,
        walletAddress,
      };
    }
    case 'paymentInstructions':
      const { instruction } = method;
      return {
        type: 'paymentInstructions',
        instruction,
      };
  }
};

export const paymentMethodToAPI = (method: PaymentMethod): components['schemas']['paymentMethod'] => {
  const { description, currency, methodInstruction } = method;
  return {
    description,
    currency,
    methodInstruction: paymentMethodInstructionToAPI(methodInstruction),
  };
};

export const depositInstructionToAPI = (instruction: DepositInstruction): components['schemas']['depositInstruction'] => {
  const { asset, account, description, operationId, details, paymentOptions } = instruction;
  return {
    asset: depositAssetToAPI(asset),
    account: depositPayoutAccountToAPI(account),
    description,
    paymentOptions: paymentOptions ? paymentOptions.map(paymentMethodToAPI) : [],
    operationId,
    details,
  };
};

export const depositOperationToAPI = (op: DepositOperation): components['schemas']['depositOperation'] => {
  switch (op.type) {
    case 'pending':
      const { correlationId: cid, metadata } = op;
      return { isCompleted: false, cid, operationMetadata: metadataOptToAPI(metadata) };
    case 'failure':
      const { code, message } = op.error;
      return {
        isCompleted: true,
        cid: '',
        error: { code, message },
      };
    case 'success':
      const { instruction } = op;
      return {
        isCompleted: true,
        cid: '',
        response: depositInstructionToAPI(instruction),
      };
  }
};

export const networkAccountFromAPI = (account: components['schemas']['networkAccount']): NetworkAccount => {
  // noneAccount is the empty object, so there is no discriminator to switch on.
  if (!('type' in account)) {
    return { type: 'none' };
  }
  switch (account.type) {
    case 'walletAccount':
      return { type: account.type, address: account.address };
    case 'caip10Account':
      return { type: account.type, network: account.network, address: account.address };
    case 'custodialAccount':
      return {
        type: account.type,
        provider: account.provider,
        vaultAccountId: account.vaultAccountId,
        ...(account.assetId !== undefined ? { assetId: account.assetId } : {}),
      };
    default:
      // Never degrade to `none`: the router would whitelist `{}` and every later
      // operation naming the real account would fail 7351.
      throw new AccountInvalidShapeError(`unsupported network account type: ${(account as { type: string }).type}`);
  }
};

export const networkAccountToAPI = (account: NetworkAccount): components['schemas']['networkAccount'] => {
  switch (account.type) {
    case 'walletAccount':
      return { type: account.type, address: account.address };
    case 'caip10Account':
      return { type: account.type, network: account.network, address: account.address };
    case 'custodialAccount':
      return {
        type: account.type,
        provider: account.provider,
        vaultAccountId: account.vaultAccountId,
        ...(account.assetId !== undefined ? { assetId: account.assetId } : {}),
      };
    case 'none':
      return {};
  }
};

export const bindInfoOptFromAPI = (bindInfo: components['schemas']['BindInfo'] | undefined): BindInfo | undefined => {
  if (!bindInfo) {
    return undefined;
  }
  // The router sends a bare hex hint (accountOwnershipSignature {signature}),
  // so there is no template to route through signatureFromAPI.
  const { ownershipSignature } = bindInfo;
  return {
    account: networkAccountFromAPI(bindInfo.networkAccount),
    ownershipSignature: ownershipSignature?.signature || undefined,
  };
};

export const networkAccountRecordToAPI = (record: NetworkAccountRecord): components['schemas']['networkAccountRecord'] => {
  return {
    id: record.id,
    networkAccount: networkAccountToAPI(record.account),
  };
};

export const accountOperationToAPI = (op: AccountOperation): components['schemas']['networkAccountOperation'] => {
  switch (op.type) {
    case 'pending':
      const { correlationId, metadata } = op;
      return {
        isCompleted: false,
        cid: correlationId,
        operationMetadata: metadataOptToAPI(metadata),
      };
    case 'success':
      return {
        isCompleted: true,
        cid: op.correlationId,
        response: networkAccountRecordToAPI(op.record),
      };
    case 'failure':
      const { code, message } = op.error;
      return {
        isCompleted: true,
        cid: op.correlationId,
        error: { code, message },
      };
  }
};

export const operationStatusToAPI = (op: OperationStatus): components['schemas']['operationStatus'] => {
  switch (op.operation) {
    case 'createAsset':
      return {
        type: 'createAsset',
        operation: createAssetOperationToAPI(op),
      };
    case 'deposit':
      return {
        type: 'deposit',
        operation: depositOperationToAPI(op),
      };
    case 'receipt':
      return {
        type: 'receipt',
        operation: receiptOperationToAPI(op),
      };

    case 'approval':
      return {
        type: 'approval',
        operation: planApprovalOperationToAPI(op),
      };

    case 'account':
      return {
        type: 'account',
        operation: accountOperationToAPI(op),
      };

    case 'swap':
      return {
        type: 'swap',
        operation: swapOperationToAPI(op),
      };
  }
};


export const balanceToAPI = (
  asset: components['schemas']['asset'],
  account: components['schemas']['assetBalanceAccount'],
  balance: Balance,
): components['schemas']['AssetBalanceInfoResponse'] => {
  const { current, available, held } = balance;
  return {
    account, asset,
    balanceInfo: {
      asset,
      current,
      available,
      held,
    },
  };
};

export const planProposalFromAPI = (
  proposal: components['schemas']['executionPlanCancellationProposal'] | components['schemas']['executionPlanInstructionProposal'] | components['schemas']['executionPlanResetProposal'],
): PlanProposal => {
  switch (proposal.proposalType) {
    case 'cancel':
      return { proposalType: 'cancel' };
    case 'reset':
      return { proposalType: 'reset', proposedSequence: proposal.proposedSequence };
    case 'instruction':
      return { proposalType: 'instruction', instructionSequence: proposal.instructionSequence };
  }
};
