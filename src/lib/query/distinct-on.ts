import { configuredIdentifierParts, postgresIdentifierParts } from '../sql-identifiers.js';

function orderExpressionKey(expression: string): string {
  const identifiers = configuredIdentifierParts(expression);
  return identifiers ? JSON.stringify(postgresIdentifierParts(identifiers.join('.'))) : expression;
}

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
    order.slice(0, keys.length).map(item => orderExpressionKey(item.replace(/ (ASC|DESC)$/, '')))
  );
  if (keys.some(key => !leading.has(orderExpressionKey(key)))) {
    throw new TypeError('ORDER BY must begin with the DISTINCT ON fields.');
  }
  return `DISTINCT ON (${keys.join(', ')}) `;
}
