/** A filter as a raw string ("scale=640:-2") or a structured spec. */
export type FilterSpec =
  | string
  | {
      /** Filter name, e.g. "scale". */
      filter: string;
      /** Positional (`[640, -2]`, `"640:-2"`) or named (`{ w: 640, h: -2 }`) options. */
      options?: string | number | ReadonlyArray<string | number> | Record<string, string | number>;
      /** Input pad labels, with or without brackets. */
      inputs?: string | readonly string[];
      /** Output pad labels, with or without brackets. */
      outputs?: string | readonly string[];
    };

/** In a complex filtergraph, a nested array is one chain (joined with ","). Chains are joined with ";". */
export type FilterGraphSpec = FilterSpec | ReadonlyArray<FilterSpec | readonly FilterSpec[]>;

function label(name: string): string {
  return /^\[.*\]$/.test(name) ? name : `[${name}]`;
}

function labels(value: string | readonly string[] | undefined): string {
  if (value === undefined) return '';
  return (typeof value === 'string' ? [value] : value).map(label).join('');
}

function escapeValue(value: string | number): string {
  const text = String(value);
  // Characters that would otherwise end the option, the filter, or the chain.
  if (!/[,;[\]]/.test(text) || /^'.*'$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** Turn one filter spec into ffmpeg filter syntax. */
export function stringifyFilter(spec: FilterSpec): string {
  if (typeof spec === 'string') return spec;
  let text = labels(spec.inputs) + spec.filter;
  const options = spec.options;
  if (options !== undefined) {
    if (typeof options === 'string' || typeof options === 'number') {
      text += `=${options}`;
    } else if (Array.isArray(options)) {
      if (options.length) text += `=${(options as Array<string | number>).map(escapeValue).join(':')}`;
    } else {
      const pairs = Object.entries(options as Record<string, string | number>);
      if (pairs.length) text += `=${pairs.map(([k, v]) => `${k}=${escapeValue(v)}`).join(':')}`;
    }
  }
  return text + labels(spec.outputs);
}

/** Turn a complex filtergraph spec into the value for `-filter_complex`. */
export function stringifyFilterGraph(spec: FilterGraphSpec): string {
  if (typeof spec === 'string') return spec;
  if (!Array.isArray(spec)) return stringifyFilter(spec as FilterSpec);
  return (spec as ReadonlyArray<FilterSpec | readonly FilterSpec[]>)
    .map((chain) =>
      Array.isArray(chain)
        ? (chain as readonly FilterSpec[]).map(stringifyFilter).join(',')
        : stringifyFilter(chain as FilterSpec),
    )
    .join(';');
}
