import type { DataAccessLayer } from '../model-types.js';
import { effectivePostgresIdentifier } from '../sql-identifiers.js';
import type { SqlResultColumns } from '../sql-results.js';
import type { QueryExecutor } from '../transaction.js';
import { SqlAliases, type SqlTableReference } from './aliases.js';

// A single-column, non-partial, immediately enforced unique index on a NOT
// NULL column. Deferrable constraints are excluded: they permit duplicates
// within a transaction, so a claim could not rely on them.
const stableKeySql = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
  WHERE i.indrelid = to_regclass($1) AND i.indisunique AND i.indimmediate AND i.indisvalid
    AND i.indnkeyatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL
    AND a.attname = $2 AND a.attnotnull AND NOT a.attisdropped
) AS stable`;

const verifiedKeys = new WeakMap<object, Set<string>>();

/**
 * Verify that a claim's identity column is a non-null, database-enforced
 * unique key. Confirmed keys are cached per DAL.
 */
export async function assertClaimKey(
  dal: DataAccessLayer,
  tableName: string,
  column: string,
  transaction?: QueryExecutor
): Promise<void> {
  const attribute = effectivePostgresIdentifier(column);
  const cacheKey = JSON.stringify([tableName, attribute]);
  if (verifiedKeys.get(dal)?.has(cacheKey)) return;
  const result = await dal.query<{ stable: boolean }>(
    stableKeySql,
    [tableName, attribute],
    transaction
  );
  if (!result.rows[0]?.stable) {
    throw new TypeError(
      `Limited filtered updates require '${tableName}.${attribute}' to be NOT NULL with a ` +
        'single-column, non-partial, non-deferrable unique constraint or primary key.'
    );
  }
  let keys = verifiedKeys.get(dal);
  if (!keys) verifiedKeys.set(dal, (keys = new Set()));
  keys.add(cacheKey);
}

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
