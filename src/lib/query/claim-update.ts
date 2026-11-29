import { quoteIdentifier } from '../sql-identifiers.js';
import { SqlResultColumns } from '../sql-results.js';
import { SqlAliases, type SqlTableReference } from './aliases.js';

interface ClaimUpdate {
  table: SqlTableReference;
  lockTarget: string;
  identityColumn: string;
  where: string;
  orderBy: readonly string[];
  limitPlaceholder: string;
  skipLocked: boolean;
  assignments: readonly string[];
  returning: SqlResultColumns;
}

export function buildClaimUpdate({
  table,
  lockTarget,
  identityColumn,
  where,
  orderBy,
  limitPlaceholder,
  skipLocked,
  assignments,
  returning,
}: ClaimUpdate): string {
  const aliases = new SqlAliases([table.sql]);
  const claim = aliases.allocate('__rev_dal_claim');
  const updated = aliases.allocate('__rev_dal_updated');
  const sortColumns = new SqlResultColumns(Object.keys(returning.expressions));
  const returnSql = returning.sql;
  const returningOrder = returnSql.length
    ? orderBy.map(order => {
        const directionStart = order.lastIndexOf(' ');
        const alias = sortColumns.add(order.slice(0, directionStart));
        return `${quoteIdentifier(alias)}${order.slice(directionStart)}`;
      })
    : [];
  // Locking reads can return a newer tuple version than the UPDATE can see
  // in its initial scan. Match the two versions by the model's stable key.
  const identity = table.qualify(identityColumn);
  const candidates =
    `SELECT ${[`${identity} AS row_id`, ...sortColumns.sql].join(', ')} FROM ${table.sql} WHERE ${where}` +
    ` ORDER BY ${orderBy.join(', ')} LIMIT ${limitPlaceholder} FOR UPDATE OF ${lockTarget}` +
    (skipLocked ? ' SKIP LOCKED' : '');
  const update =
    `UPDATE ${table.sql} SET ${assignments.join(', ')} FROM ${claim}` +
    ` WHERE ${identity} = ${claim}.row_id`;
  const withCandidates = `WITH ${claim} AS (${candidates})`;
  if (!returnSql.length) return `${withCandidates} ${update}`;

  const sortFields = Object.keys(sortColumns.expressions).map(alias => {
    const quoted = quoteIdentifier(alias);
    return `${claim}.${quoted} AS ${quoted}`;
  });
  // UPDATE RETURNING does not guarantee order. Sort by the selected values
  // from before the write, including when an assignment changes a sort field.
  return (
    `${withCandidates}, ${updated} AS (${update} RETURNING ${[...returnSql, ...sortFields].join(', ')})` +
    ` SELECT * FROM ${updated} ORDER BY ${returningOrder.join(', ')}`
  );
}
