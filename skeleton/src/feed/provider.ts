/** What an item is about: an asset, by one of its identifiers. */
export interface DataIdentifier {
  identifierType: string;
  identifierValue: string;
}

/** One piece of data about one asset, of one data type. */
export interface DataItem {
  identifier: DataIdentifier;
  dataType: string;
  data: Record<string, unknown>;
}

/** What the publisher tells a provider about the round it asks items for. */
export interface FetchContext {
  /**
   * When the source's last done round that left nothing rejected started;
   * absent before the first. A source that can fetch only what changed since
   * then may (a rejected item is then listed again until accepted); one that
   * cannot lists everything, and the diff keeps only the changes.
   */
  since?: Date;
}

/**
 * Where items come from. A plugin implements it; the adapter hands it to a
 * `FeedPublisher`. `items()` yields a page at a time, and a throw ends the
 * round for this source. An item of a data type not in `dataTypes` is
 * refused without being sent.
 */
export interface DataProvider {
  readonly source: string;
  readonly dataTypes: readonly string[];
  /**
   * Paths in an item's data that change on every fetch (a fetch time, a
   * last-updated stamp) and so say nothing about whether the item changed:
   * left out of the diff, still sent. JSON Pointer form, where a `*` segment
   * matches every array element or key at that level: `/fetchedAt`, or
   * `/quotes/*` with a segment after it for a field inside each quote.
   */
  readonly ignoreInDiff?: readonly string[];
  /**
   * How long after a good round of this source starts the next one does; the
   * publisher's interval (`DATA_FEED_INTERVAL_SECONDS`) when absent. 60 s or
   * more. For the adapter to set from its config: a plugin that fixed it
   * would take the env's control away.
   */
  readonly intervalMs?: number;
  items(context: FetchContext): AsyncIterable<DataItem[]>;
}
