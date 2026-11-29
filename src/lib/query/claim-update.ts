import type { SqlResultColumns } from '../sql-results.js';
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
  const aliases = new SqlAliases([table.sql, ...Object.keys(returning.expressions)]);
  const claim = aliases.allocate('__rev_dal_claim');
  const updated = aliases.allocate('__rev_dal_updated');
  const returnSql = returning.sql;

  // Match tuple versions by the model's stable key, even if a locking read
  // returns a newer version than the UPDATE sees in its initial scan.
  const identity = table.qualify(identityColumn);
  const locked =
    `SELECT ${identity} AS row_id FROM ${table.sql} WHERE ${where}` +
    ` ORDER BY ${orderBy.join(', ')} LIMIT ${limitPlaceholder} FOR UPDATE OF ${lockTarget}` +
    (skipLocked ? ' SKIP LOCKED' : '');
  const update =
    `UPDATE ${table.sql} SET ${assignments.join(', ')} FROM ${claim}` +
    ` WHERE ${identity} = ${claim}.row_id`;
  if (!returnSql.length) return `WITH ${claim} AS (${locked}) ${update}`;

  // Number the locking query's output as it is consumed. This outer window
  // introduces no sort, so refreshed sort keys cannot change the selection order.
  const candidates = aliases.allocate('__rev_dal_locked');
  const ordinal = aliases.allocate('__rev_dal_selection_order');
  return (
    `WITH ${claim} AS (SELECT row_id, row_number() OVER () AS ${ordinal} FROM (${locked}) AS ${candidates}), ` +
    `${updated} AS (${update} RETURNING ${[...returnSql, `${claim}.${ordinal}`].join(', ')})` +
    ` SELECT * FROM ${updated} ORDER BY ${ordinal}`
  );
}
