import { createOperators, isOperatorToken } from '../filter-operator.js';
import type Model from '../model.js';
import { resolveModelLookupName } from '../model-registry.js';
import type {
  JsonObject,
  ModelConstructor,
  ModelInstance,
  RevisionFieldMap,
} from '../model-types.js';
import type { CorrelatedQueryOptions, JoinApplyBuilder, QueryBuilder } from '../query-builder.js';
import { debug } from '../runtime.js';
import {
  columnReference,
  effectivePostgresIdentifier,
  isConfiguredIdentifier,
  quoteIdentifier,
} from '../sql-identifiers.js';
import { SqlResultColumns } from '../sql-results.js';
import { ArrayType } from '../type.js';
import { SqlAliases, sqlTableReference } from './aliases.js';
import type { ComplexJoinSpec, RelationJoinInfo } from './join-planning.js';
import { getRelationExpressionField, joinTargetKeyField } from './join-planning.js';
import type { SortDirection } from './options.js';
import { assertRowCount, normalizeSortDirection } from './options.js';

export type CorrelationFields<Data> = Extract<keyof Data, string>;
export type CorrelationField<Data> =
  | CorrelationFields<Data>
  | {
      coalesce: readonly [
        CorrelationFields<Data>,
        CorrelationFields<Data>,
        ...CorrelationFields<Data>[],
      ];
    };

export type FilterSemantics = 'batch' | 'correlated';

/**
 * What an `_apply` callback asked for, recorded by running it against
 * {@link recordJoinApply}'s builder.
 */
export interface JoinApplySpec {
  filters: Array<{ field: string; value: unknown }>;
  without: string[];
  order: Array<{ field: string; direction: SortDirection }>;
  limit: number | null;
  limitStrategy: 'window' | 'lateral';
  includeStale: boolean;
  includeDeleted: boolean;
  revisionFilters: Array<{ field: string; value: unknown }>;
  correlations: CorrelationSpec[];
}

export type CorrelationSpec = {
  model: { tableName: string };
  options: CorrelatedQueryOptions<JsonObject, JsonObject>;
};

export const correlationOperators = [
  '=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  'IS NOT DISTINCT FROM',
] as const;

/**
 * Whether a value can be compared with `=` (or `= ANY` for arrays) in a
 * batch-join filter.
 */
function isJoinFilterValue(value: unknown): boolean {
  if (value === null || value instanceof Date) return true;
  if (Array.isArray(value)) return value.every(item => item === null || isJoinFilterValue(item));
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }
  return ['string', 'number', 'boolean', 'bigint'].includes(typeof value);
}

/**
 * Run an `_apply` callback against a builder that records each call, so the
 * batch query can be built from the actual arguments (including variables
 * the callback closes over).
 *
 * @param applyFn The `_apply` callback from a join specification
 * @returns The recorded specification, or null when there is no callback
 */
function recordJoinApply(
  applyFn: unknown,
  schema?: Record<string, { validate(value: unknown, fieldName?: string): unknown }>
): JoinApplySpec | null {
  if (typeof applyFn !== 'function') {
    return null;
  }

  const spec: JoinApplySpec = {
    filters: [],
    revisionFilters: [],
    without: [],
    order: [],
    limit: null,
    limitStrategy: 'window',
    includeStale: false,
    includeDeleted: false,
    correlations: [],
  };

  const recordFilters = (
    literal: Record<string, unknown>,
    destination: JoinApplySpec['filters']
  ) => {
    if (!literal || typeof literal !== 'object' || Array.isArray(literal)) {
      throw new TypeError('_apply filterWhere() expects an object of field values.');
    }
    for (const [field, value] of Object.entries(literal)) {
      if (value === undefined) continue;
      if (!isJoinFilterValue(value) && !isOperatorToken(value)) {
        throw new TypeError(
          `_apply filterWhere() supports plain values, null and arrays; '${field}' has an ` +
            'unsupported value.'
        );
      }
      if (
        schema &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        !isOperatorToken(value)
      ) {
        try {
          const definition = schema[field];
          if (!definition) throw new TypeError('Unknown batch filter field.');
          definition.validate(value, field);
        } catch {
          throw new TypeError(
            `_apply filterWhere() has an object value incompatible with '${field}'.`
          );
        }
      }
      destination.push({ field, value });
    }
  };

  const addFilter: JoinApplyBuilder['filterWhere'] = literal => {
    recordFilters(literal, spec.filters);
    return builder;
  };

  const builder: JoinApplyBuilder = {
    ops: createOperators<JsonObject & RevisionFieldMap>(),
    filterWhere: addFilter,
    filter: addFilter,
    revisionData(literal) {
      recordFilters(literal, spec.revisionFilters);
      return this;
    },
    includeStale() {
      spec.includeStale = true;
      return this;
    },
    includeDeleted() {
      spec.includeDeleted = true;
      return this;
    },
    whereExists(model, options) {
      spec.correlations.push({
        model,
        options: options as CorrelatedQueryOptions<JsonObject, JsonObject>,
      });
      return this;
    },
    without(fields) {
      spec.without.push(...(Array.isArray(fields) ? fields : [fields]));
      return builder;
    },
    limit(count, { strategy = 'window' } = {}) {
      if (strategy !== 'window' && strategy !== 'lateral') {
        throw new TypeError('Batch limit strategy must be window or lateral.');
      }
      spec.limit = assertRowCount(count, 'LIMIT');
      spec.limitStrategy = strategy;
      return builder;
    },
    orderBy(field, direction = 'ASC') {
      spec.order.push({ field, direction: normalizeSortDirection(direction) });
      return builder;
    },
    asc(field) {
      return builder.orderBy(field, 'ASC');
    },
    desc(field) {
      return builder.orderBy(field, 'DESC');
    },
  };

  (applyFn as (qb: JoinApplyBuilder) => unknown)(builder);
  return spec;
}

/**
 * Process a complex join by executing separate queries
 * @param mainRows - Main query results
 * @param relationName - Name of the relation
 * @param joinSpec - Join specification
 * @private
 */
export async function processComplexJoin(
  builder: Pick<
    QueryBuilder,
    | 'tableName'
    | '_extractJoinSourceValues'
    | '_assignJoinResults'
    | '_getRelatedModel'
    | '_query'
    | '_buildComplexJoinQuery'
    | '_groupRelatedRows'
  >,
  mainRows: Array<Record<string, unknown>>,
  relationName: string,
  joinSpec: ComplexJoinSpec
): Promise<void> {
  if (!Array.isArray(mainRows) || mainRows.length === 0) {
    return;
  }

  const { joinInfo } = joinSpec;
  if (!joinInfo) {
    debug.db(
      `Warning: Missing join metadata for relation '${relationName}' on '${builder.tableName}'`
    );
    return;
  }

  const sourceValues = builder._extractJoinSourceValues(mainRows, joinInfo.sourceColumn);
  if (sourceValues.length === 0) {
    builder._assignJoinResults(mainRows, relationName, joinInfo, new Map());
    return;
  }

  const relatedModel = builder._getRelatedModel(relationName, joinInfo);
  const spec = recordJoinApply(joinSpec._apply, relatedModel?.schema);
  // A wildcard fallback needs PostgreSQL's actual result names before metadata
  // aliases can be reserved. Registered models normally supply these names.
  const wildcardColumns = !relatedModel?.getSafeColumnNames().length
    ? (await builder._query(`SELECT * FROM ${joinInfo.table} LIMIT 0`)).fields.map(field =>
        quoteIdentifier(field.name)
      )
    : [];

  const { query, params, joinSourceAlias, joinRankAlias, omitAfterQuery, readFields } =
    builder._buildComplexJoinQuery(
      relationName,
      joinInfo,
      sourceValues,
      spec,
      wildcardColumns,
      joinSpec.fields
    );

  const relatedResult = await builder._query(query, params);
  const groupedRows = builder._groupRelatedRows(
    relatedResult.rows,
    joinSourceAlias,
    joinRankAlias,
    omitAfterQuery
  );
  builder._assignJoinResults(
    mainRows,
    relationName,
    joinInfo,
    groupedRows,
    readFields && (row => Object.freeze(readFields(row)))
  );
}

export function extractJoinSourceValues(
  builder: Pick<QueryBuilder, '_getRowValue'>,
  mainRows: Array<Record<string, unknown>>,
  sourceColumn: string | undefined
) {
  if (!sourceColumn) {
    return [];
  }

  const values: unknown[] = [];
  const seen = new Set<string>();
  for (const row of mainRows) {
    const value = builder._getRowValue(row, sourceColumn);
    if (value === undefined || value === null) {
      continue;
    }

    const key = value instanceof Date ? String(value.getTime()) : `${value}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    values.push(value);
  }

  return values;
}

/**
 * Resolve a field named in an `_apply` callback to a column of the related
 * table, using the related model's field mappings when available.
 * @private
 */
export function resolveJoinColumn(
  builder: Pick<QueryBuilder, '_normalizeColumnName'>,
  relatedModel: {
    _getDbFieldName?: (field: string) => string;
    schema?: Record<string, { isVirtual?: boolean }>;
  } | null,
  relationName: string,
  field: string
): string {
  const mapped = relatedModel?._getDbFieldName?.(field) ?? field;
  const schema = relatedModel?.schema;
  const persisted = schema && Object.hasOwn(schema, field) && !schema[field].isVirtual;
  const column = persisted || mapped !== field ? mapped : builder._normalizeColumnName(field);
  if (typeof column !== 'string' || !isConfiguredIdentifier(column)) {
    throw new Error(`Invalid field '${String(field)}' in _apply for relation '${relationName}'.`);
  }
  return column;
}

export function batchRevisionGuards(
  alias: string,
  revisioned: boolean,
  options: { includeStale?: boolean; includeDeleted?: boolean }
): string[] {
  if (!revisioned) return [];
  const guards: string[] = [];
  if (!options.includeStale) guards.push(`${alias}._old_rev_of IS NULL`);
  if (!options.includeDeleted) guards.push(`${alias}._rev_deleted IS NOT TRUE`);
  return guards;
}

export function batchFilterSql(
  builder: QueryBuilder,
  entries: Array<{ field: string; value: unknown }>,
  alias: string,
  resolve: (field: string) => string,
  params: unknown[],
  semantics: FilterSemantics,
  arrayColumns?: ReadonlySet<string>
): string[] {
  const getNextPlaceholder = () => `$${params.length + 1}`;
  return entries.flatMap(({ field, value }) => {
    if (value === undefined) return [];
    const column = resolve(field);
    const reference = columnReference(
      column,
      semantics === 'batch' ? 'configured-sql' : 'configured-identifier',
      alias
    );
    if (isOperatorToken(value)) {
      const predicate = value.build({
        builder,
        field: reference,
        mutate: false,
      });
      const sql = builder._renderPredicate(predicate, {
        qualifyColumns: true,
        defaultTable: alias,
        getNextPlaceholder,
        params,
      });
      return sql ? [sql] : [];
    }
    if (semantics === 'batch' && column === '_rev_deleted' && value === false) {
      return [`${reference} IS NOT TRUE`];
    }
    if (value === null) return [`${reference} IS NULL`];
    const placeholder = getNextPlaceholder();
    params.push(value);
    return [
      semantics === 'batch' &&
      Array.isArray(value) &&
      !arrayColumns?.has(effectivePostgresIdentifier(column))
        ? `${reference} = ANY(${placeholder})`
        : `${reference} = ${placeholder}`,
    ];
  });
}

export function correlationColumn(
  model: NonNullable<ReturnType<QueryBuilder['_getRelatedModel']>>,
  field: string
): string {
  if (!Object.hasOwn(model.schema, field) || model.schema[field].isVirtual) {
    throw new TypeError(
      `Correlation requires a persisted field on '${model.tableName}'; received '${field}'.`
    );
  }
  return model._getDbFieldName(field);
}

export function correlationExpression(
  builder: Pick<QueryBuilder, '_correlationColumn'>,
  model: NonNullable<ReturnType<QueryBuilder['_getRelatedModel']>>,
  alias: string,
  field: CorrelationField<JsonObject>
): string {
  const column = (name: string) =>
    columnReference(builder._correlationColumn(model, name), 'configured-identifier', alias);
  if (typeof field === 'string') return column(field);
  if (!field || !Array.isArray(field.coalesce) || field.coalesce.length < 2) {
    throw new TypeError('Correlation coalesce requires at least two field names.');
  }
  return `COALESCE(${field.coalesce.map(column).join(', ')})`;
}

export function existenceSql(
  builder: Pick<
    QueryBuilder,
    '_getModelRegistry' | '_correlationColumn' | '_correlationExpression' | '_batchFilterSql'
  >,
  correlation: CorrelationSpec,
  outerModel: ReturnType<QueryBuilder['_getRelatedModel']>,
  outerAlias: string,
  index: number,
  params: unknown[]
): string {
  const { model, options } = correlation;
  const innerModel = builder._getModelRegistry()?.get(resolveModelLookupName(model));
  if (!outerModel || !innerModel)
    throw new TypeError('Correlated queries require registered models.');
  if (!Array.isArray(options.correlate) || options.correlate.length === 0) {
    throw new TypeError('Correlated queries require at least one field comparison.');
  }
  const innerAlias = new SqlAliases([outerAlias]).allocate(`_correlated_${index}`);
  const resolve = (field: string) => builder._correlationColumn(innerModel, field);
  const clauses = options.correlate.map(([inner, operator, outer]) => {
    if (!correlationOperators.includes(operator))
      throw new TypeError('Invalid correlation operator.');
    return [
      builder._correlationExpression(innerModel, innerAlias, inner),
      operator,
      builder._correlationExpression(outerModel, outerAlias, outer),
    ].join(' ');
  });
  const revisioned = Object.hasOwn(innerModel.schema, '_revID');
  if (!revisioned && options.revisionData)
    throw new TypeError('revisionData() requires revision tracking.');
  if (revisioned) {
    if (!options.includeStale) clauses.push(`${innerAlias}._old_rev_of IS NULL`);
    if (!options.includeDeleted) clauses.push(`${innerAlias}._rev_deleted = false`);
  }
  const filters = [
    ...Object.entries(options.filterWhere ?? {}),
    ...Object.entries(options.revisionData ?? {}),
  ];
  clauses.push(
    ...builder._batchFilterSql(
      filters.map(([field, value]) => ({ field, value })),
      innerAlias,
      resolve,
      params,
      'correlated'
    )
  );
  const table = sqlTableReference(innerModel.tableName);
  return `${options.not ? 'NOT ' : ''}EXISTS (SELECT 1 FROM ${table.sql} ${innerAlias} WHERE ${clauses.join(' AND ')})`;
}

/**
 * Build the batch query that loads a relation for a set of parent rows.
 *
 * Selects the related model's safe (non-sensitive) columns, applies the
 * recorded `_apply` filters/order as parameters, and limits per parent with
 * a window function.
 * @private
 */
export function buildComplexJoinQuery(
  builder: Pick<
    QueryBuilder,
    | '_getRelatedModel'
    | '_resolveJoinColumn'
    | '_batchRevisionGuards'
    | '_batchFilterSql'
    | '_existenceSql'
  >,
  relationName: string,
  joinInfo: RelationJoinInfo,
  sourceValues: unknown[],
  spec: JoinApplySpec | null = null,
  wildcardColumns: string[] = [],
  fields?: readonly string[]
) {
  const params: unknown[] = [sourceValues];
  const nextParam = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  const targetAlias = '_join_target';
  const throughAlias = '_join_through';
  const relatedModel = builder._getRelatedModel(relationName, joinInfo);
  const resolve = (field: string) => builder._resolveJoinColumn(relatedModel, relationName, field);

  // Columns: the related model's safe columns minus `without`; fall back to
  // all columns (and omit after the query) when no model is registered.
  const safeColumns =
    typeof relatedModel?.getSafeColumnNames === 'function' ? relatedModel.getSafeColumnNames() : [];
  let selectList: string[];
  let omitAfterQuery: string[] = [];
  const metadata = new SqlResultColumns([...safeColumns, ...wildcardColumns]);
  let readFields: ((row: Record<string, unknown>) => Record<string, unknown>) | undefined;
  if (fields) {
    // Validated by addComplexJoin(); the target key is always loaded.
    if (!relatedModel)
      throw new TypeError(`Related model not found for relation '${relationName}'.`);
    if (spec?.without.length) {
      throw new TypeError(
        `getJoin() fields for '${relationName}' cannot be combined with without().`
      );
    }
    const key = joinTargetKeyField(relatedModel, joinInfo.targetColumn);
    readFields = metadata.select([...(key ? [key] : []), ...fields], field => {
      const expression = Object.hasOwn(relatedModel.schema, field)
        ? undefined
        : getRelationExpressionField(relatedModel, field);
      return expression
        ? expression.render(targetAlias)
        : columnReference(
            relatedModel._getDbFieldName(field),
            'configured-identifier',
            targetAlias
          );
    });
    selectList = [];
  } else if (safeColumns.length > 0) {
    const omitted = new Set((spec?.without ?? []).map(resolve));
    selectList = safeColumns
      .filter(column => !omitted.has(column))
      .map(column => columnReference(column, 'configured-sql', targetAlias));
  } else {
    selectList = [`${targetAlias}.*`];
    omitAfterQuery = spec?.without ?? [];
  }

  const isThrough = joinInfo.type === 'through';
  const sourceExpr = isThrough
    ? `${throughAlias}.${joinInfo.joinTableSourceColumn}`
    : `${targetAlias}.${joinInfo.targetColumn}`;

  let from = `FROM ${joinInfo.table} ${targetAlias}`;
  if (isThrough) {
    from += ` JOIN ${joinInfo.joinTable} ${throughAlias} ON ${throughAlias}.${joinInfo.joinTableTargetColumn} = ${targetAlias}.${joinInfo.targetColumn}`;
  }

  const whereClauses = builder._batchRevisionGuards(targetAlias, joinInfo.hasRevisions, spec ?? {});
  if (spec) {
    if (spec.revisionFilters.length && !joinInfo.hasRevisions) {
      throw new TypeError('revisionData() requires a revisioned relation.');
    }
    const filters = [...spec.filters, ...spec.revisionFilters];
    const arrayColumns = new Set<string>();
    if (relatedModel && filters.some(({ value }) => Array.isArray(value))) {
      for (const [field, definition] of Object.entries(relatedModel.schema)) {
        if (definition instanceof ArrayType) {
          arrayColumns.add(effectivePostgresIdentifier(relatedModel._getDbFieldName(field)));
        }
      }
    }
    whereClauses.push(
      ...builder._batchFilterSql(filters, targetAlias, resolve, params, 'batch', arrayColumns)
    );
    for (const [index, correlation] of spec.correlations.entries()) {
      whereClauses.push(
        builder._existenceSql(correlation, relatedModel, targetAlias, index, params)
      );
    }
  }

  const orderSql = (spec?.order ?? [])
    .map(({ field, direction }) => `${targetAlias}.${resolve(field)} ${direction}`)
    .join(', ');

  const joinSourceAlias = metadata.add(sourceExpr);
  let joinRankAlias: string | undefined;
  const columns = [...selectList, ...metadata.sql];
  const order = orderSql ? ` ORDER BY ${orderSql}` : '';
  const where = (sourceFilter: string) => ` WHERE ${[sourceFilter, ...whereClauses].join(' AND ')}`;
  let query: string;

  if (spec?.limit != null && spec.limitStrategy === 'lateral') {
    // The empty array supplies the source column's PostgreSQL type without reading any rows.
    const sources = `unnest(COALESCE($1, ARRAY(SELECT ${sourceExpr} ${from} WHERE FALSE)))`;
    joinRankAlias = metadata.add(`ROW_NUMBER() OVER (${order.trimStart()})`);
    const rank = `${metadata.expressions[joinRankAlias]} AS ${quoteIdentifier(joinRankAlias)}`;
    query =
      `SELECT _batch.* FROM ${sources} WITH ORDINALITY AS _parents(source, ordinal) ` +
      `CROSS JOIN LATERAL (SELECT ${[...columns, rank].join(', ')} ${from}` +
      `${where(`${sourceExpr} = _parents.source`)}${order} LIMIT ${nextParam(spec.limit)}) AS _batch ` +
      `ORDER BY _parents.ordinal, _batch.${joinRankAlias}`;
  } else if (spec?.limit != null) {
    joinRankAlias = metadata.add(`ROW_NUMBER() OVER (PARTITION BY ${sourceExpr}${order})`);
    const rank = `${metadata.expressions[joinRankAlias]} AS ${quoteIdentifier(joinRankAlias)}`;
    query =
      `SELECT * FROM (SELECT ${[...columns, rank].join(', ')} ${from}` +
      `${where(`${sourceExpr} = ANY($1)`)}) AS _join_ranked ` +
      `WHERE ${joinRankAlias} <= ${nextParam(spec.limit)} ORDER BY ${joinRankAlias}`;
  } else {
    query = `SELECT ${columns.join(', ')} ${from}${where(`${sourceExpr} = ANY($1)`)}${order}`;
  }

  return { query, params, joinSourceAlias, joinRankAlias, omitAfterQuery, readFields };
}

export function groupRelatedRows(
  rows: Array<Record<string, unknown>>,
  joinSourceAlias: string,
  joinRankAlias?: string,
  omitFields: readonly string[] = []
) {
  const grouped = new Map<unknown, Record<string, unknown>[]>();
  if (!Array.isArray(rows)) {
    return grouped;
  }

  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      !Object.prototype.hasOwnProperty.call(row, joinSourceAlias)
    ) {
      continue;
    }

    const key = row[joinSourceAlias];
    if (key === undefined || key === null) {
      continue;
    }

    const cloned = { ...row };
    delete cloned[joinSourceAlias];
    if (joinRankAlias) delete cloned[joinRankAlias];
    for (const field of omitFields) {
      if (field) delete cloned[field];
    }

    const existing = grouped.get(key) || [];
    existing.push(cloned);
    grouped.set(key, existing);
  }

  return grouped;
}

export function assignJoinResults(
  builder: Pick<QueryBuilder, '_getRelatedModel' | '_getRowValue'>,
  mainRows: Array<Record<string, unknown>>,
  relationName: string,
  joinInfo: RelationJoinInfo,
  groupedRows: Map<unknown, Record<string, unknown>[]>,
  materialize?: (row: Record<string, unknown>) => unknown
) {
  const RelatedModel = builder._getRelatedModel(relationName, joinInfo);
  const toResult =
    materialize ?? ((row: Record<string, unknown>) => instantiateRelated(RelatedModel, row));
  const expectsArray = joinInfo.isArray !== false && joinInfo.cardinality !== 'one';
  const sourceColumn = joinInfo.sourceColumn || 'id';

  for (const mainRow of mainRows) {
    const joinKey = builder._getRowValue(mainRow, sourceColumn);
    const related = joinKey === undefined || joinKey === null ? [] : groupedRows.get(joinKey) || [];

    if (expectsArray) {
      mainRow[relationName] = related.map(toResult);
    } else {
      const match = related[0] || null;
      mainRow[relationName] = match ? toResult(match) : null;
    }
  }
}

export function instantiateRelated(
  RelatedModel: (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null,
  data: Record<string, unknown>
): ModelInstance | Record<string, unknown> {
  if (!RelatedModel) {
    return data;
  }

  const runtime = RelatedModel as QueryBuilder['modelClass'] & {
    _createInstance?: (row: JsonObject) => ModelInstance;
  };
  if (typeof runtime._createInstance === 'function') {
    return runtime._createInstance(data);
  }

  return new RelatedModel(data) as ModelInstance;
}

export function getRowValue(
  row: Record<string, unknown> | ModelInstance,
  column: string | undefined
) {
  if (!row || !column) {
    return undefined;
  }

  if (typeof row.getValue === 'function') {
    return row.getValue(column);
  }

  return row[column];
}
