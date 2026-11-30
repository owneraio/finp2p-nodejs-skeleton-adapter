/** JSON with every object's keys sorted: equal for equal data whatever order it was built in, as Postgres compares jsonb. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
    return sorted;
  });
}

/** Splits a JSON Pointer (`/a/b`, with `~1` for `/` and `~0` for `~`) into its segments. */
const segments = (pointer: string): string[] => {
  if (!pointer.startsWith('/')) throw new Error(`data feed: '${pointer}' is not a JSON Pointer (it starts with /)`);
  return pointer.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
};

function remove(value: unknown, path: string[]): unknown {
  if (!path.length || value === null || typeof value !== 'object') return value;
  const [head, ...rest] = path;
  if (Array.isArray(value)) {
    if (head !== '*') return value;
    return value.map((v) => remove(v, rest));
  }
  const object = value as Record<string, unknown>;
  const keys = head === '*' ? Object.keys(object) : Object.keys(object).filter((k) => k === head);
  if (!keys.length) return value;
  const out = { ...object };
  for (const k of keys) {
    if (rest.length) out[k] = remove(object[k], rest);
    else delete out[k];
  }
  return out;
}

/** The data with these paths left out: what is compared between rounds. Throws on a path that is not a JSON Pointer. */
export function withoutPaths(data: Record<string, unknown>, pointers: readonly string[] = []): Record<string, unknown> {
  return pointers.reduce((d, p) => remove(d, segments(p)) as Record<string, unknown>, data);
}
