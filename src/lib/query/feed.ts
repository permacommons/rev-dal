import type { CompositeFeedCursor, JsonObject, ModelInstance } from '../model-types.js';
import type { QueryBuilder } from '../query-builder.js';
import { SqlResultColumns } from '../sql-results.js';
import type { SortDirection } from './options.js';

export async function runCompositeFeed<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string,
>(
  builder: QueryBuilder<TData, TVirtual, TInstance, TRelations>,
  cursorField: string,
  tieBreaker: string,
  direction: SortDirection,
  limit: number,
  cursor?: CompositeFeedCursor
) {
  if (cursorField === tieBreaker) throw new TypeError('The tie-breaker must be a different field.');
  if (builder._offset !== null)
    throw new TypeError('Composite cursor pagination cannot use offset().');
  if (builder._joins.length) {
    throw new TypeError(
      'Composite cursor pagination cannot use inline joins; use whereExists() to filter roots and batch joins to load relations.'
    );
  }
  const snapshot = Object.assign(
    Object.create(Object.getPrototypeOf(builder)),
    builder
  ) as typeof builder;
  snapshot._where = [...builder._where];
  const table = builder._rootTableReference();
  const timestamp = table.qualify(builder._readableColumn(cursorField, 'chronologicalFeed'));
  const tie = table.qualify(builder._readableColumn(tieBreaker, 'chronologicalFeed'));
  // Inspect the database type: a model's string/number declaration cannot
  // establish whether PostgreSQL's text output preserves the cursor boundary.
  // toSQL() skips this check, since it does not query the database.
  if (!builder._capture) {
    const description = await builder._query(`SELECT ${tie} FROM ${table.sql} LIMIT 0`);
    const typeId = description.fields[0]?.dataTypeID;
    // bool, int8, int2, int4, text, bpchar, varchar, numeric, uuid.
    const exactTextTypes = new Set([16, 20, 21, 23, 25, 1042, 1043, 1700, 2950]);
    if (!exactTextTypes.has(typeId)) {
      throw new TypeError(
        'Composite tie-breaker has an unsupported database type; use text, UUID, integer, numeric, or boolean.'
      );
    }
  }

  snapshot._where.push({ type: 'raw', sql: `${timestamp} IS NOT NULL AND ${tie} IS NOT NULL` });
  if (cursor != null) {
    if (typeof cursor.timestamp !== 'string' || typeof cursor.tieBreaker !== 'string') {
      throw new TypeError('A composite cursor requires timestamp and tieBreaker strings.');
    }
    snapshot._where.push({
      type: 'tuple',
      columns: [timestamp, tie],
      operator: direction === 'ASC' ? '>' : '<',
      values: [cursor.timestamp, cursor.tieBreaker],
    });
  }
  snapshot._orderBy = [`${timestamp} ${direction}`, `${tie} ${direction}`];
  snapshot.limit(limit + 1);
  const results = new SqlResultColumns(
    builder.modelClass.getColumnNames(builder._includeSensitive)
  );
  const timestampAlias = results.add(`to_json(${timestamp}) #>> '{}'`);
  const tieAlias = results.add(`${tie}::text`);
  const { rows, metadata } = await snapshot._runRows(results.expressions);
  const hasMore = rows.length > limit;
  const last = metadata[Math.min(rows.length, limit) - 1];
  const lastCursor = last
    ? { timestamp: String(last[timestampAlias]), tieBreaker: String(last[tieAlias]) }
    : undefined;
  return {
    rows: hasMore ? rows.slice(0, limit) : rows,
    hasMore,
    nextCursor: hasMore ? lastCursor : undefined,
    lastCursor,
  };
}
