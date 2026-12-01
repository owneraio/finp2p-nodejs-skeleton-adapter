# skeleton

> `@owneraio/finp2p-nodejs-skeleton-adapter` &mdash; Published to **GitHub Packages**

## Purpose

The skeleton is the **main framework** for building FinP2P ledger adapters in Node.js. It provides everything except the ledger-specific logic: HTTP route handlers, request/response mapping, async workflow persistence, plugin management, and default service implementations.

The goal is to narrow the scope of building a new adapter to **just implementing the service interfaces** (and optionally plugins) defined in `finp2p-adapter-models`. A developer wiring up an Ethereum adapter only writes ERC-20 logic; a Canton adapter only writes CIP-56 logic. The skeleton handles the rest.

## Architecture

### Route layer (`src/routes/`)

- **`model-gen.ts`** &mdash; TypeScript types auto-generated from the DLT adapter API OpenAPI spec (`apis/dlt-adapter-api.yaml`). Generated via `npm run api-generate` using `openapi-typescript`, then post-processed by `scripts/postprocess-model-gen.ts` to handle circular references and export recursive types.
- **`routes.ts`** &mdash; Express route handlers for all DLT adapter API endpoints. The `register()` function is the main entry point and is **pure routing**: it takes finalized service implementations and mounts them on HTTP endpoints. All wiring (workflow proxy wrapping, plugin construction, account-mapping store/service, FinP2P client) must happen in the caller before `register()` is invoked. Signature: `register(app, tokenService, escrowService, commonService, healthService, paymentService, planService, networkAccountService, options?): void` where `options` is `{ mappingConfig?, mappingService?, whitelistService? }`. Endpoints:
  - **Plan**: `POST /api/plan/approve`, `POST /api/plan/proposal`, `POST /api/plan/proposal/status`
  - **Tokens**: `POST /api/assets/create`, `POST /api/assets/issue`, `POST /api/assets/transfer`, `POST /api/assets/swap`, `POST /api/assets/move`, `POST /api/assets/redeem`, `POST /api/assets/getBalance`, `POST /api/asset/balance` &mdash; `move` is the only token route backed by an **optional** service method (`TokenService.move?`), so an adapter with no conversion path keeps compiling and the route answers a failed receipt saying move is not supported. See **Move** below.
  - **Escrow**: `POST /api/assets/hold`, `POST /api/assets/release`, `POST /api/assets/rollback`
  - **Payments**: `POST /api/payments/depositInstruction`, `POST /api/payments/payout`
  - **Accounts**: `POST /api/accounts/create` (202), `DELETE /api/accounts/:accountId` &mdash; `networkAccountService` defaults to `NotSupportedNetworkAccountService` (answers 501), so the account surface is opt-in and an existing adapter that passes nothing keeps compiling. `POST /api/accounts/:cid/proof` is a 501 stub: the sync trust model never issues challenges, so the router never has a proof to submit
  - **Common**: `GET /api/assets/receipts/:transactionId`, `GET /api/operations/status/:cid`
  - **Health**: `GET /health`, `GET /health/liveness`, `GET /health/readiness`
- **`operational.ts`** &mdash; **Adapter-internal** endpoints, outside the `/api` base path. The router never calls these; the adapter's own operators do. Typed from `apis/mapping-api.yaml`, which is skeleton-owned (not sourced from the router repo) &mdash; regenerate with `npm run mapping-api-generate`. Errors use a plain `{ error }` body with 400/500, not the DLT API envelopes.
  - **Account mapping**: `POST /mapping/owners`, `GET /mapping/owners`, `GET /mapping/fields`. Opt in with `options.mappingConfig` + `options.mappingService`.
  - **Investor whitelist**: `POST /investor/whitelist` (body `{ finId | address, assetId, config? }`), `DELETE /investor/whitelist?finId=|?address=&assetId=` (omit `assetId` to remove every entry for the party), `GET /investor/whitelist`. Opt in with `options.whitelistService`.
    - The skeleton stores nothing and enforces nothing here: it exposes the routes and the `InvestorWhitelistService` contract, and the adapter supplies the implementation (typically delegating to on-ledger enforcement).
    - A **party** is either a `finId` or a raw ledger `address` &mdash; exactly one. Address parties exist because some parties have no finId at all: an escrow custody wallet must be whitelisted or release fails, and cleaning up a replaced mapping leaves only an address. They are distinct keys, so the same string as a finId and as an address are two entries.
    - **`409` is a policy refusal, not a fault.** Throw `WhitelistRefusedError(message, mechanisms)` when the party stays blocked by mechanisms this deployment does not operate; the route reports the mechanism list so operators can finish onboarding elsewhere. Anything else becomes a 500, so a refusal is never confused with an RPC outage.
    - **Security.** Like the account-mapping endpoints, these are **unauthenticated** &mdash; the skeleton has no auth model, so it does not invent one here. They grant and revoke access, and a `DELETE` without `assetId` revokes a party for every asset in one call, so guard them at the ingress or with your own middleware (`app.use('/investor/whitelist', myAuth)`).

- **`mapping.ts`** &mdash; Bidirectional mapping functions between OpenAPI-generated types and domain model types from `finp2p-adapter-models`. Converts API request payloads into service method arguments and service results back into API responses.

  **Account variants.** Every variant of the OAS `networkAccount` union is representable in the domain model, on both paths:

  | Variant | Fields |
  |---------|--------|
  | `walletAccount` | `address` |
  | `caip10Account` | `network`, `address` |
  | `custodialAccount` | `provider`, `vaultAccountId`, `assetId?` |
  | `noneAccount` | &mdash; (empty object on the wire) |

  `LedgerAccount` is the inline union of the three bound variants (per-operation leg, `Source.account` / `Destination.account`); `NetworkAccount` is `LedgerAccount | { type: 'none' }` (onboarding), so the two cannot drift.

  **`custodialAccount` has no address** &mdash; switch on `type` rather than reaching for `.address`. A type outside the union still throws `AccountInvalidShapeError` (400) rather than degrading to `none`: degrading would report a successful bind while recording an empty account, the router whitelists `{}`, and every later operation naming the real account fails 7351 `AccountNotWhitelisted` with nothing at bind time to explain it.

  Rejecting a variant the ledger cannot service belongs in a `NetworkAccountValidator`, which is adapter policy &mdash; not in the mapper, which must represent everything the OAS defines.

  **EIP-712 type declarations.** `EIP712Template.types` is the name&rarr;fields map ethers wants, with `EIP712Domain` excluded. The router's full declaration (EIP712Domain included) hangs off the map under the `EIP712_DEFINITIONS` symbol, plus a non-enumerable `definitions` alias when no struct claims that name. Read it with `eip712Definitions(types)` &mdash; not `types.definitions`, which is the struct's fields if the message happens to define one.

  Both attachments are invisible to `Object.keys`/`JSON.stringify`/ethers, deliberately: the workflow dedupe key is `(method, inputs)` over serialized inputs, so making the declaration enumerable would change the key and let an operation stored by an older version execute twice after an upgrade. The cost is that `JSON.stringify` drops it, so a replayed operation would reach the adapter with the map alone &mdash; `createServiceProxy` rebuilds it via `rehydrateEip712Definitions(types, domain)` on the replay path.

  The rebuilt `EIP712Domain` entry lists exactly the members the template's `domain` carries, in canonical order (`name`, `version`, `chainId`, `verifyingContract`, `salt`). The router sends subsets, and inventing absent members would change the domain type hash and could reject a signature that was valid before. Without a domain the entry is omitted rather than guessed. A declaration entry the router sent with no `fields` is still not recoverable.

### Move (`POST /api/assets/move`)

A move converts a holding from one asset binding into another. It is not a trade, so there is no counterparty leg and no settlement leg. DTCC Classic to Besu is the case it was added for. The request carries a full `source` and `destination` account, each with its own finId, and the skeleton reads neither as a claim about who owns the holding: one investor can hold several keys, and `moveDestination.fromSegregatedAccountOwner` names a different debited party outright for the pre-funded-pool variants.

```
move?(idempotencyKey, nonce, source, destination, asset, destinationAsset, quantity, signature, operationId, exCtx)
```

- **The method is optional on `TokenService`.** This is deliberate: making it required would break every adapter built against an earlier 0.29.x on a patch bump. The route checks for it per request and, when it is absent, answers `200` with the API's failure envelope rather than letting Express 404. A 404 reads to the router as "no such route on this adapter", which is a different fault from "this adapter cannot convert", and the two lead it to different recoveries.
- **`asset` and `destinationAsset` are both passed.** Unlike `transfer`, where one binding serves both ends, a move normally crosses assets, so the destination binding is read from `destination.asset` rather than reconstructed from the source.
- **The destination binding also rides in `exCtx.counterpartyAssetId`.** That field is what `receiptToAPI` reads to bind the destination side of the receipt. The name says counterparty because `transfer` and `swap` got there first; the mechanism is "the binding on the other end of this leg", which for a move is the asset the holding converts into.
- **Receipts carry `operationType: 'move'`,** which is in the domain `OperationType` union as well as the wire one.
- **Set `receipt.destinationAsset` on a move receipt.** It is optional on the domain `Receipt` and, when present, `receiptToAPI` uses it verbatim for `destination.asset`, `ledgerIdentifier` included, in preference to anything the execution context says. Without it the destination binding is inferred as `{ ...sourceAsset, resourceId: counterpartyAssetId }`, which is correct for transfer and swap, where both sides bind the **same** on-chain token, and wrong for a move, where they are different tokens. The router rejects the receipt callback with `4001 Missing required field "operation.response.destination.asset.ledgerIdentifier"` when the destination asset cannot be built, and a direct move (no plan, so no execution context) has no `counterpartyAssetId` to infer from at all.
  - A `1002 input does not contain the discriminator property type` usually arrives alongside that 4001 and is **not** a second missing field. The callback body is `oneOf [dlt-adapter-api operationStatus, custody-adapter-api operationStatus]`. The DLT branch matches on `type: 'receipt'` and reports the real error; the custody branch discriminates on `operation.type`, which a receipt envelope does not have, so it always adds that 1002. Fix the first error and the second goes with it. In particular the receipt asset does **not** need a `type: 'finp2p'` field: the wire `asset` is `finp2pAssetBase`, which has no `type` (`finp2pAssetWithType` is a different schema, used elsewhere).
- **A move the adapter cannot settle on both ends is the adapter's to refuse,** and only the adapter can: the skeleton does not know which assets an adapter holds bindings for. Do not reach for a proxy. Comparing the assets' organizations, as the Go adapters' vanilla `handler.go` does, refuses valid moves on an adapter serving several organizations, and the spec permits colons inside an organization id so the comparison is not even a split on the first one. Comparing `source.finId` with `destination.finId` is wrong for a different reason: one investor can hold several keys, and `moveDestination.fromSegregatedAccountOwner` names a different debited party for the pre-funded-pool variants. The Go adapters also validate the Move EIP-712 template before executing; the skeleton does not, because it verifies no signatures on any route. The full `signature.template` reaches the service, so the adapter can verify from what the router sent without the skeleton knowing a Move primary type.
- **Proxying it needs no special case:** pass `'move'` to `createServiceProxy` like any other method and it gets the pending/failed receipt envelope.

### Configuration API (`src/config/`, exported as `config`)

`config.registerConfigRoutes(app, service, { logger?, jsonLimit?, controlCenter? })` mounts the adapter's configuration API under `/config`; the adapter implements `ConfigurationService` (`service.ts`) and the skeleton knows none of its fields. Register it before any app-wide body parser (a parsed body is answered 500), and serve it on a port only the operator's backend reaches: the routes are unauthenticated, write secrets and restart the adapter.

- **Field API** (`routes.ts`): `GET /status`, `GET /schema`, `GET`/`PUT /values`, `POST /validate`, `POST /apply`, `POST /actions/:ref`. E2E scripts and Control Center depend on their statuses and messages. Every message is scrubbed of `sealedValues()`; a service throw answers 500 without its message.
- **Control Center** (`control-center/`, with `opts.controlCenter = { wizardId, adapter, timeoutMs? }`): `GET /manifest` and `POST /operations/:id`. The manifest is derived from the service (`derive.ts`), never written by an adapter: one integration flow `configure` with `get-values` (when the service has `inputValues`), `save-<stepId>` per step each followed by its actions, and `activate`, plus `get-status`. An action (`actions()`, run through `runAction`) becomes the operation named by its ref with each `.` as `-`; its request is built like a save's, and a refused action answers 200 `{ done: false, message, details? }`, an answer to show like a save's `valid: false`. No idempotency: every operation declares `none` and a key sent is ignored.
- **Control Center's bounds.** It refuses a whole manifest over any excess, so registration throws on what it would refuse (ids, identity, networks, timeout up to 30 s, step and input counts, schema depth). A `format.pattern` it would refuse (`pattern-safety.ts`, a verbatim copy of ownera-apps `AdapterConfig/patternSafety.ts`) is left out and logged instead, for `saveStep` to check. Text is clipped in UTF-16 units, as Control Center counts.
- **Wire ids.** Control Center sees an input id with each `.` as `_` (its refusal pointers allow no dot); the skeleton maps both ways, so `saveStep` only sees the adapter's ids.
- **Secrets.** A secret input is never schema-required (empty keeps the stored value), and `get-values` answers it only as `set` or `not_set`, never any part of it.
- **Status.** `get-status` answers Control Center's envelope (`tests/config/support/status-fault.ts` copies its check): `{ integration: { state, details }, networks: [{ id, state }] }`, details fitted to 8 rows rather than failing.

### Configuration store (`src/config/store/`, exported from `config`)

What backs a `ConfigurationService`: GCA's store, moved here so adapters stop carrying copies.

- **`ConfigStore.open(schema, backend)`** over a `ConfigSchema` (groups, fields, conditions, checks). It keeps each field's value by id; a secret is only ever shown as `{ sealed: true, fingerprint }` (`SHA256:` and 16 hex chars of its hash, computed on open, never stored). `apply(activate?)` refuses while a required field is missing or a check is unvalidated, invalid or stale, and keeps only the current applied version.
- **`PgConfigBackend(pool, schema, protector)`** writes the tables of migration `20261126140000_add_adapter_config.sql`, every value sealed, plain fields too. `MemoryConfigBackend` is for tests.
- **Protectors.** `protectorFromEnv(env)` picks one. With `CONFIG_KMS_KEY_ID`, `KmsProtector` seals with envelope encryption under that symmetric KMS key (`kms1.<wrapped data key>.<iv||ct||tag>`); the role needs `kms:GenerateDataKey` and `kms:Decrypt`, and the adapter installs `@aws-sdk/client-kms` (an optional peer). Otherwise `KeyringProtector` seals with encryption at rest (`DB_ENCRYPTION_KEY_CURRENT`, `v1.r.<kid>.…`). With KMS and a keyring both set, KMS seals and the keyring still opens older rows. With neither, it throws: configuration is never stored unprotected.
- **Each sealed value is bound to its column** (`adapter_config_values.value`, `adapter_config_applied.field_values`), the same AAD `EncryptedColumns` uses, so rows written by an adapter's own copy over `EncryptedColumns` open unchanged.
- **Adapters that created these tables themselves** (GCA, Canton) keep their rows: the migration is `CREATE TABLE IF NOT EXISTS` with the same columns. Such an adapter makes its own migration `CREATE TABLE IF NOT EXISTS` / `DROP TABLE IF EXISTS` too (goose keeps no checksum, so editing an applied file is safe): its migrations run after the skeleton's, and a plain `CREATE TABLE` would fail on a fresh database. Keeping the file, rather than deleting it, means goose never sees an applied migration go missing.

### Data feed (`src/feed/`, exported as `feed`)

Publishes any data stream to the router's `POST /data/assets/ingest` (an `assetHeader` first). A plugin implements `DataProvider` (`source`, `dataTypes`, `items({ since })` a page at a time); the skeleton never looks inside an item's data. The adapter builds `new PgFeedStore(pool, schema)` in the schema the skeleton's migrations ran in, passes it to `feedPublisherFromEnv(env, client, logger, store)` (on `DATA_FEED_ENABLED`, `DATA_FEED_INTERVAL_SECONDS`, daily by default), calls `use(providers)` once its configuration is active and `stop()` on close.

- **Each source on its own cadence.** `DataProvider.intervalMs` overrides the env interval for that source (pricing every few hours, headers daily). The adapter sets it from its own config; a plugin leaves it unset, or tests could not shorten it through `DATA_FEED_INTERVAL_SECONDS`. Due sources run at the same time, so a long round of one does not delay another.
- **Postgres decides, not the process.** `feed_sources` names each source, `feed_rounds` records each round (its id is the source's cursor), and `feed_items` keeps the last data the router accepted for each item. A restart fetches nothing before a source is due: an interval after its last good round started, or after a backoff (1 min, doubling, up to the interval) after failed ones. Times are the database's.
- **One round per source.** A round is claimed in one transaction under a partial unique index, holds a 5-minute lease renewed on every page and batch, and counts as failed once the lease runs out (its process stopped), which the backoff then spaces out. A crash loop cannot burst a source.
- **Only differences are sent.** Each page is diffed against `feed_items` by jsonb comparison in one query (key order does not count). Fields that change on every fetch (a fetch time, a last-updated stamp) would make every item look changed, so a provider names them in `ignoreInDiff` (JSON Pointers, `*` for every element or key): they are left out of the comparison and of what is kept, and still sent with an item that did change. A changed item is stamped `max(now, last + 1)`, because the router applies only a strictly newer timestamp, and is kept as soon as the router accepts its batch, so a round cut short resends only the rest.
- **Incremental fetch, when the source can.** `items({ since })` gets the start of the last good round; a source that can list only what changed since then may, one that cannot lists everything and the diff keeps the changes.
- **What a provider lists.** An item of an undeclared data type is rejected without being sent; an item listed twice in a round is sent once, the first time. `use()` throws on two providers with one source. A final 4xx on a batch counts as rejected and the round goes on.
- **Limits.** The router has no retract, so an item a provider drops stays on the router. A rejected item is sent again every round until its data changes. Rounds older than 30 days are deleted, except the last good one. `InMemoryFeedStore` is for tests only.

### Workflow layer (`src/workflows/`)

Provides **idempotent async operation persistence** backed by PostgreSQL:

- **`config.ts`** &mdash; Configuration interfaces: `MigrationConfig`, `StorageConfig`, `ProxyConfig` (callback support), `Config`
- **`storage.ts`** &mdash; PostgreSQL-based operation store. Tracks operations by correlation ID (`cid`), with status (`in_progress` / `succeeded` / `failed`), inputs (for idempotency), and outputs. Also provides asset storage for adapters that need it.
- **`service.ts`** &mdash; `createServiceProxy()` &mdash; the key abstraction. Wraps any service interface in a `Proxy` that:
  1. Generates a correlation ID for each new operation
  2. Stores the pending operation in PostgreSQL (deduplicates by input hash)
  3. Returns a `pending` response immediately to the router
  4. Executes the actual service method asynchronously
  5. Updates the operation status on completion
  6. Optionally sends a callback to the router via `FinP2PClient.sendCallback`
  7. On restart, replays all `in_progress` operations (live calls wait until the replay has read its rows, so a new row is never run twice)

  How a throw from the service method ends the operation:
  - **Transient** (`TransientError`, or any error with `transient === true`, so plugins that only depend on their SPI can throw it): nothing reached the ledger, so the operation stays `in_progress` with `sub_status = 'retrying'` (cleared on completion) and the same inputs run again with backoff (1 s doubling, capped at 60 s, each wait spread by ±20%, and never shorter than the error's `retryAfterMs`), each failure logged at warning with cid, method, attempt and reason. The deadline is the row's `created_at` plus `transientRetry.deadlineMs` (default 10 min), so a restart resumes the retry without resetting it. The router never fails a pending op on a timer, but flags the flow as hanging after `flow_default_park_ttl` (30 min at the least), so keep the deadline well under that. Past the deadline the operation fails with `ErrorCodes.LedgerOperatorActionRequired` (7312) and the last message. Only throw it when the plugin knows nothing was sent: an unknown outcome is not transient. The skeleton never guesses from network error codes, and it doesn't search the cause chain. `StepBusyError` (a durable step held by another process) is transient with its `retryAfterMs`, so it shares this loop and deadline.
  - **`BusinessError`**: fails at once with its own code and message.
  - **Anything else**: fails at once with code 1, as before.

  Set the retry with `createServiceProxyWith({ transientRetry: { deadlineMs } })(...)`; `createServiceProxy` uses the defaults. On a sync route, a transient throw answers 503 (`routes/errors.ts`), so the router retries under the same idempotency key.

  The replay rebuilds the stored arguments before calling the method. `JSON.stringify` writes `undefined` as `null` for an *array element*, and the stored inputs are the argument array &mdash; so an omitted optional argument comes back as `null` where the first call passed nothing, and every optional positional on the service interfaces is declared `| undefined`, not `| null`. `replayArgs` restores those top-level nulls to `undefined`; a `null` nested inside an argument was written as a real null and is left alone.
- **`migrator.ts`** &mdash; Runs database migrations using [goose](https://github.com/pressly/goose) (Go-based migration tool). Migrations are in `migrations/*.sql`.

### Durable sub-steps (`src/storage/steps.ts`)

`createServiceProxy` replays an unfinished operation from the top of the method, which is safe only while every effect is idempotent. `StepExecutor` records each sub-step's outcome, so a replay skips what already completed and resumes at the first step that didn't &mdash; an order submitted, a transaction broadcast. Values pass forward through the stored outcome: `place-order` returns the order reference and `await-settlement` reads it back on the next run.

```ts
const steps = new PgStepExecutors(pool, schemaName).forScope('wisdomtree');
const operation = { id: idempotencyKey, method: 'issue' };
const { orderReference } = await steps.step(operation, 'place-order', request,
  async (ctx) => placeOrder(request, ctx.token));
```

- **The host names the scope, never the plugin** &mdash; `forScope()` returns a bound executor, because a plugin that could name its own scope could read another's steps. Scope also disambiguates operation ids, which are not unique on their own (the same reason the `operations` unique index had to become `(method, inputs)`).
- **A step is identified by (scope, method, operation id, name).** The method is in the key because the operation id is normally the idempotency key, which carries no method &mdash; the same reason the `operations` unique index is `(method, inputs)`. `issue` and `redeem` can therefore arrive under one key, and without the method a step name used by both would be a single step, with the second method reading the first's outcome. Identical inputs hash alike, so `request` would not catch it.
- **Return vs throw is the contract.** A body that *returns* completes the step, including one returning a failure value &mdash; a 4xx refusal is a final outcome and must not be re-sent. A body that *throws* records nothing and leaves the step open, and the next attempt gets `ctx.priorAttempt`.
- **`ctx.token`** is stable per (method, operation id, name) across every attempt and restart, for use as a remote idempotency key &mdash; the only thing that closes the window between an effect and its outcome being recorded. It is the first 32 hex digits of the SHA-256, formatted as a UUID. The derivation is a **compatibility commitment, not merely a stable value**: the WisdomTree plugin sends it to Connect as `Idempotency-Key` and Connect keeps a key for hours, so a change would make the resend of an order already in flight look like a new order. Scope is deliberately not an input, because the host deriving it on a retry is not always the one that first sent it. Renaming a step changes it, which is the documented cost of a rename &mdash; and the intended way to handle a step whose request format changes: version the name rather than weaken the mismatch check.
- **Takeover, not a lease.** Another process's in-flight attempt is left alone for `takeoverAfterMs` (default 2 min) and then taken over, with `priorAttempt` set so a non-idempotent body can reconcile rather than repeat. `0` disables exclusion for read-only bodies such as polling. All comparisons use database time, never the process clock, so replicas with skewed clocks agree.
- **Completion is first-writer-wins on state**, not on attempt number: whoever records an outcome first keeps it, and a later finisher returns that outcome. Matching on attempt as well would fail both runners when they take the claim from each other, which `takeoverAfterMs: 0` invites. **Release matches on attempt**, for the opposite reason: a throw records nothing, so an attempt that was taken over must not clear the new owner's claim and hand the step to a third runner mid-flight.
- **Three states, and acquisition is a loop of separate statements.** `running` (an attempt is in flight), `open` (an attempt released it, so the next caller runs at once) and `done`. Acquisition is: insert the row if it has none; else read it under a snapshot of its own; else take it with a compare-and-set on `attempt`. The read cannot be folded into the insert &mdash; `ON CONFLICT` re-reads the index while a `SELECT` beside it answers from the statement's older snapshot, and the two disagree in both directions, both observed in CI: no row returned at all, and a finished row reported busy, discarding an outcome already stored. Losing the compare-and-set means another caller took the step, so the loop goes round rather than running alongside it; exhausting the turns raises a *retryable* `StepBusyError` rather than spinning.
- **The request hash is shared with the plugin host in generic-custody-adapter**, byte for byte, with the same vectors pinned in both test suites. Keys sort by code point (never by locale &mdash; collation depends on how Node was built, so two replicas could disagree); an object member that is `null` or `undefined` is dropped, because the proxy replays arguments stored as JSON where an omitted optional returns as `null`; an array element keeps its `null`, since dropping a hole would renumber the array.
- **Outcomes are JSON.** `undefined`, `Date`, `BigInt`, `Map` and non-enumerable properties do not survive the round trip &mdash; return plain JSON-safe values.

### Durable flows (`src/workflows/durable.ts`)

`StepExecutor` makes one effect survive a replay. A method with several effects had to hand-wire a `step()` call per effect, a try/catch around each, and a mapping from `STEP_BUSY`/`STEP_REQUEST_MISMATCH` to results. `durable` declares the blocks once and does that in one place.

```ts
const issue = durable<IssueInput, TokenOperationResult>('issue', (op) => {
  const order = op.block('resolve-order', { takeoverAfterMs: 0 },
    ({ input, refuse }) => resolveOrder(input) ?? refuse('no such asset'));
  const placed = op.block('place-order',
    ({ get, token, priorAttempt }) => priorAttempt
      ? findOrder(get(order))          // reconcile, do not place again
      : connect.createOrder(get(order), token));
  return op.block('await-settlement', { takeoverAfterMs: 0 },
    ({ get }) => awaitSettlement(get(placed)));
});

const outcome = await issue.run(steps, { id: operationId, request, input });
```

- **The declaration runs once**, when `durable()` is called &mdash; not per execution. `op.block` returns a `Handle` and a later block redeems it with `get`, because at declaration time there is no value to pass. So a flow is a fixed list of blocks in a fixed order, which is what makes a resume comprehensible. **A block cannot be declared conditionally**; a flow that needs to skip work has the block return a sentinel, so the decision is itself recorded. The two-leg swap in `tests/workflows/durable.test.ts` shows the shape: the revert cannot be a failure-path-only block, so the settlement block returns whether it settled and a final block acts on that.
- **A block name is its step name, permanently**, so it feeds `ctx.token`. Renaming a block changes the remote idempotency key, which for an order in flight means placing it twice. Nothing derives a name from a function name, a variable name or a position &mdash; deliberately, so that a refactor cannot change a token.
- **`run()` is the resume.** Calling it again walks the same blocks; completed ones return their rows without running, and the first unfinished one runs with `priorAttempt` set if an earlier attempt was taken over. There is no separate resume path.
- **Two ways to end early.** `stop(result)` is stored as the block's outcome, so every replay ends the same way &mdash; for a venue's refusal or a 409. `refuse(reason)` ends this call and stores nothing, so a retry runs the block again &mdash; for a condition an operator can fix, such as a missing asset. **`refuse` is only safe in a block that has had no effect yet**, since the retry repeats whatever the body already did.
- **`request` is passed to `run()` explicitly** and never defaults to `input`. An existing deployment hashes a particular shape (the WisdomTree plugin hashes a flat `side|token|wallet|amount` string); changing it would make every stored block report a mismatch.
- **A block stores its value bare; only a `stop` is wrapped.** An ordinary block's row is byte-for-byte what a direct `step()` call would have written, so a release using flows can be rolled back to one that does not, and `stored()` or an operator's query finds the fields where they have always been. A stop has to carry a marker because nothing in a value says it ended the flow — and a stop is terminal, so the whole of the incompatibility is "an older release cannot read a stopped row".
- **Adding a block in front of existing ones runs it on resume.** An operation that started before the block existed has no row for it, so a resume runs it first, after the later blocks have already had their effects. If the new block can refuse or has an effect, adopt it only once no operation predating it is in flight.
- **Import it from the subpath when you do not want the runtime.** `@owneraio/finp2p-nodejs-skeleton-adapter/durable` loads the runner and the step interfaces and nothing else — no Express, pg, winston, keccak or secp256k1, so no native builds. `tests/workflows/durable-imports.test.ts` guards that; the root entry point exports the same things for an adapter that has the whole skeleton loaded anyway. The default logger discards, deliberately, so **pass `run.logger`** — the one thing it records is which block a resume started at.

`ResourceClaims` is deliberately separate: it expresses uniqueness spanning operations (one ledger burn settling one redemption), carries no outcome and is never replayed. It is scope-bound the same way &mdash; `new PgResourceClaims(pool, schemaName).forScope('wisdomtree')`.

Both tables are created by `migrations/20261201110000_add_operation_steps.sql` with `CREATE TABLE IF NOT EXISTS`, because an adapter embedding its own plugin host creates the same two tables from its own migration and either may run first. **The columns must match that migration exactly**, in both repositories.

### Service defaults (`src/services/`)

Default implementations that adapter developers can extend or replace:

- **`plan/service.ts`** &mdash; `PlanApprovalServiceImpl` &mdash; default plan approval that auto-approves if no FinP2P client is configured. When a client is available, fetches the execution plan from the router and validates instructions via plugins. Proposal endpoints (cancel/reset/instruction) default to auto-approve.
- **`payments/payments.ts`** &mdash; `PaymentsServiceImpl` &mdash; delegates deposit/payout to plugins (sync or async variants). Returns failure if no plugin is registered.
- **`accounts/service.ts`** &mdash; `NetworkAccountServiceImpl` &mdash; investor account onboarding, **sync trust model**: the caller-supplied wallet is recorded as-is over a `NetworkAccountStore`, no ownership challenge (same trust the old finId&rarr;wallet mapping API extended). Optional `NetworkAccountValidator` hook for ledger address-shape checks. One binding per investor per (organizationId, assetId), keyed by the investor's `finId` carried on the request (required in the OAS): a repeat create for the same finId replays the recorded binding (even with a different wallet &mdash; changing wallets is remove + create). The same address may still be bound by many investors (omnibus &mdash; one shared wallet, many investors). Both methods are single-call and terminal &mdash; safe to wrap in `createServiceProxy`. The wallet also still arrives per operation on the instruction leg (`Source.account` / `Destination.account`). Challenge-based onboarding (signatureTemplate/walletConnect/deposit/fireblocksApproval, still present in the API spec) is deliberately not modeled &mdash; business requirements are unclear; add it when they firm up.
- **`proof/provider.ts`** &mdash; `ProofProvider` &mdash; generates cryptographic proofs (EIP-712 or hash-list) for receipts, fetching proof policies from the FinP2P node.
- **`verify.ts`** &mdash; Signature verification utilities.

### Plugin system (`src/plugins/`)

- **`manager.ts`** &mdash; `PluginManager` &mdash; registry for optional plugins: asset creation, plan approval, payments, and transaction hooks. Each plugin slot supports sync or async variants via `Plugin<S, A>`.

### Helpers (`src/helpers/`)

- Logger, EIP-712 hashing, hash list computation utilities. Re-exported from `src/index.ts`.

## How to build a new adapter

1. Create a new project (or copy `sample-adapter`)
2. Depend on `@owneraio/finp2p-nodejs-skeleton-adapter` and `@owneraio/finp2p-adapter-models`
3. Implement the service interfaces that match your ledger's capabilities:
   - `TokenService` for token issue/transfer/redeem (most adapters need this)
   - `EscrowService` for hold/release/rollback
   - Optionally register plugins for payments, plan approval, transaction hooks
4. Construct your services. If you want PostgreSQL-backed async workflows, create a `pg.Pool`, build a `WorkflowStorage(pool)`, and wrap each service with `createServiceProxy(...)` before passing them to `register()`. The caller owns the pool lifecycle.
5. For investor account onboarding, construct `NetworkAccountServiceImpl(store, validator?)` backed by a `NetworkAccountStore` (e.g. `PgNetworkAccountStore(pool)`); if the ledger has no account support, use `NotSupportedNetworkAccountService`.
6. If you want account mapping (deprecated, superseded by network accounts), construct an `AccountStore` (e.g. `PgAccountStore(pool)`) and an `AccountMappingServiceImpl(store)`, and pass them via `options`.
7. For investor whitelisting, implement `InvestorWhitelistService` yourself and pass it as `options.whitelistService`. The skeleton provides the HTTP surface and the contract only &mdash; it defines no whitelisting semantics and no storage, because whether membership lives on-ledger or off is the adapter's call. Omit the service and the endpoints aren't mounted.
8. Call `routes.register(app, tokenService, escrowService, commonService, healthService, paymentService, planService, networkAccountService, { mappingConfig?, mappingService?, whitelistService? })`.

## API spec management

The OpenAPI spec `apis/dlt-adapter-api.yaml` is sourced from the FinP2P router (node) repo. To regenerate types:

```bash
npm run api-generate   # generates model-gen.ts from the YAML spec
```

A post-processor (`scripts/postprocess-model-gen.ts`) handles:
- Circular type references that `openapi-typescript` can't resolve
- Exporting recursive types for `.d.ts` declaration files
- Quoting member names that contain hyphens

## Database

When workflow persistence is enabled, the skeleton uses PostgreSQL with a consumer-chosen schema: `MigrationConfig.schemaName` is required and reaches the SQL files via the `LEDGER_SCHEMA` env var (`${LEDGER_SCHEMA?...}` — goose fails the migration if unset). Migrations:
- `20251020114833_initial_tables.sql` &mdash; `operations` table (cid, method, status, inputs, outputs)
- `20260105064721_add_assets_table.sql` &mdash; `assets` table (id, type, contract_address, decimals)
- `20260727060730_create_network_accounts_table.sql` &mdash; `network_accounts` table: one binding per investor per (org, asset) &mdash; account_id PK, unique (organization_id, asset_id, fin_id), idempotency_key as trace field, account jsonb
- `20261123120000_widen_account_mapping_value.sql` &mdash; `account_mappings.value` becomes `TEXT` (an encrypted per-wallet token does not fit 255), and its index becomes a hash index on `value`, because btree refuses an entry over about 2.7 KB and lookups by value are equality only
- `20261126140000_add_adapter_config.sql`: `adapter_config_values` (sealed value by field id) and `adapter_config_applied` (one row: the applied version and its sealed values), `IF NOT EXISTS` over tables adapters created themselves
- `20261130120000_add_data_feed.sql`: `feed_sources`, `feed_rounds` (one running per source, by a partial unique index) and `feed_items` (the last accepted data per item, without its `ignoreInDiff` paths, as jsonb)
- `20261201110000_add_operation_steps.sql`: `operation_steps` and `resource_claims` (durable sub-steps; `CREATE TABLE IF NOT EXISTS`, shared with adapters embedding a plugin host, so the Down drops nothing)
- `20261201120000_add_operation_sub_status.sql`: nullable `sub_status` on `operations`, `'retrying'` while a transient retry waits

Migrations run automatically on startup via goose.

### Field-level encryption at rest (`src/storage/encryption/`)

Rails `encrypts :col` model: the process gets a key at boot, the DB only ever holds ciphertext. Three pure pieces, no SQL of their own; a store passes rows through them and keeps writing its own queries.

| piece | what |
|-------|------|
| `Keyring` | `DB_ENCRYPTION_KEY_CURRENT` encrypts; `DB_ENCRYPTION_KEYS_PREVIOUS="old1,old2"` (comma or semicolon, optional) only decrypt. Base64 or hex, 32 bytes each; `openssl rand -base64 32`. HKDF fans each master into per-purpose subkeys (`random`, `deterministic`, `deterministicIv`). Optional `DB_ENCRYPTION_SALT` separates deployments sharing a key. |
| `cipher.ts` | AES-256-GCM, stored as `v1.<r|d>.<kid>.<base64url(iv‖ct‖tag)>`. `r` = random IV (opaque), `d` = IV derived from `HMAC(plaintext)` (equal plaintext → equal ciphertext). AAD = `<table>.<column>`, so a value copied into another column fails to open. `isEncrypted()` distinguishes legacy plaintext for lazy migrations. |
| `EncryptedColumns` | Per-table spec `{ col: { mode: 'random' \| 'deterministic' } }`. `toDb(row)` / `fromDb(row)` / `where(col, value)` → `{ column, values }` for `WHERE column = ANY($1)` (one candidate per keyring key, so lookups survive a rotation) / `staleColumns(row)` for re-encryption. |

Choosing a mode:

| need | mode | DDL |
|------|------|-----|
| never queried by value | `random` | `TEXT` |
| `WHERE col = $1`, index, `UNIQUE (col)` | `deterministic` | `TEXT`, constraint/index on the ciphertext |

Deterministic leaks which rows share a value, nothing else. Only byte-exact equality is possible: no `LIKE`, ranges, sorting or case folding (normalise before `toDb` if you need case-insensitive equality). Ciphertext is ~37 bytes plus 4/3 of the plaintext, so use `TEXT`, not `VARCHAR(255)`. Values must be strings; serialise objects first. `NULL` passes through (and Postgres `UNIQUE` admits many NULLs).

Rotation: move the current key to `DB_ENCRYPTION_KEYS_PREVIOUS`, put the new one in `DB_ENCRYPTION_KEY_CURRENT`, deploy, rewrite rows where `staleColumns()` is non-empty (`fromDb` → `toDb` → `UPDATE`), then drop the old key. Deterministic columns must be rewritten before the old key is dropped or lookups for old rows stop matching; `where()` covers the window in between. `UNIQUE` is per key during that window: the same plaintext under the old and the new key are two different strings, and a write touches only its own row. To enforce uniqueness across keys, guard the insert: `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM t WHERE col = ANY($candidates))` with `where().values` as the candidates (remaining race: concurrent inserts from pods on different key sets).

`tests/storage/encryption-pg.test.ts` is the worked example: a `PocStore` with both modes, raw-row assertions, `23505` on a deterministic `UNIQUE`, and a full rotation. No migration ships for it; the table is the POC.

## Build & publish

```bash
npm run build          # tsc
npm run api-generate   # regenerate model-gen.ts from OpenAPI spec
npm test               # jest (requires PostgreSQL via testcontainers + goose)
```

Publish is triggered by git tag `skeleton-v*`.

## Versioning

Major.minor correlates with the FinP2P router version (e.g. skeleton 0.27.x works with router 0.27.x).

## See also

- [Top-level CLAUDE.md](../CLAUDE.md) &mdash; monorepo overview and dependency graph
- [finp2p-adapter-models/CLAUDE.md](../finp2p-adapter-models/CLAUDE.md) &mdash; service interfaces and domain types this skeleton consumes
- [sample-adapter/CLAUDE.md](../sample-adapter/CLAUDE.md) &mdash; reference implementation using this skeleton
- [adapter-tests/CLAUDE.md](../adapter-tests/CLAUDE.md) &mdash; integration test suite for adapters built with this skeleton
