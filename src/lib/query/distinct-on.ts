export function buildDistinctOn(
  keys: readonly string[],
  order: readonly string[],
  { grouped, locked }: { grouped: boolean; locked: boolean }
): string {
  if (!keys.length) return '';
  if (grouped || locked) {
    throw new TypeError('DISTINCT ON cannot be combined with grouping or row locks.');
  }
  const leading = new Set(
    order.slice(0, keys.length).map(item => item.replace(/ (ASC|DESC)$/, ''))
  );
  if (keys.some(key => !leading.has(key))) {
    throw new TypeError('ORDER BY must begin with the DISTINCT ON fields.');
  }
  return `DISTINCT ON (${keys.join(', ')}) `;
}
