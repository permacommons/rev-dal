import { cloneRowValue } from './clone.js';
import { convertPostgreSQLError } from './errors.js';
import { createOperators, isOperatorToken } from './filter-operator.js';
import type Model from './model.js';
import type { ModelRuntime } from './model.js';
import type {
  CompositeFeedCursor,
  DataAccessLayer,
  DeleteOptions,
  FilteredUpdateOptions,
  FilteredUpdateResult,
  FilterWhereLiteral,
  FilterWhereOperators,
  JsonObject,
  ModelConstructor,
  ModelInstance,
  PersistedModelData,
  ProjectedQuery,
  RevisionFieldMap,
} from './model-types.js';
import { debug } from './runtime.js';
import { assertTransactionClient, type QueryExecutor } from './transaction.js';
import { NumberType } from './type.js';

type PredicateValue = unknown;

type IncrementResult<TRow extends JsonObject> = {
  rowCount: number;
  rows: TRow[];
};

type SortDirection = 'ASC' | 'DESC';

/**
 * Separates relation and column in the aliases of inline-joined columns
 * (`"thing.id"`). Column and relation names are plain identifiers, which can't
 * contain it, so a joined column can never be mistaken for a main-table column.
 */
const JOIN_ALIAS_SEPARATOR = '.';

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Validate a LIMIT/OFFSET value. Anything other than a non-negative safe
 * integer is rejected rather than coerced; callers should parse and clamp
 * untrusted input (e.g. query strings) before passing it in.
 *
 * @param value Candidate row count
 * @param clause Clause name used in the error message
 * @returns The validated count
 */
function assertRowCount(value: unknown, clause: 'LIMIT' | 'OFFSET'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `QueryBuilder ${clause} must be a non-negative integer; received ${JSON.stringify(value) ?? String(value)}.`
    );
  }
  return value;
}

/**
 * Validate and normalize a sort direction. Directions are interpolated into
 * SQL, so only `ASC` and `DESC` (case-insensitive) are accepted.
 *
 * @param direction Candidate sort direction
 * @returns Upper-cased direction
 */
function normalizeSortDirection(direction: unknown): SortDirection {
  if (typeof direction === 'string') {
    const upper = direction.toUpperCase();
    if (upper === 'ASC' || upper === 'DESC') {
      return upper;
    }
  }
  throw new TypeError(
    `QueryBuilder sort direction must be 'ASC' or 'DESC'; received ${JSON.stringify(direction) ?? String(direction)}.`
  );
}

/**
 * Convert a database row with snake_case keys to the model's camelCase schema keys.
 *
 * @param row Database row to normalize
 * @param fieldMappings Camel-to-snake mapping registered on the model
 * @returns Row keyed by camelCase field names
 */
function remapRowToCamelCase<TRow extends JsonObject>(
  row: JsonObject,
  fieldMappings?: Map<string, string>
): TRow {
  if (!(fieldMappings instanceof Map) || fieldMappings.size === 0) {
    return row as TRow;
  }

  const reverseMapping = new Map<string, string>();
  for (const [camel, snake] of fieldMappings.entries()) {
    reverseMapping.set(snake, camel);
  }

  const remapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const camelKey = reverseMapping.get(key) ?? key;
    remapped[camelKey] = value;
  }

  return remapped as unknown as TRow;
}

interface BasicPredicate extends JsonObject {
  type: 'basic';
  table?: string | null;
  column: string | unknown;
  operator: string;
  value?: PredicateValue;
  valueTransform?: (placeholder: string) => string;
}

interface GroupPredicate extends JsonObject {
  type: 'group';
  conjunction: 'AND' | 'OR';
  predicates: Predicate[];
}

interface RawPredicate extends JsonObject {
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

type Predicate = BasicPredicate | GroupPredicate | RawPredicate | TuplePredicate | ExistsPredicate;

interface RelationJoinInfo extends JsonObject {
  type: 'through' | 'direct';
  table: string;
  baseTable: string;
  hasRevisions: boolean;
  condition: string;
  sourceColumn: string;
  targetColumn: string;
  cardinality: 'one' | 'many';
  isArray: boolean;
  targetModelKey?: string;
  joinTable?: string;
  joinTableOn?: string;
  joinTableSourceColumn?: string;
  joinTableTargetColumn?: string;
}

interface ComplexJoinSpec extends JsonObject {
  joinInfo: RelationJoinInfo;
  _apply?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

/**
 * What an `_apply` callback asked for, recorded by running it against
 * {@link recordJoinApply}'s builder.
 */
interface JoinApplySpec {
  filters: Array<{ field: string; value: unknown }>;
  without: string[];
  order: Array<{ field: string; direction: SortDirection }>;
  limit: number | null;
  includeStale: boolean;
  includeDeleted: boolean;
  revisionFilters: Array<{ field: string; value: unknown }>;
  correlations: CorrelationSpec[];
}

type CorrelationSpec = {
  model: { tableName: string };
  options: CorrelatedQueryOptions<JsonObject, JsonObject>;
};

type BatchLiteral<Data extends JsonObject> = {
  [Field in keyof Data]?:
    | FilterWhereLiteral<Data, FilterWhereOperators<Data>>[Field]
    | readonly NonNullable<Data[Field]>[]
    | null;
};

const correlationOperators = ['=', '<>', '<', '<=', '>', '>=', 'IS NOT DISTINCT FROM'] as const;
type CorrelationOperator = (typeof correlationOperators)[number];
type CorrelationFields<Data> = Extract<keyof (Data & RevisionFieldMap), string>;
type CorrelationField<Data> =
  | CorrelationFields<Data>
  | {
      coalesce: readonly [
        CorrelationFields<Data>,
        CorrelationFields<Data>,
        ...CorrelationFields<Data>[],
      ];
    };

export interface CorrelatedQueryOptions<Inner extends JsonObject, Outer extends JsonObject> {
  correlate: readonly [
    readonly [CorrelationField<Inner>, CorrelationOperator, CorrelationField<Outer>],
    ...(readonly [CorrelationField<Inner>, CorrelationOperator, CorrelationField<Outer>])[],
  ];
  filterWhere?: BatchLiteral<Inner>;
  revisionData?: BatchLiteral<RevisionFieldMap>;
  includeStale?: boolean;
  includeDeleted?: boolean;
  not?: boolean;
}

/** Column names that are safe to interpolate into SQL. */
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Column added to batch-join rows to rank them per parent for `limit()`. */
const JOIN_RANK_ALIAS = '_join_rank';

/**
 * Whether a value can be compared with `=` (or `= ANY` for arrays) in a
 * batch-join filter.
 */
function isJoinFilterValue(value: unknown): boolean {
  if (value === null || value instanceof Date) return true;
  if (Array.isArray(value)) return value.every(item => item === null || isJoinFilterValue(item));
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
function recordJoinApply(applyFn: unknown): JoinApplySpec | null {
  if (typeof applyFn !== 'function') {
    return null;
  }

  const spec: JoinApplySpec = {
    filters: [],
    revisionFilters: [],
    without: [],
    order: [],
    limit: null,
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
      destination.push({ field, value });
    }
  };

  const builder: JoinApplyBuilder = {
    ops: createOperators<JsonObject & RevisionFieldMap>(),
    filterWhere(literal) {
      recordFilters(literal, spec.filters);
      return this;
    },
    filter(literal) {
      return this.filterWhere(literal);
    },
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
    limit(count) {
      spec.limit = assertRowCount(count, 'LIMIT');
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
 * Builder interface passed to `_apply` callbacks in join options.
 *
 * The callback is run once against a builder that records these calls; the
 * recorded arguments then shape the batch query for the related records:
 * - `filterWhere` / `filter` - equality filters (null → IS NULL, array → any of)
 * - `without` - exclude fields from results
 * - `limit` - cap the number of related records per parent row
 * - `orderBy` / `asc` / `desc` - sort related records
 */
export interface JoinApplyBuilder<Data extends JsonObject = JsonObject> {
  readonly ops: FilterWhereOperators<Data & RevisionFieldMap>;
  filterWhere(literal: BatchLiteral<Data>): this;
  filter(literal: BatchLiteral<Data>): this;
  revisionData(literal: BatchLiteral<RevisionFieldMap>): this;
  includeStale(): this;
  includeDeleted(): this;
  whereExists<Target extends { tableName: string }>(
    model: Target,
    options: CorrelatedQueryOptions<PersistedModelData<Target>, Data>
  ): this;
  without(fields: string | string[]): this;
  limit(count: number): this;
  orderBy(field: CorrelationFields<Data>, direction?: 'ASC' | 'DESC'): this;
  asc(field: CorrelationFields<Data>): this;
  desc(field: CorrelationFields<Data>): this;
}

/**
 * Options for a single relation in a join specification.
 *
 * @example
 * // Simple join (load all related records)
 * { files: true }
 *
 * @example
 * // Complex join with filter
 * { files: { _apply: (qb) => qb.filterWhere({ completed: true }) } }
 */
export type JoinRelationOptions =
  | boolean
  | Record<string, never>
  | {
      _apply?: (builder: JoinApplyBuilder) => JoinApplyBuilder;
    };

/**
 * Typed join specification mapping relation names to join options.
 *
 * @example
 * const joinOptions: JoinOptions = {
 *   files: { _apply: (qb) => qb.filterWhere({ completed: true }) },
 *   uploader: true,
 * };
 */
export type JoinOptions<TRelations extends string = string> = {
  [K in TRelations]?: JoinRelationOptions;
};

interface BetweenOptions extends JsonObject {
  leftBound?: 'open' | 'closed';
  rightBound?: 'open' | 'closed';
}

interface PredicateOptions extends JsonObject {
  table?: string | null;
  serializeValue?: (value: unknown) => unknown;
  cast?: string;
  valueTransform?: (placeholder: string) => string;
}

type QueryModel<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string,
> = ModelRuntime<TData, TVirtual> & ModelConstructor<TData, TVirtual, TInstance, TRelations>;

/**
 * Query Builder for PostgreSQL DAL
 *
 * Provides a fluent interface for building and executing database queries.
 */

/**
 * Fluent query builder for the PostgreSQL DAL.
 *
 * Produces parameterized SQL for SELECT/COUNT/DELETE with support for
 * predicates, ordering, pagination, and both simple and complex joins.
 * Instances are model-aware (leveraging table/column metadata) and implement
 * Promise-like behavior so they can be awaited directly.
 */
class QueryBuilder<
  TData extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
  TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
> implements PromiseLike<TInstance[]>
{
  modelClass: QueryModel<TData, TVirtual, TInstance, TRelations>;
  dal: DataAccessLayer;
  tableName: string;
  _select: string[];
  _where: Predicate[];
  _joins: string[];
  _orderBy: string[];
  _limit: number | null;
  _offset: number | null;
  _params: unknown[];
  _paramIndex: number;
  _includeSensitive: string[];
  _groupBy: string[];
  _joinSpecs?: Array<Record<string, unknown>>;
  _simpleJoins?: Record<string, RelationJoinInfo>;
  _complexJoins?: Record<string, ComplexJoinSpec>;
  _transaction?: QueryExecutor;
  _forUpdate = false;

  constructor(
    modelClass: QueryModel<TData, TVirtual, TInstance, TRelations>,
    dal: DataAccessLayer
  ) {
    this.modelClass = modelClass;
    this.dal = dal;
    this.tableName = modelClass.tableName;

    // Query components
    this._select = ['*'];
    this._where = [];
    this._joins = [];
    this._orderBy = [];
    this._groupBy = [];
    this._limit = null;
    this._offset = null;
    this._params = [];
    this._paramIndex = 1;
    this._includeSensitive = [];
  }

  /**
   * Include sensitive fields in query results
   * @param fields - Array of sensitive field names to include
   * @returns {QueryBuilder} This instance for chaining
   */
  includeSensitive(fields: string | string[]): this {
    this._includeSensitive = Array.isArray(fields) ? fields : [fields];
    return this;
  }

  withTransaction(transaction: QueryExecutor): this {
    assertTransactionClient(transaction);
    if (!transaction) throw new TypeError('withTransaction() requires a transaction client.');
    this._transaction = transaction;
    return this;
  }

  forUpdate(): this {
    this._forUpdate = true;
    return this;
  }

  whereExists<Target extends { tableName: string }>(
    model: Target,
    options: CorrelatedQueryOptions<PersistedModelData<Target>, TData>
  ): this {
    this._where.push({
      type: 'exists',
      correlation: { model, options: options as CorrelationSpec['options'] },
    });
    return this;
  }

  /** Compile an independent, terminal projection without model hydration. */
  _project(fields: readonly string[]): ProjectedQuery<Record<string, unknown>> {
    if (!fields.length) throw new TypeError('select() requires at least one field.');
    if (
      this._joins.length ||
      Object.keys(this._complexJoins ?? {}).length ||
      this._groupBy.length
    ) {
      throw new TypeError('select() cannot be combined with getJoin() or groupBy().');
    }
    const selected = [...new Set(fields)];
    const columns = selected.map(field => {
      const column = this._returningColumn(field, 'select');
      return `${this.tableName.split('.').map(quoteIdentifier).join('.')}.${column}`;
    });

    const snapshot = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    return snapshot._compileProjection(columns, row =>
      Object.fromEntries(selected.map(field => [field, row[field]]))
    );
  }

  _projectRelations(
    fields: readonly string[],
    relations: Record<string, { fields: readonly string[]; includeSensitive?: readonly string[] }>
  ): ProjectedQuery<Record<string, unknown>> {
    if (
      this._groupBy.length ||
      Object.keys(this._complexJoins ?? {}).length ||
      Object.values(this._simpleJoins ?? {}).some(join => join.cardinality !== 'one')
    ) {
      throw new TypeError('selectRelated() requires a root query with only to-one joins.');
    }
    const snapshot = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    snapshot._joins = [...this._joins];
    snapshot._simpleJoins = Object.assign(Object.create(null), this._simpleJoins);
    const qualify = (reference: string) => reference.split('.').map(quoteIdentifier).join('.');
    const root = qualify(this.tableName);
    const rootFields = [...new Set(fields)];
    const columns = rootFields.map(
      field => `${root}.${this._returningColumn(field, 'selectRelated')}`
    );
    const readers = Object.entries(relations).map(([name, selection], index) => {
      if (rootFields.includes(name))
        throw new TypeError(`Projection field '${name}' clashes with a relation.`);
      const join = snapshot._getJoinInfo(name);
      if (!join || join.cardinality !== 'one') {
        throw new TypeError(
          `selectRelated() requires a declared to-one relation; received '${name}'.`
        );
      }
      if (!selection.fields.length) throw new TypeError(`Select at least one field on '${name}'.`);
      const target = snapshot._getRelatedModel(name, join);
      if (!target) throw new Error(`Related model not found for relation '${name}'.`);
      let reference = qualify(join.table);
      if (!Object.hasOwn(snapshot._simpleJoins ?? {}, name)) {
        if (join.type === 'direct' && snapshot._inlineJoinConflict(join)) {
          reference = quoteIdentifier(`__rev_dal_relation_${index}`);
          const expected = `${this.tableName}.${join.sourceColumn} = ${join.table}.${join.targetColumn}`;
          if (join.condition !== expected) {
            throw new Error(`Cannot alias relation '${name}' with a custom join condition.`);
          }
          let condition = `${root}.${quoteIdentifier(join.sourceColumn)} = ${reference}.${quoteIdentifier(join.targetColumn)}`;
          if (join.hasRevisions) {
            condition += ` AND ${reference}._old_rev_of IS NULL AND ${reference}._rev_deleted IS NOT TRUE`;
          }
          snapshot._joins.push(`LEFT JOIN ${qualify(join.table)} AS ${reference} ON ${condition}`);
        } else {
          snapshot._addSimpleJoin(name);
        }
      }

      const usedAliases = new Set(rootFields);
      const pickAlias = (suffix: string) => {
        let alias = `__rev_dal_projection_${index}_${suffix}`;
        while (usedAliases.has(alias)) alias += '_';
        usedAliases.add(alias);
        return alias;
      };
      const marker = pickAlias('present');
      columns.push(
        `(${reference}.${quoteIdentifier(join.targetColumn)} IS NOT NULL) AS ${quoteIdentifier(marker)}`
      );
      const fields = [...new Set(selection.fields)].map((field, fieldIndex) => {
        const definition = Object.hasOwn(target.schema, field) ? target.schema[field] : undefined;
        if (!definition || definition.isVirtual) {
          throw new TypeError(
            `selectRelated() requires a persisted field on '${name}'; received '${field}'.`
          );
        }
        if (definition.isSensitive && !selection.includeSensitive?.includes(field)) {
          throw new TypeError(
            `Selecting '${name}.${field}' requires the relation's includeSensitive option.`
          );
        }
        const alias = pickAlias(String(fieldIndex));
        columns.push(
          `${reference}.${quoteIdentifier(target._getDbFieldName(field))} AS ${quoteIdentifier(alias)}`
        );
        return [field, alias] as const;
      });
      return {
        name,
        read: (row: JsonObject) =>
          row[marker]
            ? Object.freeze(Object.fromEntries(fields.map(([field, alias]) => [field, row[alias]])))
            : null,
      };
    });
    if (!columns.length) throw new TypeError('selectRelated() requires at least one field.');
    return snapshot._compileProjection(columns, row =>
      Object.fromEntries([
        ...rootFields.map(field => [field, row[field]]),
        ...readers.map(({ name, read }) => [name, read(row)]),
      ])
    );
  }

  _compileProjection(
    columns: string[],
    read: (row: JsonObject) => JsonObject
  ): ProjectedQuery<JsonObject> {
    // Compile now so later mutations of the originating builder cannot alter the projection.
    const snapshot = this;
    snapshot._select = columns;
    const all = snapshot._buildSelectQuery();
    snapshot._limit = this._limit === 0 ? 0 : 1;
    const first = snapshot._buildSelectQuery();
    all.params = cloneRowValue(all.params);
    first.params = cloneRowValue(first.params);
    const dal = this.dal;
    const execute = async ({ sql, params }: { sql: string; params: unknown[] }) => {
      try {
        const result = await dal.query(sql, cloneRowValue(params), snapshot._transaction);
        return result.rows.map(row => Object.freeze(read(row)));
      } catch (error) {
        throw convertPostgreSQLError(error);
      }
    };
    const run = () => execute(all);
    return Object.freeze({
      run,
      first: async () => (await execute(first))[0] ?? null,
      then: <TResult1 = Readonly<Record<string, unknown>>[], TResult2 = never>(
        onfulfilled?:
          | ((value: Readonly<Record<string, unknown>>[]) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) => run().then(onfulfilled, onrejected),
    });
  }

  _persistedField(field: string, operation: string) {
    const definition = Object.hasOwn(this.modelClass.schema, field)
      ? this.modelClass.schema[field]
      : undefined;
    if (!definition || definition.isVirtual) {
      throw new TypeError(`${operation}() requires a persisted model field; received '${field}'.`);
    }
    const column = this._resolveFieldName(field);
    if (typeof column !== 'string') throw new TypeError('Invalid persisted column.');
    return { definition, column: quoteIdentifier(column) };
  }

  _returningColumn(field: string, operation: string): string {
    return `${this._readableColumn(field, operation)} AS ${quoteIdentifier(field)}`;
  }

  _readableColumn(field: string, operation: string): string {
    const { definition, column } = this._persistedField(field, operation);
    if (definition.isSensitive && !this._includeSensitive.includes(field)) {
      throw new TypeError(`${operation}('${field}') requires includeSensitive('${field}').`);
    }
    return column;
  }

  /**
   * Resolve a logical field reference to a database column.
   *
   * @private
   * @param fieldName - Field identifier from legacy code
   * @returns {string} Database column name
   */
  _resolveFieldName(fieldName: string | symbol): string | symbol {
    if (typeof fieldName !== 'string') {
      return fieldName;
    }

    if (
      this.modelClass &&
      typeof (
        this.modelClass as QueryModel<TData, TVirtual, TInstance, TRelations> & {
          _getDbFieldName?: (field: string) => string;
        }
      )._getDbFieldName === 'function'
    ) {
      return (
        this.modelClass as QueryModel<TData, TVirtual, TInstance, TRelations> & {
          _getDbFieldName?: (field: string) => string;
        }
      )._getDbFieldName(fieldName);
    }

    return fieldName;
  }

  _assertResolvedField(field: string | symbol): string | symbol {
    if (typeof field !== 'string') {
      return field;
    }

    if (field.includes('.') || field.includes('(')) {
      return field;
    }

    const resolved = this._resolveFieldName(field);
    if (resolved !== field) {
      throw new Error(
        `QueryBuilder expected a resolved database column name but received "${field}".`
      );
    }

    return field;
  }

  /**
   * Filter by revision user
   * @param userId - User ID who created the revision
   * @returns {QueryBuilder} This instance for chaining
   */
  filterByRevisionUser(userId) {
    this._addWhereCondition('_rev_user', '=', userId);
    return this;
  }

  /**
   * Filter by revision tags
   * @param tags - Tag or array of tags to filter by
   * @returns {QueryBuilder} This instance for chaining
   */
  filterByRevisionTags(tags) {
    const tagArray = Array.isArray(tags) ? tags : [tags];

    // Use PostgreSQL array overlap operator
    this._addWhereCondition('_rev_tags', '&&', tagArray);

    return this;
  }

  /**
   * Filter by revision date range
   * @param startDate - Start date (inclusive)
   * @param endDate - End date (inclusive)
   * @returns {QueryBuilder} This instance for chaining
   */
  filterByRevisionDateRange(startDate, endDate) {
    if (startDate) {
      this._addWhereCondition('_rev_date', '>=', startDate);
    }
    if (endDate) {
      this._addWhereCondition('_rev_date', '<=', endDate);
    }
    return this;
  }

  /**
   * Filter by date range
   * @param startDate - Start date
   * @param endDate - End date
   * @param options - Options (leftBound, rightBound)
   * @returns {QueryBuilder} This instance for chaining
   */
  between(
    startDate: Date | string | number,
    endDate: Date | string | number,
    options: BetweenOptions = {}
  ): this {
    const leftOp = options.leftBound === 'open' ? '>' : '>=';
    const rightOp = options.rightBound === 'open' ? '<' : '<=';

    this._addWhereCondition('created_on', leftOp, startDate);
    this._addWhereCondition('created_on', rightOp, endDate);

    return this;
  }

  /**
   * Filter by array contains (for PostgreSQL arrays)
   * @param field - Field name
   * @param value - Value to check for
   * @returns {QueryBuilder} This instance for chaining
   */
  contains(field: string, value: unknown): this {
    const values = Array.isArray(value) ? value : [value];
    this._addWhereCondition(field, '@>', values, {
      cast: 'text[]',
    });
    return this;
  }

  /**
   * Filter by JSONB field contains
   * @param field - JSONB field name
   * @param value - Value to check for
   * @returns {QueryBuilder} This instance for chaining
   */
  containsJsonb(field: string, value: JsonObject): this {
    this._addWhereCondition(field, '@>', value, {
      cast: 'jsonb',
      serializeValue: JSON.stringify,
    });
    return this;
  }

  /**
   * Filter by field existence in JSONB
   * @param field - JSONB field name
   * @param key - Key to check for existence
   * @returns {QueryBuilder} This instance for chaining
   */
  hasFields(field: string, key: string): this {
    this._addWhereCondition(field, '?', key);
    return this;
  }

  /**
   * Filter by membership in a list of values using PostgreSQL ANY
   * @param field - Field name
   * @param values - Values to match
   * @param [options] - Additional options
   * @param [options.cast] - Optional cast to apply to the parameter (e.g., 'uuid[]')
   * @returns {QueryBuilder} This instance for chaining
   */
  whereIn(field: string, values: unknown[], { cast }: { cast?: string } = {}): this {
    if (!Array.isArray(values)) {
      throw new TypeError('QueryBuilder.whereIn requires an array of values.');
    }

    // Membership in an empty set is always false, so match no rows rather
    // than silently dropping the filter.
    if (values.length === 0) {
      this._where.push(this._createMatchNothingPredicate());
      return this;
    }

    const valueTransform = placeholder => `(${placeholder}${cast ? `::${cast}` : ''})`;
    this._addWhereCondition(field, '= ANY', values, { valueTransform });
    return this;
  }

  /**
   * Get all revisions of a specific document (including old and deleted)
   * @param documentId - The document ID to get revisions for
   * @returns {QueryBuilder} This instance for chaining
   */
  getAllRevisions(documentId) {
    // Clear any existing revision filters
    this._where = this._where.filter(predicate => !this._isRevisionFilterPredicate(predicate));

    // Add condition to get all revisions of the document
    const idPredicate = this._createPredicate('id', '=', documentId);
    const oldRevPredicate = this._createPredicate('_old_rev_of', '=', documentId);
    const groupPredicate: GroupPredicate = {
      type: 'group',
      conjunction: 'OR',
      predicates: [idPredicate, oldRevPredicate],
    };
    this._where.push(groupPredicate);

    return this;
  }

  /**
   * Add ORDER BY clause
   * @param field - Field to order by
   * @param direction - Sort direction (ASC/DESC)
   * @returns {QueryBuilder} This instance for chaining
   */
  orderBy(field, direction: SortDirection = 'ASC') {
    const normalizedDirection = normalizeSortDirection(direction);
    let expression = field;
    if (typeof field === 'string' && !field.includes('(')) {
      const { table, column } = this._splitFieldReference(field);
      const resolvedColumn = this._resolvePredicateColumn(table || null, column);
      if (table) {
        expression = `${table}.${resolvedColumn}`;
      } else {
        expression = resolvedColumn;
      }
    }
    this._orderBy.push(`${expression} ${normalizedDirection}`);
    return this;
  }

  orderByRelation(relationName: string, field: string, direction: SortDirection = 'ASC') {
    const normalizedDirection = normalizeSortDirection(direction);
    const joinInfo = this._getJoinInfo(relationName);
    if (!joinInfo) {
      debug.db(`Warning: Unknown relation '${relationName}' for table '${this.tableName}'`);
      return this;
    }

    if (!this._simpleJoins || !this._simpleJoins[relationName]) {
      this._addSimpleJoin(relationName);
    }

    const targetTable = joinInfo.joinTable || joinInfo.table;
    if (!targetTable) {
      debug.db(`Warning: Relation '${relationName}' missing table metadata for ordering`);
      return this;
    }

    const column = this._normalizeColumnName(field);
    this._orderBy.push(`${targetTable}.${column} ${normalizedDirection}`);
    return this;
  }

  /**
   * Add LIMIT clause
   * @param count - Limit count (non-negative integer), or `null` to clear it
   * @returns {QueryBuilder} This instance for chaining
   */
  limit(count: number | null) {
    this._limit = count === null ? null : assertRowCount(count, 'LIMIT');
    return this;
  }

  /**
   * Add OFFSET clause
   * @param count - Offset count (non-negative integer), or `null` to clear it
   * @returns {QueryBuilder} This instance for chaining
   */
  offset(count: number | null) {
    this._offset = count === null ? null : assertRowCount(count, 'OFFSET');
    return this;
  }

  /**
   * Add GROUP BY clause
   * @param fields - Field or fields to group by
   * @returns {QueryBuilder} This instance for chaining
   */
  groupBy(fields: string | string[]): this {
    const fieldArray = Array.isArray(fields) ? fields : [fields];
    for (const field of fieldArray) {
      let expression = field;
      if (typeof field === 'string' && !field.includes('(') && !field.includes('.')) {
        const resolvedColumn = this._resolvePredicateColumn(null, field);
        expression = `${this.tableName}.${resolvedColumn}`;
      }
      this._groupBy.push(expression);
    }
    return this;
  }

  /**
   * Add JOIN clauses with support for complex joins
   * @param joinSpec - Join specification
   * @returns {QueryBuilder} This instance for chaining
   */
  getJoin(joinSpec) {
    if (!joinSpec || Object.keys(joinSpec).length === 0) {
      return this;
    }

    // Store join specification for processing during query execution
    if (!this._joinSpecs) {
      this._joinSpecs = [];
    }
    this._joinSpecs.push(joinSpec);

    // Process joins and add to query
    for (const [relationName, relationSpec] of Object.entries(joinSpec)) {
      this._processJoin(relationName, relationSpec);
    }

    return this;
  }

  /**
   * Process a single join specification
   * @param relationName - Name of the relation
   * @param relationSpec - Join specification
   * @private
   */
  _processJoin(relationName, relationSpec) {
    // Handle simple boolean joins (e.g., { teams: true })
    if (relationSpec === true) {
      // Check cardinality to auto-select optimal strategy:
      // - 'one' → inline join (single query)
      // - 'many' → batch loader (follow-up query, avoids row multiplication)
      const joinInfo = this._getJoinInfo(relationName);
      if (joinInfo && (joinInfo.cardinality === 'many' || this._inlineJoinConflict(joinInfo))) {
        // Use the batch loader for many relations, and for relations whose
        // table can't be joined inline again (joined tables aren't aliased)
        this._addComplexJoin(relationName, {});
      } else {
        this._addSimpleJoin(relationName);
      }
      return;
    }

    // Handle complex join specifications
    if (typeof relationSpec === 'object' && relationSpec !== null) {
      this._addComplexJoin(relationName, relationSpec);
      return;
    }
  }

  /**
   * Add a simple join for a relation
   * @param relationName - Name of the relation
   * @private
   */
  _addSimpleJoin(relationName) {
    if (this._simpleJoins?.[relationName]) {
      return; // Already joined (e.g. by whereRelated)
    }

    const joinInfo = this._getJoinInfo(relationName);
    if (!joinInfo) {
      debug.db(`Warning: Unknown relation '${relationName}' for table '${this.tableName}'`);
      return;
    }

    const conflict = this._inlineJoinConflict(joinInfo);
    if (conflict) {
      throw new Error(
        `Cannot join relation '${relationName}' inline: ${conflict}. ` +
          'Load it with getJoin() instead, which falls back to a separate query.'
      );
    }

    if (joinInfo.joinTable && joinInfo.joinTableOn) {
      this._joins.push(`LEFT JOIN ${joinInfo.joinTable} ON ${joinInfo.joinTableOn}`);

      let targetJoin = `LEFT JOIN ${joinInfo.table} ON ${joinInfo.condition}`;
      if (joinInfo.hasRevisions) {
        targetJoin += ` AND ${joinInfo.table}._old_rev_of IS NULL AND (${joinInfo.table}._rev_deleted IS NULL OR ${joinInfo.table}._rev_deleted = false)`;
      }

      this._joins.push(targetJoin);
    } else {
      // Direct join
      let joinClause = `LEFT JOIN ${joinInfo.table} ON ${joinInfo.condition}`;

      // Add revision filtering for joined table if it has revision fields
      if (joinInfo.hasRevisions) {
        joinClause += ` AND ${joinInfo.table}._old_rev_of IS NULL AND (${joinInfo.table}._rev_deleted IS NULL OR ${joinInfo.table}._rev_deleted = false)`;
      }

      this._joins.push(joinClause);
    }

    // Mark this relation for result processing
    if (!this._simpleJoins) {
      this._simpleJoins = {};
    }
    this._simpleJoins[relationName] = joinInfo;
  }

  /**
   * Explain why a relation's tables can't be joined inline into this query,
   * or return null if they can. Joined tables are referenced by name rather
   * than by alias, so each table may appear only once.
   * @private
   */
  _inlineJoinConflict(joinInfo: RelationJoinInfo): string | null {
    const joined = new Set<string>([this.tableName]);
    for (const info of Object.values(this._simpleJoins ?? {})) {
      joined.add(info.table);
      if (info.joinTable) joined.add(info.joinTable);
    }

    for (const table of [joinInfo.table, joinInfo.joinTable]) {
      if (!table || !joined.has(table)) continue;
      return table === this.tableName
        ? `it refers back to '${table}', the table being queried`
        : `'${table}' is already joined by another relation`;
    }
    return null;
  }

  /**
   * Add a complex join with filters and transformations
   * @param relationName - Name of the relation
   * @param relationSpec - Join specification with _apply, filters, etc.
   * @private
   */
  _addComplexJoin(relationName, relationSpec) {
    const joinInfo = this._getJoinInfo(relationName);
    if (!joinInfo) {
      debug.db(`Warning: Unknown relation '${relationName}' for table '${this.tableName}'`);
      return;
    }

    // For complex joins, we'll need to handle them during result processing
    // Store the specification for later use
    if (!this._complexJoins) {
      this._complexJoins = {};
    }
    this._complexJoins[relationName] = {
      ...(relationSpec as JsonObject),
      joinInfo,
    } as ComplexJoinSpec;
  }

  /**
   * Get join information for a relation name
   * @param relationName - Name of the relation
   * @returns {Object|null} Join information
   * @private
   */
  _getJoinInfo(relationName: string): RelationJoinInfo | null {
    if (!this.modelClass || typeof this.modelClass.getRelation !== 'function') {
      return null;
    }

    const relationConfig = this.modelClass.getRelation(relationName);
    if (!relationConfig) {
      return null;
    }

    const baseTargetTable = relationConfig.targetTable || relationConfig.table;
    const targetTableName = this._resolveTableReference(baseTargetTable);
    if (!targetTableName) {
      debug.db(
        `Warning: Relation '${relationName}' on '${this.tableName}' is missing a target table definition`
      );
      return null;
    }

    const hasRevisions = Boolean(relationConfig.hasRevisions);
    const sourceColumn = relationConfig.sourceColumn || relationConfig.sourceKey || 'id';
    const targetColumn = relationConfig.targetColumn || relationConfig.targetKey || 'id';
    const cardinality = relationConfig.cardinality || (relationConfig.isArray ? 'many' : 'one');
    const targetModelKey =
      relationConfig.targetModelKey || relationConfig.targetModel || baseTargetTable;

    if (relationConfig.through && typeof relationConfig.through === 'object') {
      const joinTableName = this._resolveTableReference(
        relationConfig.through.table || relationConfig.joinTable
      );
      if (!joinTableName) {
        debug.db(
          `Warning: Relation '${relationName}' on '${this.tableName}' is missing a join table definition`
        );
        return null;
      }

      const throughSourceKey =
        relationConfig.through.sourceColumn ||
        relationConfig.through.sourceForeignKey ||
        relationConfig.through.sourceKey;
      const throughTargetKey =
        relationConfig.through.targetColumn ||
        relationConfig.through.targetForeignKey ||
        relationConfig.through.targetKey;

      if (!throughSourceKey || !throughTargetKey) {
        debug.db(
          `Warning: Relation '${relationName}' on '${this.tableName}' is missing join column metadata`
        );
        return null;
      }

      const joinTableOn =
        relationConfig.through.sourceCondition ||
        `${this.tableName}.${sourceColumn} = ${joinTableName}.${throughSourceKey}`;
      const targetCondition =
        relationConfig.condition ||
        relationConfig.through.targetCondition ||
        `${joinTableName}.${throughTargetKey} = ${targetTableName}.${targetColumn}`;

      return {
        type: 'through',
        table: targetTableName,
        baseTable: baseTargetTable,
        hasRevisions,
        joinTable: joinTableName,
        joinTableOn,
        condition: targetCondition,
        sourceColumn,
        targetColumn,
        joinTableSourceColumn: throughSourceKey,
        joinTableTargetColumn: throughTargetKey,
        cardinality,
        isArray: cardinality !== 'one',
        targetModelKey,
      } as RelationJoinInfo;
    }

    const directCondition =
      relationConfig.condition ||
      `${this.tableName}.${sourceColumn} = ${targetTableName}.${targetColumn}`;

    return {
      type: 'direct',
      table: targetTableName,
      baseTable: baseTargetTable,
      hasRevisions,
      condition: directCondition,
      sourceColumn,
      targetColumn,
      cardinality,
      isArray: cardinality !== 'one',
      targetModelKey,
    } as RelationJoinInfo;
  }

  _resolveTableReference(tableRef) {
    if (!tableRef || typeof tableRef !== 'string') {
      return null;
    }

    if (tableRef.includes('.')) {
      return tableRef;
    }

    return this._getTableName(tableRef);
  }

  /**
   * Get table name with optional schema namespace
   * @param baseName - Base table name
   * @returns {string} Full table name
   * @private
   */
  _getTableName(baseName) {
    const namespace = this.dal.schemaNamespace || '';
    return namespace + baseName;
  }

  /**
   * Execute query and return all results
   * @returns {Promise<Array>} Query results
   */
  async run(): Promise<TInstance[]> {
    return (await this._runRows()).rows;
  }

  async _runRows(extraColumns: Record<string, string> = {}) {
    try {
      const { sql, params } = this._buildSelectQuery(extraColumns);
      const result = await this.dal.query(sql, params, this._transaction);
      const aliases = Object.keys(extraColumns);
      const metadata = aliases.length
        ? result.rows.map(row => {
            const extra = Object.fromEntries(aliases.map(alias => [alias, row[alias]]));
            for (const alias of aliases) delete row[alias];
            return extra;
          })
        : [];
      const rows = await this._processResults(result.rows);
      for (const [name, spec] of Object.entries(this._complexJoins ?? {})) {
        await this._processComplexJoin(rows, name, spec);
      }
      return { rows, metadata };
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Allow QueryBuilder to behave like a Promise (basic thenable)
   * @param onFulfilled - Success handler
   * @param onRejected - Error handler
   * @returns {Promise} Promise resolving to query results
   */
  then<TResult1 = TInstance[], TResult2 = never>(
    onFulfilled?: ((value: TInstance[]) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected);
  }

  /**
   * Catch handler for Promise-like usage
   * @param onRejected - Error handler
   * @returns {Promise} Promise resolving to query results
   */
  catch<TResult = never>(
    onRejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<TInstance[] | TResult> {
    return this.run().catch(onRejected);
  }

  /**
   * Finally handler for Promise-like usage
   * @param onFinally - Finally handler
   * @returns {Promise} Promise resolving to query results
   */
  finally(onFinally?: (() => void) | null): Promise<TInstance[]> {
    return this.run().finally(onFinally ?? undefined);
  }

  /**
   * Execute query with complex joins that require separate queries
   * @returns {Promise<Array>} Query results with joined data
   * @private
   */
  async _runWithComplexJoins(): Promise<TInstance[]> {
    return (await this._runRows()).rows;
  }

  async _runCompositeFeed(
    cursorField: string,
    tieBreaker: string,
    direction: SortDirection,
    limit: number,
    cursor?: CompositeFeedCursor
  ) {
    if (cursorField === tieBreaker)
      throw new TypeError('The tie-breaker must be a different field.');
    if (this._offset !== null)
      throw new TypeError('Composite cursor pagination cannot use offset().');
    const snapshot = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    snapshot._where = [...this._where];
    const table = this.tableName.split('.').map(quoteIdentifier).join('.');
    const timestamp = `${table}.${this._readableColumn(cursorField, 'chronologicalFeed')}`;
    const tie = `${table}.${this._readableColumn(tieBreaker, 'chronologicalFeed')}`;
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
    const columns = new Set(this.modelClass.getColumnNames(this._includeSensitive));
    let timestampAlias = '__rev_dal_feed_timestamp';
    let tieAlias = '__rev_dal_feed_tie';
    while (columns.has(timestampAlias)) timestampAlias += '_';
    while (columns.has(tieAlias)) tieAlias += '_';
    const { rows, metadata } = await snapshot._runRows({
      [timestampAlias]: `to_json(${timestamp}) #>> '{}'`,
      [tieAlias]: `${tie}::text`,
    });
    const hasMore = rows.length > limit;
    const last = metadata[limit - 1];
    return {
      rows: hasMore ? rows.slice(0, limit) : rows,
      hasMore,
      nextCursor: hasMore
        ? {
            timestamp: String(last[timestampAlias]),
            tieBreaker: String(last[tieAlias]),
          }
        : undefined,
    };
  }

  /**
   * Process a complex join by executing separate queries
   * @param mainRows - Main query results
   * @param relationName - Name of the relation
   * @param joinSpec - Join specification
   * @private
   */
  async _processComplexJoin(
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
        `Warning: Missing join metadata for relation '${relationName}' on '${this.tableName}'`
      );
      return;
    }

    const sourceValues = this._extractJoinSourceValues(mainRows, joinInfo.sourceColumn);
    if (sourceValues.length === 0) {
      this._assignJoinResults(mainRows, relationName, joinInfo, new Map());
      return;
    }

    const spec = recordJoinApply(joinSpec._apply);
    const { query, params, joinSourceAlias, omitAfterQuery } = this._buildComplexJoinQuery(
      relationName,
      joinInfo,
      sourceValues,
      spec
    );

    const relatedResult = await this.dal.query(query, params, this._transaction);
    let relatedRows = (relatedResult.rows || []) as Array<Record<string, unknown>>;

    if (omitAfterQuery.length) {
      relatedRows = this._applyJoinFieldOmissions(relatedRows, omitAfterQuery);
    }

    const groupedRows = this._groupRelatedRows(relatedRows, joinSourceAlias);
    this._assignJoinResults(mainRows, relationName, joinInfo, groupedRows);
  }

  _extractJoinSourceValues(
    mainRows: Array<Record<string, unknown>>,
    sourceColumn: string | undefined
  ) {
    if (!sourceColumn) {
      return [];
    }

    const values: unknown[] = [];
    const seen = new Set<string>();
    for (const row of mainRows) {
      const value = this._getRowValue(row, sourceColumn);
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
  _resolveJoinColumn(
    relatedModel: { _getDbFieldName?: (field: string) => string } | null,
    relationName: string,
    field: string
  ): string {
    const mapped =
      relatedModel && typeof relatedModel._getDbFieldName === 'function'
        ? relatedModel._getDbFieldName(field)
        : field;
    const column = mapped !== field ? mapped : this._normalizeColumnName(field);
    if (typeof column !== 'string' || !SAFE_IDENTIFIER.test(column)) {
      throw new Error(`Invalid field '${String(field)}' in _apply for relation '${relationName}'.`);
    }
    return column;
  }

  _batchRevisionGuards(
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

  _batchFilterSql(
    entries: Array<{ field: string; value: unknown }>,
    alias: string,
    resolve: (field: string) => string,
    params: unknown[]
  ): string[] {
    const getNextPlaceholder = () => `$${params.length + 1}`;
    return entries.flatMap(({ field, value }) => {
      if (value === undefined) return [];
      const column = resolve(field);
      const reference = `${alias}.${quoteIdentifier(column)}`;
      if (isOperatorToken(value)) {
        const predicate = value.build({
          builder: this as unknown as QueryBuilder,
          field: reference,
          mutate: false,
        });
        const sql = this._renderPredicate(predicate, {
          qualifyColumns: true,
          defaultTable: alias,
          getNextPlaceholder,
          params,
        });
        return sql ? [sql] : [];
      }
      if (!isJoinFilterValue(value))
        throw new TypeError(`Unsupported batch filter for '${field}'.`);
      if (column === '_rev_deleted' && value === false) return [`${reference} IS NOT TRUE`];
      if (value === null) return [`${reference} IS NULL`];
      const placeholder = getNextPlaceholder();
      params.push(value);
      return [
        Array.isArray(value)
          ? `${reference} = ANY(${placeholder})`
          : `${reference} = ${placeholder}`,
      ];
    });
  }

  _correlationColumn(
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

  _correlationExpression(
    model: NonNullable<ReturnType<QueryBuilder['_getRelatedModel']>>,
    alias: string,
    field: CorrelationField<JsonObject>
  ): string {
    const column = (name: string) =>
      `${alias}.${quoteIdentifier(this._correlationColumn(model, name))}`;
    if (typeof field === 'string') return column(field);
    if (!field || !Array.isArray(field.coalesce) || field.coalesce.length < 2) {
      throw new TypeError('Correlation coalesce requires at least two field names.');
    }
    return `COALESCE(${field.coalesce.map(column).join(', ')})`;
  }

  _existenceSql(
    correlation: CorrelationSpec,
    outerModel: ReturnType<QueryBuilder['_getRelatedModel']>,
    outerAlias: string,
    index: number,
    params: unknown[]
  ): string {
    const { model, options } = correlation;
    const innerModel = this._getModelRegistry()?.get(model.tableName);
    if (!outerModel || !innerModel)
      throw new TypeError('Correlated queries require registered models.');
    if (!Array.isArray(options.correlate) || options.correlate.length === 0) {
      throw new TypeError('Correlated queries require at least one field comparison.');
    }
    const innerAlias = `_correlated_${index}`;
    const resolve = (field: string) => this._correlationColumn(innerModel, field);
    const clauses = options.correlate.map(([inner, operator, outer]) => {
      if (!correlationOperators.includes(operator))
        throw new TypeError('Invalid correlation operator.');
      return [
        this._correlationExpression(innerModel, innerAlias, inner),
        operator,
        this._correlationExpression(outerModel, outerAlias, outer),
      ].join(' ');
    });
    const revisioned = Object.hasOwn(innerModel.schema, '_revID');
    if (!revisioned && options.revisionData)
      throw new TypeError('revisionData() requires revision tracking.');
    clauses.push(...this._batchRevisionGuards(innerAlias, revisioned, options));
    const filters = [
      ...Object.entries(options.filterWhere ?? {}),
      ...Object.entries(options.revisionData ?? {}),
    ];
    clauses.push(
      ...this._batchFilterSql(
        filters.map(([field, value]) => ({ field, value })),
        innerAlias,
        resolve,
        params
      )
    );
    const table = innerModel.tableName.split('.').map(quoteIdentifier).join('.');
    return `${options.not ? 'NOT ' : ''}EXISTS (SELECT 1 FROM ${table} ${innerAlias} WHERE ${clauses.join(' AND ')})`;
  }

  /**
   * Build the batch query that loads a relation for a set of parent rows.
   *
   * Selects the related model's safe (non-sensitive) columns, applies the
   * recorded `_apply` filters/order as parameters, and limits per parent with
   * a window function.
   * @private
   */
  _buildComplexJoinQuery(
    relationName: string,
    joinInfo: RelationJoinInfo,
    sourceValues: unknown[],
    spec: JoinApplySpec | null = null
  ) {
    const params: unknown[] = [sourceValues];
    const nextParam = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };

    const targetAlias = `${relationName}_target`;
    const throughAlias = `${relationName}_through`;
    const joinSourceAlias = '_join_source_id';
    const relatedModel = this._getRelatedModel(relationName, joinInfo);
    const resolve = (field: string) => this._resolveJoinColumn(relatedModel, relationName, field);

    // Columns: the related model's safe columns minus `without`; fall back to
    // all columns (and omit after the query) when no model is registered.
    const safeColumns =
      typeof relatedModel?.getSafeColumnNames === 'function'
        ? relatedModel.getSafeColumnNames()
        : [];
    let selectList: string[];
    let omitAfterQuery: string[] = [];
    if (safeColumns.length > 0) {
      const omitted = new Set((spec?.without ?? []).map(resolve));
      selectList = safeColumns
        .filter(column => !omitted.has(column))
        .map(column => `${targetAlias}.${column}`);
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

    const whereClauses = this._batchRevisionGuards(targetAlias, joinInfo.hasRevisions, spec ?? {});
    if (spec) {
      if (spec.revisionFilters.length && !joinInfo.hasRevisions) {
        throw new TypeError('revisionData() requires a revisioned relation.');
      }
      whereClauses.push(
        ...this._batchFilterSql(
          [...spec.filters, ...spec.revisionFilters],
          targetAlias,
          resolve,
          params
        )
      );
      for (const [index, correlation] of spec.correlations.entries()) {
        whereClauses.push(
          this._existenceSql(correlation, relatedModel, targetAlias, index, params)
        );
      }
    }

    const orderSql = (spec?.order ?? [])
      .map(({ field, direction }) => `${targetAlias}.${resolve(field)} ${direction}`)
      .join(', ');

    const columns = [...selectList, `${sourceExpr} AS ${joinSourceAlias}`];
    const order = orderSql ? ` ORDER BY ${orderSql}` : '';
    const where = (sourceFilter: string) =>
      ` WHERE ${[sourceFilter, ...whereClauses].join(' AND ')}`;
    let query: string;

    if (spec?.limit !== null && spec?.limit !== undefined) {
      // The empty array supplies the source column's PostgreSQL type without reading any rows.
      const sources = `unnest(COALESCE($1, ARRAY(SELECT ${sourceExpr} ${from} WHERE FALSE)))`;
      const rank = `ROW_NUMBER() OVER (${order.trimStart()}) AS ${JOIN_RANK_ALIAS}`;
      query =
        `SELECT _batch.* FROM ${sources} WITH ORDINALITY AS _parents(source, ordinal) ` +
        `CROSS JOIN LATERAL (SELECT ${[...columns, rank].join(', ')} ${from}` +
        `${where(`${sourceExpr} = _parents.source`)}${order} LIMIT ${nextParam(spec.limit)}) AS _batch ` +
        `ORDER BY _parents.ordinal, _batch.${JOIN_RANK_ALIAS}`;
    } else {
      query = `SELECT ${columns.join(', ')} ${from}${where(`${sourceExpr} = ANY($1)`)}${order}`;
    }

    return { query, params, joinSourceAlias, omitAfterQuery };
  }

  _groupRelatedRows(rows: Array<Record<string, unknown>>, joinSourceAlias = '_join_source_id') {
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
      delete cloned[JOIN_RANK_ALIAS];

      const existing = grouped.get(key) || [];
      existing.push(cloned);
      grouped.set(key, existing);
    }

    return grouped;
  }

  _assignJoinResults(
    mainRows: Array<Record<string, unknown>>,
    relationName: string,
    joinInfo: RelationJoinInfo,
    groupedRows: Map<unknown, Record<string, unknown>[]>
  ) {
    const RelatedModel = this._getRelatedModel(relationName, joinInfo);
    const expectsArray = joinInfo.isArray !== false && joinInfo.cardinality !== 'one';
    const sourceColumn = joinInfo.sourceColumn || 'id';

    for (const mainRow of mainRows) {
      const joinKey = this._getRowValue(mainRow, sourceColumn);
      const related =
        joinKey === undefined || joinKey === null ? [] : groupedRows.get(joinKey) || [];

      if (expectsArray) {
        mainRow[relationName] = related.map(row => this._instantiateRelated(RelatedModel, row));
      } else {
        const match = related[0] || null;
        mainRow[relationName] = match ? this._instantiateRelated(RelatedModel, match) : null;
      }
    }
  }

  private _instantiateRelated(
    RelatedModel: (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null,
    data: Record<string, unknown>
  ): ModelInstance | Record<string, unknown> {
    if (!RelatedModel) {
      return data;
    }

    const runtime = RelatedModel as QueryModel<JsonObject, JsonObject, ModelInstance, string> & {
      _createInstance?: (row: JsonObject) => ModelInstance;
    };
    if (typeof runtime._createInstance === 'function') {
      return runtime._createInstance(data);
    }

    return new RelatedModel(data) as ModelInstance;
  }

  _getRowValue(row: Record<string, unknown> | ModelInstance, column: string | undefined) {
    if (!row || !column) {
      return undefined;
    }

    if (typeof row.getValue === 'function') {
      return row.getValue(column);
    }

    return row[column];
  }

  _applyJoinFieldOmissions(rows, fields) {
    if (!Array.isArray(rows) || !Array.isArray(fields) || fields.length === 0) {
      return rows;
    }

    return rows.map(row => {
      if (!row || typeof row !== 'object') {
        return row;
      }

      const cloned = { ...row };
      for (const field of fields) {
        if (!field) continue;
        delete cloned[field];
      }
      return cloned;
    });
  }

  _normalizeColumnName(field) {
    if (!field) {
      return field;
    }

    if (field.startsWith('_')) {
      return `_${this._normalizeColumnName(field.slice(1))}`;
    }

    const withUnderscores = field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_');
    return withUnderscores.toLowerCase();
  }

  /**
   * Get the model class for a relation
   * @param relationName - Name of the relation
   * @returns {Function|null} Model class
   * @private
   */
  _getRelatedModel(
    relationName: string,
    joinInfo: RelationJoinInfo | null = null
  ): (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null {
    const registry = this._getModelRegistry();
    if (!registry || typeof registry.get !== 'function') {
      return null;
    }

    const metadata: Partial<RelationJoinInfo> =
      joinInfo ??
      this._simpleJoins?.[relationName] ??
      this._complexJoins?.[relationName]?.joinInfo ??
      {};

    const identifiers = [metadata.targetModelKey, metadata.baseTable, metadata.table, relationName];

    for (const identifier of identifiers) {
      if (!identifier) continue;
      const model = registry.get(identifier);
      if (model) {
        return model;
      }
    }

    return null;
  }

  _getModelRegistry() {
    if (!this.dal) {
      return null;
    }

    let registry: unknown = null;
    if (typeof this.dal.getModelRegistry === 'function') {
      registry = this.dal.getModelRegistry();
    } else {
      registry = (this.dal as DataAccessLayer & { modelRegistry?: unknown }).modelRegistry ?? null;
    }

    if (!registry || typeof (registry as { get?: unknown }).get !== 'function') {
      return null;
    }

    return registry as {
      get(
        identifier: string
      ): (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null;
    };
  }

  /**
   * Process query results, handling simple joins
   * @param rows - Raw database rows
   * @returns {Promise<Array>} Processed model instances
   * @private
   */
  async _processResults(rows: Array<Record<string, unknown>>): Promise<TInstance[]> {
    const BaseModel = this.modelClass as QueryModel<TData, TVirtual, TInstance, TRelations> &
      typeof Model;

    if (!this._simpleJoins || Object.keys(this._simpleJoins).length === 0) {
      // No joins, just create model instances
      return rows.map(row => this._instantiateRelated(BaseModel, row)) as TInstance[];
    }

    // Process rows with joined data
    const processedRows: TInstance[] = [];
    for (const row of rows) {
      const mainData: Record<string, unknown> = {};
      const joinedData: Record<string, Record<string, unknown>> = {};

      // Separate main data from joined data: only joined columns carry the
      // separator in their alias ("relation.column")
      for (const [key, value] of Object.entries(row)) {
        const separatorIndex = key.indexOf(JOIN_ALIAS_SEPARATOR);
        const relationName = separatorIndex > 0 ? key.slice(0, separatorIndex) : null;
        if (relationName && Object.hasOwn(this._simpleJoins, relationName)) {
          if (!joinedData[relationName]) {
            joinedData[relationName] = {};
          }
          joinedData[relationName][key.slice(separatorIndex + 1)] = value;
        } else {
          mainData[key] = value;
        }
      }

      // Create main model instance
      const instance = this._instantiateRelated(BaseModel, mainData) as TInstance;

      // Attach joined data
      for (const [relationName, data] of Object.entries(joinedData)) {
        // When a LEFT JOIN finds no matching row, all joined columns are NULL
        // Only create a model instance if at least one field has a non-null value
        const hasMatchingRow =
          data && typeof data === 'object' && Object.keys(data).some(key => data[key] !== null);

        if (hasMatchingRow) {
          // Create model instance for joined data
          const joinInfo = this._simpleJoins ? this._simpleJoins[relationName] : null;
          const RelatedModel = this._getRelatedModel(relationName, joinInfo);
          (instance as Record<string, unknown>)[relationName] = this._instantiateRelated(
            RelatedModel,
            data
          );
        } else {
          // No matching row found in join
          (instance as Record<string, unknown>)[relationName] = null;
        }
      }

      processedRows.push(instance);
    }

    return processedRows;
  }

  /**
   * Execute query and return first result
   * @returns {Promise<Model|null>} First result or null
   */
  async first(): Promise<TInstance | null> {
    this.limit(1);
    const results = await this.run();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute query and return count
   * @returns {Promise<number>} Result count
   */
  async count(): Promise<number> {
    if (this._forUpdate) throw new TypeError('forUpdate() requires a row query.');
    try {
      const { sql, params } = this._buildCountQuery();
      const result = await this.dal.query(sql, params, this._transaction);

      const [row] = result.rows as Array<{ count?: string | number }>;
      return Number.parseInt(String(row?.count ?? '0'), 10);
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Calculate the average for a column.
   *
   * @param field - Column to aggregate.
   * @returns Numeric average or `null` when no rows satisfy the predicates.
   */
  async average(field: string): Promise<number | null> {
    return this._aggregateFunction('AVG', field);
  }

  /**
   * Compute an aggregate for the active query.
   *
   * @param func - SQL aggregate function identifier (e.g., `AVG`).
   * @param field - Resolved field/column name to aggregate.
   * @returns Numeric aggregate result or `null` when no rows match.
   */
  async _aggregateFunction(func: 'AVG' | 'SUM' | 'MIN' | 'MAX', field: string) {
    if (this._forUpdate) throw new TypeError('forUpdate() requires a row query.');
    try {
      const column =
        typeof field === 'string' && (field.includes('.') || field.includes('('))
          ? field
          : `${this.tableName}.${field}`;
      const { sql, params } = this._buildAggregateQuery(func, column);
      const result = await this.dal.query(sql, params, this._transaction);
      const value = result.rows[0]?.value;
      if (value === null || value === undefined) {
        return null;
      }
      const numeric = typeof value === 'number' ? value : Number(value);
      return Number.isNaN(numeric) ? null : numeric;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Perform grouped aggregations with GROUP BY.
   * Returns a map from the grouping key to the aggregate value.
   *
   * @param func - SQL aggregate function (e.g., 'COUNT', 'AVG')
   * @param options - Configuration options
   * @param options.aggregateField - Field to aggregate (required for AVG, SUM, etc.; omit for COUNT)
   * @returns Map from group key to aggregate value
   *
   * @example
   * // Count reviews per thing
   * const counts = await Review.filterWhere({})
   *   .whereIn('thingID', thingIds)
   *   .groupBy('thingID')
   *   .aggregateGrouped('COUNT');
   * // Returns: Map { 'thing-id-1' => 5, 'thing-id-2' => 3, ... }
   */
  async aggregateGrouped(
    func: 'COUNT' | 'AVG' | 'SUM' | 'MIN' | 'MAX',
    options: { aggregateField?: string } = {}
  ): Promise<Map<string, number>> {
    if (this._forUpdate) throw new TypeError('forUpdate() requires a row query.');
    try {
      if (this._groupBy.length === 0) {
        throw new Error('aggregateGrouped requires groupBy() to be called first');
      }
      if (this._groupBy.length > 1) {
        throw new Error('aggregateGrouped requires exactly one grouping column');
      }

      let aggregateColumn = '*';
      if (options.aggregateField) {
        if (options.aggregateField.includes('.') || options.aggregateField.includes('(')) {
          aggregateColumn = options.aggregateField;
        } else {
          const resolved = this._resolveFieldName(options.aggregateField);
          if (typeof resolved !== 'string') {
            throw new TypeError('aggregateGrouped requires a string field name');
          }
          aggregateColumn = `${this.tableName}.${resolved}`;
        }
      }

      const aggregateExpr =
        func === 'COUNT' ? `COUNT(${aggregateColumn})` : `${func}(${aggregateColumn})`;

      const { sql, params } = this._buildGroupedAggregateQuery(aggregateExpr);
      const result = await this.dal.query(sql, params, this._transaction);

      const resultMap = new Map<string, number>();
      for (const row of result.rows as Array<{
        group_key: string;
        aggregate_value: string | number;
      }>) {
        const key = String(row.group_key);
        const value =
          typeof row.aggregate_value === 'number'
            ? row.aggregate_value
            : Number(row.aggregate_value);
        resultMap.set(key, Number.isNaN(value) ? 0 : value);
      }

      return resultMap;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Delete records matching the query.
   *
   * Requires at least one predicate, so an unfiltered builder cannot wipe the
   * table. On models with revision tracking this is a permanent hard delete and
   * must be requested explicitly with `{ purge: true }`; matching documents are
   * removed together with their archived revisions. Use `deleteAllRevisions()`
   * for the usual soft delete.
   *
   * @param options - Delete options
   * @returns Number of rows deleted
   */
  async delete(options: DeleteOptions = {}): Promise<number> {
    const { sql, params } = this._buildDeleteQuery(options);
    try {
      const result = await this.dal.query(sql, params, options.transaction);
      return typeof result.rowCount === 'number' ? result.rowCount : 0;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Delete a record by ID, ignoring any predicates on this builder.
   *
   * On models with revision tracking this requires `{ purge: true }` and also
   * removes the document's archived revisions.
   *
   * @param id - Record ID
   * @param options - Delete options
   * @returns Number of rows deleted
   */
  async deleteById(id: string, options: DeleteOptions = {}): Promise<number> {
    const hasRevisions = this._hasRevisionFields();
    if (hasRevisions) {
      this._assertPurgeAllowed(options, 'deleteById');
    }

    const query = hasRevisions
      ? `DELETE FROM ${this.tableName} WHERE id = $1 OR _old_rev_of = $1`
      : `DELETE FROM ${this.tableName} WHERE id = $1`;

    try {
      const result = await this.dal.query(query, [id], options.transaction);
      return typeof result.rowCount === 'number' ? result.rowCount : 0;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Whether the model backing this builder carries revision fields.
   * @private
   */
  _hasRevisionFields(): boolean {
    const schema = (this.modelClass as { schema?: Record<string, unknown> } | undefined)?.schema;
    return Boolean(schema && Object.prototype.hasOwnProperty.call(schema, '_revID'));
  }

  /**
   * Throw unless a hard delete on a revision-tracked table was requested explicitly.
   * @private
   */
  _assertPurgeAllowed(options: DeleteOptions, method: string): void {
    if (options?.purge === true) {
      return;
    }

    throw new Error(
      `QueryBuilder.${method} refused to hard-delete from '${this.tableName}', which uses ` +
        'revision tracking; this would permanently erase revision history. Use ' +
        'deleteAllRevisions(user) to soft-delete, or pass { purge: true } to permanently ' +
        'remove the matching documents and all of their revisions.'
    );
  }

  /**
   * Add a WHERE condition
   * @param field - Field name
   * @param operator - Comparison operator
   * @param value - Comparison value
   * @param [options] - Predicate options
   * @returns {Object} Predicate descriptor
   * @private
   */
  _addWhereCondition(
    field: string | number | symbol,
    operator: string,
    value: unknown,
    options: PredicateOptions = {}
  ): Predicate {
    const predicate = this._createPredicate(field, operator, value, options);
    this._where.push(predicate);
    return predicate;
  }

  /**
   * Add a predicate against a column on a joined relation. This will ensure the
   * relation is joined and apply a WHERE clause to the related table using
   * camelCase field names.
   *
   * @param relationName - Relation key from the manifest
   * @param field - CamelCase field on the related model
   * @param operator - Comparison operator (defaults to '=')
   * @param value - Comparison value
   */
  whereRelated(relationName: string, field: string, operator: string, value: unknown): this {
    const joinInfo = this._getJoinInfo(relationName);
    if (!joinInfo) {
      debug.db(`Warning: Unknown relation '${relationName}' for table '${this.tableName}'`);
      return this;
    }

    if (!this._simpleJoins || !this._simpleJoins[relationName]) {
      this._addSimpleJoin(relationName);
    }

    const column = `${joinInfo.table}.${this._normalizeColumnName(field)}`;
    this._addWhereCondition(column, operator, value);
    return this;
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
  _createPredicate(
    field: string | number | symbol,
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

    const { table: explicitTable, column } = this._splitFieldReference(field);
    const tableReference = options.table || explicitTable || null;
    const resolvedColumn = this._resolvePredicateColumn(tableReference, column);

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
        predicate.valueTransform = placeholder => `${placeholder}::${options.cast}`;
      } else {
        predicate.valueTransform = placeholder => placeholder;
      }
    }

    return predicate;
  }

  /**
   * Predicate that matches no rows (e.g. membership in an empty set).
   * @private
   */
  _createMatchNothingPredicate(): RawPredicate {
    return { type: 'raw', sql: 'FALSE' };
  }

  _resolvePredicateColumn(tableReference, column) {
    if (typeof column !== 'string' || column === '*' || /[()\s]/.test(column)) {
      return column;
    }

    const normalizedTable = tableReference || null;
    const schemaNamespace =
      this.dal && typeof this.dal.schemaNamespace === 'string' ? this.dal.schemaNamespace : '';
    const unprefixedTableName =
      schemaNamespace && this.tableName.startsWith(schemaNamespace)
        ? this.tableName.slice(schemaNamespace.length)
        : this.tableName;
    const isBaseTable =
      normalizedTable === null ||
      normalizedTable === this.tableName ||
      normalizedTable === unprefixedTableName;
    if (isBaseTable) {
      return this._resolveFieldName(column);
    }

    return column;
  }

  _splitFieldReference(field) {
    if (typeof field !== 'string') {
      return { table: null, column: field };
    }

    const dotIndex = field.indexOf('.');
    if (dotIndex === -1) {
      return { table: null, column: field };
    }

    const table = field.slice(0, dotIndex);
    const column = field.slice(dotIndex + 1);
    return { table, column };
  }

  _buildWhereClause({ qualifyColumns = false } = {}): { sql: string; params: unknown[] } {
    if (!Array.isArray(this._where) || this._where.length === 0) {
      this._params = [];
      this._paramIndex = 1;
      return { sql: '', params: [] };
    }

    const params: unknown[] = [];

    const context = {
      qualifyColumns,
      defaultTable: this.tableName,
      getNextPlaceholder: () => `$${params.length + 1}`,
      params,
    };

    const fragments: string[] = [];
    for (const predicate of this._where) {
      const fragment = this._renderPredicate(predicate, context);
      if (fragment) {
        fragments.push(fragment);
      }
    }

    this._params = params;
    this._paramIndex = params.length + 1;

    return {
      sql: fragments.join(' AND '),
      params,
    };
  }

  _renderPredicate(predicate, context) {
    if (!predicate) {
      return '';
    }

    if (predicate.type === 'group') {
      const conjunction = predicate.conjunction || 'AND';
      const inner: string[] = [];
      for (const child of predicate.predicates || []) {
        const rendered = this._renderPredicate(child, context);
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
      const outerModel = this._getModelRegistry()?.get(this.tableName) ?? null;
      const outer = this.tableName.split('.').map(quoteIdentifier).join('.');
      return this._existenceSql(predicate.correlation, outerModel, outer, 0, context.params);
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

    return this._renderBasicPredicate(predicate, context);
  }

  _renderBasicPredicate(predicate, context) {
    const columnSql = this._qualifyColumn(predicate, context);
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

  _qualifyColumn(predicate, context) {
    const { column } = predicate;
    if (!column || typeof column !== 'string') {
      return column;
    }

    if (predicate.table) {
      return `${predicate.table}.${column}`;
    }

    if (!context.qualifyColumns) {
      return column;
    }

    if (column.includes('.') || column.includes('(')) {
      return column;
    }

    return `${context.defaultTable}.${column}`;
  }

  _isRevisionFilterPredicate(predicate) {
    if (!predicate) {
      return false;
    }

    if (predicate.type === 'basic') {
      return predicate.column === '_old_rev_of' || predicate.column === '_rev_deleted';
    }

    return false;
  }

  /**
   * Build SELECT query
   * @returns {{ sql: string, params: Array }} SQL query and parameters
   * @private
   */
  _buildSelectQuery(extraColumns: Record<string, string> = {}) {
    let selectClause = this._select.join(', ');

    // Replace SELECT * with explicit column list to exclude sensitive fields
    // (e.g., passwords). For models without sensitive fields, getColumnNames()
    // returns all columns, equivalent to SELECT *.
    if (this._select.includes('*')) {
      const columns = this.modelClass.getColumnNames(this._includeSensitive);
      const mainTableColumns = columns.map(col => `${this.tableName}.${col}`);

      if (this._joins.length > 0) {
        selectClause = mainTableColumns.join(', ');

        // Add columns from simple joins with prefixed aliases
        if (this._simpleJoins) {
          const joinSelects: string[] = [];
          for (const [relationName, joinInfo] of Object.entries(this._simpleJoins)) {
            if (joinInfo && joinInfo.table) {
              // Get the related model to get safe (non-sensitive) column names
              const RelatedModel = this._getRelatedModel(relationName, joinInfo);
              if (!RelatedModel) {
                throw new Error(`Related model not found for relation '${relationName}'.`);
              }
              const safeColumns = RelatedModel.getSafeColumnNames();

              // Select each safe column with a prefixed alias (e.g., creator_id, creator_display_name)
              for (const col of safeColumns) {
                joinSelects.push(
                  `${joinInfo.table}.${col} AS "${relationName}${JOIN_ALIAS_SEPARATOR}${col}"`
                );
              }
            }
          }
          if (joinSelects.length > 0) {
            selectClause += ', ' + joinSelects.join(', ');
          }
        }
      } else {
        // No joins, just list the columns
        selectClause = mainTableColumns.join(', ');
      }
    }

    const extras = Object.entries(extraColumns).map(
      ([alias, expression]) => `${expression} AS ${quoteIdentifier(alias)}`
    );
    let query = `SELECT ${[selectClause, ...extras].join(', ')} FROM ${this.tableName}`;

    if (this._joins.length > 0) {
      query += ' ' + this._joins.join(' ');
    }

    const where = this._buildWhereClause({ qualifyColumns: true });
    if (where.sql) {
      query += ' WHERE ' + where.sql;
    }

    if (this._orderBy.length > 0) {
      const qualifiedOrderBy = this._orderBy.map(orderClause => {
        if (orderClause.includes('.') || orderClause.includes('(')) {
          return orderClause;
        }
        return orderClause.replace(/^(\w+)/, `${this.tableName}.$1`);
      });
      query += ' ORDER BY ' + qualifiedOrderBy.join(', ');
    }

    // LIMIT/OFFSET are bound as parameters rather than interpolated.
    const params = [...where.params];
    if (this._limit !== null) {
      params.push(this._limit);
      query += ` LIMIT $${params.length}`;
    }

    if (this._offset !== null) {
      params.push(this._offset);
      query += ` OFFSET $${params.length}`;
    }

    if (this._forUpdate) {
      if (!this._transaction) throw new TypeError('forUpdate() requires a transaction client.');
      const relation = this.tableName.split('.').at(-1);
      query += ` FOR UPDATE OF ${relation}`;
    }

    return { sql: query, params };
  }

  /**
   * Build COUNT query
   * @returns {{ sql: string, params: Array }} SQL query and parameters
   * @private
   */
  _buildCountQuery() {
    let query = `SELECT COUNT(*) as count FROM ${this.tableName}`;

    if (this._joins.length > 0) {
      query += ` ${this._joins.join(' ')}`;
    }

    const where = this._buildWhereClause({ qualifyColumns: this._joins.length > 0 });
    if (where.sql) {
      query += ' WHERE ' + where.sql;
    }

    return { sql: query, params: where.params };
  }

  /**
   * Build an aggregate query (`AVG`, `COUNT`, etc.) for the current predicates.
   *
   * @param func - Aggregate function keyword.
   * @param column - Fully qualified column expression.
   * @returns SQL fragment plus bound params.
   */
  _buildAggregateQuery(func: string, column: string) {
    let query = `SELECT ${func}(${column}) as value FROM ${this.tableName}`;

    const where = this._buildWhereClause({ qualifyColumns: true });
    if (where.sql) {
      query += ' WHERE ' + where.sql;
    }

    return { sql: query, params: where.params };
  }

  /**
   * Build a grouped aggregate query with GROUP BY clause.
   *
   * @param aggregateExpr - Full aggregate expression (e.g., 'COUNT(*)', 'AVG(star_rating)')
   * @returns SQL fragment plus bound params
   * @private
   */
  _buildGroupedAggregateQuery(aggregateExpr: string) {
    if (this._groupBy.length === 0) {
      throw new Error('_buildGroupedAggregateQuery requires _groupBy to be set');
    }

    // Use the first GROUP BY field as the group key in the result
    const groupByField = this._groupBy[0];
    let query = `SELECT ${groupByField} as group_key, ${aggregateExpr} as aggregate_value FROM ${this.tableName}`;

    const where = this._buildWhereClause({ qualifyColumns: true });
    if (where.sql) {
      query += ' WHERE ' + where.sql;
    }

    query += ' GROUP BY ' + this._groupBy.join(', ');

    return { sql: query, params: where.params };
  }

  /**
   * Build DELETE query
   * @returns {{ sql: string, params: Array }} SQL query and parameters
   * @private
   */
  _buildDeleteQuery(options: DeleteOptions = {}) {
    const where = this._buildWhereClause();
    if (!where.sql) {
      throw new Error(
        'QueryBuilder.delete requires a WHERE clause to avoid deleting every row in the table.'
      );
    }

    if (this._hasRevisionFields()) {
      this._assertPurgeAllowed(options, 'delete');

      // Purge the matched documents together with their archived revisions so
      // no orphaned history rows are left behind.
      const query =
        `WITH purged AS (SELECT id FROM ${this.tableName} WHERE ${where.sql}) ` +
        `DELETE FROM ${this.tableName} ` +
        'WHERE id IN (SELECT id FROM purged) OR _old_rev_of IN (SELECT id FROM purged)';
      return { sql: query, params: where.params };
    }

    return { sql: `DELETE FROM ${this.tableName} WHERE ${where.sql}`, params: where.params };
  }

  async updateMatching(
    data: Partial<TData>,
    options: FilteredUpdateOptions<string> = {}
  ): Promise<FilteredUpdateResult<Record<string, unknown>>> {
    if (this._hasRevisionFields()) {
      throw new Error('Filtered updates are not supported for revisioned models.');
    }
    if (
      this._joins.length ||
      Object.keys(this._complexJoins ?? {}).length ||
      this._orderBy.length ||
      this._groupBy.length ||
      this._limit !== null ||
      this._offset !== null ||
      this._forUpdate
    ) {
      throw new Error('Filtered updates require an unpaginated root query without joins or locks.');
    }
    const where = this._buildWhereClause();
    if (!where.sql) throw new Error('Filtered updates require an explicit WHERE predicate.');
    const entries = Object.entries(data);
    if (!entries.length) throw new TypeError('Filtered updates require at least one assignment.');
    const transaction = options.transaction ?? this._transaction;
    assertTransactionClient(transaction);
    const params = [...where.params];
    const assignments = entries.map(([field, value]) => {
      const { definition, column } = this._persistedField(field, 'update');
      if (definition.isSensitive && !options.updateSensitive?.includes(field)) {
        throw new TypeError(`Updating sensitive field '${field}' requires updateSensitive.`);
      }
      if (value === undefined) throw new TypeError(`Assignment for '${field}' must be defined.`);
      params.push(definition.validate(value, field));
      return `${column} = $${params.length}`;
    });
    const returning = [...new Set(options.returning)].map(field =>
      this._returningColumn(field, 'returning')
    );
    const sql =
      `UPDATE ${this.tableName} SET ${assignments.join(', ')} WHERE ${where.sql}` +
      (returning.length ? ` RETURNING ${returning.join(', ')}` : '');
    try {
      const result = await this.dal.query(sql, params, transaction);
      return { rowCount: result.rowCount ?? 0, rows: result.rows.map(row => Object.freeze(row)) };
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Atomically increment a numeric column on rows matching the current predicate.
   *
   * @param field Model field (resolved to a DB column) to increment
   * @param amount Increment step (default: 1)
   * @param options Optional returning clause
   * @returns Rows matched/returned plus affected row count.
   */
  async increment<TRow extends JsonObject = JsonObject>(
    field: string,
    amount = 1,
    options: { returning?: string[] } = {}
  ): Promise<IncrementResult<TRow>> {
    if (!Number.isFinite(amount)) {
      throw new TypeError('QueryBuilder.increment amount must be a finite number.');
    }

    if (this._joins.length > 0) {
      throw new Error('QueryBuilder.increment does not support joined queries.');
    }

    const dbField = this._resolveFieldName(field);
    this._assertResolvedField(dbField);
    if (typeof dbField !== 'string') {
      throw new TypeError('QueryBuilder.increment requires a string column reference.');
    }

    const schema = (this.modelClass as unknown as { schema?: Record<string, unknown> }).schema;
    const fieldMappings = (this.modelClass as unknown as { _fieldMappings?: Map<string, string> })
      ._fieldMappings;

    let schemaFieldName: string | null = null;
    if (typeof field === 'string') {
      if (schema && field in schema) {
        schemaFieldName = field;
      }

      if (!schemaFieldName && fieldMappings instanceof Map) {
        for (const [schemaKey, dbKey] of fieldMappings.entries()) {
          if (dbKey === dbField || dbKey === field) {
            schemaFieldName = schemaKey;
            break;
          }
        }
      }
    }

    if (schema && schemaFieldName) {
      const columnDef = schema[schemaFieldName] as unknown;
      if (!(columnDef instanceof NumberType)) {
        throw new TypeError(
          `QueryBuilder.increment requires a numeric schema field; '${schemaFieldName}' is not numeric.`
        );
      }
    } else {
      throw new TypeError(
        `QueryBuilder.increment could not resolve schema metadata for field '${field}'.`
      );
    }

    const where = this._buildWhereClause();
    if (!where.sql) {
      throw new Error(
        'QueryBuilder.increment requires a WHERE clause to avoid full-table updates.'
      );
    }

    const params = [...where.params];
    const amountPlaceholder = `$${params.length + 1}`;
    params.push(amount);

    let query = `UPDATE ${this.tableName} SET ${dbField} = ${dbField} + ${amountPlaceholder} WHERE ${where.sql}`;

    const returningColumns = Array.isArray(options.returning) ? options.returning : [];
    if (returningColumns.length > 0) {
      const resolvedColumns = returningColumns.map(column => {
        const resolved = this._resolveFieldName(column);
        this._assertResolvedField(resolved);
        if (typeof resolved !== 'string') {
          throw new TypeError(
            'QueryBuilder.increment RETURNING requires string column references.'
          );
        }
        return resolved;
      });

      query += ` RETURNING ${resolvedColumns.join(', ')}`;
    }

    const result = await this.dal.query<TRow>(query, params);
    const rows =
      returningColumns.length > 0
        ? result.rows.map(row => remapRowToCamelCase<TRow>(row, fieldMappings))
        : [];

    return {
      rowCount: result.rowCount ?? result.rows.length,
      rows,
    };
  }

  /**
   * Get a random sample of records
   *
   * @param count - Number of records to sample
   * @returns {Promise<Array>} Array of sampled records
   */
  async sample(count = 1): Promise<TInstance[]> {
    // Add ORDER BY RANDOM() and LIMIT to get random sample
    this._orderBy = ['RANDOM()'];
    this._limit = assertRowCount(count, 'LIMIT');

    const results = await this.run();
    return results;
  }
}

export { QueryBuilder, normalizeSortDirection };
export default QueryBuilder;
