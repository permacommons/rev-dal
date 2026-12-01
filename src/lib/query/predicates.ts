import { ExpressionReference } from '../expression.js';
import type { JsonObject } from '../model-types.js';
import type { QueryBuilder } from '../query-builder.js';
import { columnReference, renderParameterCast } from '../sql-identifiers.js';
import type { CorrelationSpec } from './join-execution.js';

type PredicateValue = unknown;

export interface BasicPredicate extends JsonObject {
  type: 'basic';
  table?: string | null;
  column: string | unknown;
  operator: string;
  value?: PredicateValue;
  valueTransform?: (placeholder: string) => string;
}

export interface GroupPredicate extends JsonObject {
  type: 'group';
  conjunction: 'AND' | 'OR';
  predicates: Predicate[];
}

export interface RawPredicate extends JsonObject {
  type: 'raw';
  sql: string;
  values?: unknown[];
}

interface TuplePredicate extends JsonObject {
  type: 'tuple';
  columns: readonly [string, string];
  operator: '>' | '<';
  values: readonly [string, string];
}

interface ExistsPredicate extends JsonObject {
  type: 'exists';
  correlation: CorrelationSpec;
}

export type Predicate =
  | BasicPredicate
  | GroupPredicate
  | RawPredicate
  | TuplePredicate
  | ExistsPredicate;

export interface PredicateOptions extends JsonObject {
  table?: string | null;
  serializeValue?: (value: unknown) => unknown;
  cast?: string;
  valueTransform?: (placeholder: string) => string;
}

/**
 * Create a predicate descriptor without mutating the WHERE clause
 * @param field - Field reference (optionally qualified)
 * @param operator - Comparison operator
 * @param value - Comparison value
 * @param options - Predicate options
 * @param [options.serializeValue] - Serializer for stored value
 * @param [options.cast] - Cast to append to placeholder (e.g., 'jsonb')
 * @param [options.valueTransform] - Custom placeholder transformer
 * @returns {Object} Predicate descriptor
 * @private
 */
export function createPredicate(
  builder: Pick<QueryBuilder, '_splitFieldReference' | '_resolvePredicateColumn'>,
  field: string | number | symbol | ExpressionReference,
  operator: string,
  value: unknown,
  options: PredicateOptions = {}
): BasicPredicate {
  let effectiveOperator = operator;
  if (value === null) {
    if (operator === '=') {
      effectiveOperator = 'IS';
    } else if (operator === '!=') {
      effectiveOperator = 'IS NOT';
    }
  }

  // An expression field renders its own qualified columns.
  const { table: explicitTable, column } =
    field instanceof ExpressionReference
      ? { table: null, column: field }
      : builder._splitFieldReference(field);
  const tableReference =
    field instanceof ExpressionReference ? null : options.table || explicitTable || null;
  const resolvedColumn =
    field instanceof ExpressionReference
      ? field
      : builder._resolvePredicateColumn(tableReference, column);

  const predicate: BasicPredicate = {
    type: 'basic',
    column: resolvedColumn,
    operator: effectiveOperator,
  };

  if (tableReference) {
    predicate.table = tableReference;
  }

  const serializer = typeof options.serializeValue === 'function' ? options.serializeValue : null;
  const storedValue = serializer ? serializer(value) : value;

  if ((operator === 'IS' || operator === 'IS NOT') && storedValue === null) {
    predicate.value = null;
    return predicate;
  }

  if (storedValue !== undefined) {
    predicate.value = storedValue;
    if (typeof options.valueTransform === 'function') {
      predicate.valueTransform = options.valueTransform;
    } else if (options.cast) {
      predicate.valueTransform = placeholder => renderParameterCast(placeholder, options.cast);
    } else {
      predicate.valueTransform = placeholder => placeholder;
    }
  }

  return predicate;
}

export function buildWhereClause(
  builder: Pick<
    QueryBuilder,
    '_where' | '_params' | '_paramIndex' | 'tableName' | '_renderPredicate'
  >,
  { qualifyColumns = false } = {}
): { sql: string; params: unknown[] } {
  if (!Array.isArray(builder._where) || builder._where.length === 0) {
    builder._params = [];
    builder._paramIndex = 1;
    return { sql: '', params: [] };
  }

  const params: unknown[] = [];

  const context = {
    qualifyColumns,
    defaultTable: builder.tableName,
    getNextPlaceholder: () => `$${params.length + 1}`,
    params,
  };

  const fragments: string[] = [];
  for (const predicate of builder._where) {
    const fragment = builder._renderPredicate(predicate, context);
    if (fragment) {
      fragments.push(fragment);
    }
  }

  builder._params = params;
  builder._paramIndex = params.length + 1;

  return {
    sql: fragments.join(' AND '),
    params,
  };
}

export function renderPredicate(
  builder: Pick<
    QueryBuilder,
    | '_renderPredicate'
    | '_getModelRegistry'
    | 'tableName'
    | '_rootTableReference'
    | '_existenceSql'
    | '_renderBasicPredicate'
  >,
  predicate,
  context
) {
  if (!predicate) {
    return '';
  }

  if (predicate.type === 'group') {
    const conjunction = predicate.conjunction || 'AND';
    const inner: string[] = [];
    for (const child of predicate.predicates || []) {
      const rendered = builder._renderPredicate(child, context);
      if (rendered) {
        inner.push(rendered);
      }
    }
    if (inner.length === 0) {
      return '';
    }
    return `(${inner.join(` ${conjunction} `)})`;
  }

  if (predicate.type === 'tuple') {
    const placeholders = predicate.values.map(value => {
      const placeholder = context.getNextPlaceholder();
      context.params.push(value);
      return placeholder;
    });
    return `(${predicate.columns.join(', ')}) ${predicate.operator} (${placeholders.join(', ')})`;
  }

  if (predicate.type === 'exists') {
    const outerModel = builder._getModelRegistry()?.get(builder.tableName) ?? null;
    const outer = builder._rootTableReference().sql;
    return builder._existenceSql(predicate.correlation, outerModel, outer, 0, context.params);
  }

  if (predicate.type === 'raw' && predicate.sql) {
    // Raw predicates may contribute their own parameters
    if (Array.isArray(predicate.values)) {
      for (const value of predicate.values) {
        context.params.push(value);
      }
    }
    return predicate.sql;
  }

  return builder._renderBasicPredicate(predicate, context);
}

export function renderBasicPredicate(
  builder: Pick<QueryBuilder, '_qualifyColumn'>,
  predicate,
  context
) {
  const columnSql = builder._qualifyColumn(predicate, context);
  const { operator } = predicate;

  if ((operator === 'IS' || operator === 'IS NOT') && predicate.value === null) {
    return `${columnSql} ${operator} NULL`;
  }

  // PostgreSQL IS predicates require boolean keywords, not placeholders.
  if ((operator === 'IS' || operator === 'IS NOT') && typeof predicate.value === 'boolean') {
    return `${columnSql} ${operator} ${predicate.value ? 'TRUE' : 'FALSE'}`;
  }

  if (predicate.value === undefined) {
    return `${columnSql} ${operator}`;
  }

  const placeholder = context.getNextPlaceholder();
  context.params.push(predicate.value);

  const transform =
    typeof predicate.valueTransform === 'function' ? predicate.valueTransform : value => value;
  const valueSql = transform(placeholder);

  return `${columnSql} ${operator} ${valueSql}`;
}

export function qualifyColumn(predicate, context) {
  const { column } = predicate;
  if (column instanceof ExpressionReference) {
    return column.render(context.defaultTable);
  }
  if (!column || typeof column !== 'string') {
    return column;
  }

  if (predicate.table) {
    return columnReference(column, 'configured-sql', predicate.table);
  }

  if (!context.qualifyColumns) {
    return column;
  }

  if (column.includes('.') || column.includes('(')) {
    return column;
  }

  return columnReference(column, 'configured-sql', context.defaultTable);
}
