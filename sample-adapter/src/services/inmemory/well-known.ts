/** The CAIP-2 id of the in-memory ledger: network `inmemory`, standard `mock`. */
export const SAMPLE_CHAIN = 'inmemory:mock';

/**
 * The contracts the sample knows, by kind, as CAIP-10 ids. Hardcoded: a real adapter lists its
 * deployed contracts here, spelled as the router sends them back, since it compares them byte for byte.
 */
export const WELL_KNOWN = {
  'transfer-gate': ['inmemory:mock:transfer-gate'],
  'swap-venue': ['inmemory:mock:swap-venue'],
} as const;
