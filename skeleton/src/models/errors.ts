

export class ValidationError extends Error {

  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class BusinessError extends Error {

  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'BusinessError';
    this.code = code;
  }

}

/** Error codes the skeleton itself puts on a failed operation. */
export const ErrorCodes = {
  /** The ledger cannot complete the operation until an operator acts. Used when a
   *  transient failure outlives the retry deadline. Mirrors the router's proposed
   *  LedgerOperatorActionRequiredErr until owneraio/pkg/errorcodes defines it. */
  LedgerOperatorActionRequired: 7312,
} as const;

/**
 * The ledger call never went through (nothing was submitted), so running the same
 * operation again is safe. A proxied operation that throws this stays pending and is
 * re-run with backoff until the retry deadline; a sync call answers 503 so the router
 * retries it. Only throw it when the plugin knows nothing was sent: an outcome that is
 * unknown is not transient.
 */
export class TransientError extends Error {

  readonly transient = true;

  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'TransientError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

/** A TransientError, or anything marked `transient: true` (a plugin that depends only
 *  on its SPI can't import the class, and a second copy of this package would fail
 *  instanceof). The cause chain is not searched: whoever wraps an error decides. */
export const isTransient = (e: unknown): boolean =>
  e instanceof TransientError || (typeof e === 'object' && e !== null && (e as { transient?: unknown }).transient === true);

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

/** Requested capability is not supported by this adapter. Mapped to HTTP 501. */
export class NotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotSupportedError';
  }
}

/**
 * The (organization, asset, account) key is already bound. Mapped to HTTP 409.
 *
 * Not thrown by `NetworkAccountServiceImpl` and cannot be: a repeat create for
 * the same finId replays the recorded binding instead of conflicting. Part of
 * the error vocabulary for adapter implementations that want strict
 * already-bound semantics instead.
 */
export class AccountAlreadyBoundError extends Error {

  code: number;

  constructor(message: string, code: number = 0) {
    super(message);
    this.name = 'AccountAlreadyBoundError';
    this.code = code;
  }
}

/** The supplied network account does not match the ledger's address shape. Mapped to HTTP 400. */
export class AccountInvalidShapeError extends Error {

  code: number;

  constructor(message: string, code: number = 0) {
    super(message);
    this.name = 'AccountInvalidShapeError';
    this.code = code;
  }
}

/**
 * No account operation / record for the given identifier. Mapped to HTTP 404.
 *
 * Not thrown by `NetworkAccountServiceImpl`, which treats removing an absent
 * account as success so router retries don't fail. Part of the error vocabulary
 * for adapter implementations that want strict remove semantics instead.
 */
export class AccountNotFoundError extends Error {

  code: number;

  constructor(message: string, code: number = 0) {
    super(message);
    this.name = 'AccountNotFoundError';
    this.code = code;
  }
}

/** The asset is unknown to this adapter. Mapped to HTTP 404, code 1101 unless another is given. */
export class AssetNotFoundError extends Error {

  code: number;

  constructor(message: string, code: number = 1101) {
    super(message);
    this.name = 'AssetNotFoundError';
    this.code = code;
  }
}

/** A policy refusal, not a fault: the party stays blocked by mechanisms this
 *  deployment does not operate. Mapped to 409, so it is distinguishable from an
 *  outage. Mapped to HTTP 409. */
export class WhitelistRefusedError extends Error {

  mechanisms: string[];

  constructor(message: string, mechanisms: string[] = []) {
    super(message);
    this.name = 'WhitelistRefusedError';
    this.mechanisms = mechanisms;
  }
}
