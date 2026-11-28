import { cloneRowValue } from './clone.js';
import { convertPostgreSQLError } from './errors.js';
import { createOperators, isOperatorToken } from './filter-operator.js';
import type Model from './model.js';
import type { ModelRuntime } from './model.js';
import { resolveModelLookupName } from './model-registry.js';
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
  SelectableData,
  SelectableModelData,
} from './model-types.js';
import { debug } from './runtime.js';
import {
  columnReference,
  effectivePostgresIdentifier,
  isConfiguredIdentifier,
  postgresIdentifierParts,
  quoteIdentifier,
  renderParameterCast,
} from './sql-identifiers.js';
import { SqlResultColumns } from './sql-results.js';
import {
  assertActiveTransaction,
  assertTransactionClient,
  type QueryExecutor,
} from './transaction.js';
import { ArrayType, NumberType } from './type.js';

type PredicateValue = unknown;

type IncrementResult<TRow extends JsonObject> = {
  rowCount: number;
  rows: TRow[];
};

type SortDirection = 'ASC' | 'DESC';

interface SqlTableReference {
  readonly sql: string;
  qualify(columnSql: string): string;
}

function sqlTableReference(sql: string): SqlTableReference {
  return { sql, qualify: columnSql => `${sql}.${columnSql}` };
}

function tableReferencesConflict(left: string, right: string): boolean {
  const leftParts = postgresIdentifierParts(left);
  const rightParts = postgresIdentifierParts(right);
  return (
    leftParts.at(-1) === rightParts.at(-1) &&
    (leftParts.length === 1 ||
      rightParts.length === 1 ||
      JSON.stringify(leftParts) === JSON.stringify(rightParts))
  );
}

class SqlAliases {
  private readonly reserved: Set<string>;
  private readonly generated = new Set<string>();

  constructor(references: string[] = []) {
    this.reserved = new Set(references.map(effectivePostgresIdentifier));
  }

  reserve(reference: string | undefined): void {
    if (reference) this.reserved.add(effectivePostgresIdentifier(reference));
  }

  allocate(preferred: string): string {
    let name = preferred;
    while (this.reserved.has(effectivePostgresIdentifier(name))) name += '_';
    this.reserve(name);
    this.generated.add(effectivePostgresIdentifier(name));
    return quoteIdentifier(name);
  }

  isGenerated(reference: string): boolean {
    return this.generated.has(effectivePostgresIdentifier(reference));
  }

  copy(): SqlAliases {
    const copy = new SqlAliases();
    for (const name of this.reserved) copy.reserved.add(name);
    for (const name of this.generated) copy.generated.add(name);
    return copy;
  }
}

interface JoinedTarget {
  reference: string;
  present: string;
}

type FilterSemantics = 'batch' | 'correlated';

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
  targetConditionKind: 'equality' | 'custom';
  junctionConditionKind?: 'equality' | 'custom';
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
  limitStrategy: 'window' | 'lateral';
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
    | (Extract<Data[Field], readonly unknown[]> extends never
        ? readonly NonNullable<Data[Field]>[]
        : never)
    | null;
};

type CorrelatedLiteral<Data extends JsonObject> = {
  [Field in keyof Data]?: FilterWhereLiteral<Data, FilterWhereOperators<Data>>[Field] | null;
};

const correlationOperators = ['=', '<>', '<', '<=', '>', '>=', 'IS NOT DISTINCT FROM'] as const;
type CorrelationOperator = (typeof correlationOperators)[number];
type CorrelationFields<Data> = Extract<keyof Data, string>;
type CorrelationField<Data> =
  | CorrelationFields<Data>
  | {
      coalesce: readonly [
        CorrelationFields<Data>,
        CorrelationFields<Data>,
        ...CorrelationFields<Data>[],
      ];
    };

export interface CorrelatedQueryOptions<
  Inner extends JsonObject,
  Outer extends JsonObject,
  InnerComparison extends JsonObject = Inner,
> {
  correlate: readonly [
    readonly [CorrelationField<InnerComparison>, CorrelationOperator, CorrelationField<Outer>],
    ...(readonly [
      CorrelationField<InnerComparison>,
      CorrelationOperator,
      CorrelationField<Outer>,
    ])[],
  ];
  filterWhere?: CorrelatedLiteral<Inner>;
  revisionData?: CorrelatedLiteral<RevisionFieldMap>;
  includeStale?: boolean;
  includeDeleted?: boolean;
  not?: boolean;
}

export type ModelCorrelationOptions<Target, Outer extends JsonObject> = CorrelatedQueryOptions<
  PersistedModelData<Target>,
  Outer,
  SelectableModelData<Target>
>;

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
 * Builder interface passed to `_apply` callbacks in join options.
 *
 * The callback is run once against a builder that records these calls; the
 * recorded arguments then shape the batch query for the related records:
 * - `filterWhere` / `filter` - equality filters, with bare-array membership for scalar fields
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
    options: ModelCorrelationOptions<Target, Data>
  ): this;
  without(fields: string | string[]): this;
  limit(count: number, options?: { strategy?: 'window' | 'lateral' }): this;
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
  _joinedTargets?: Record<string, JoinedTarget>;
  _aliases?: SqlAliases;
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
    options: ModelCorrelationOptions<Target, SelectableData<TData, TInstance>>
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
    const results = new SqlResultColumns();
    const read = results.select(
      fields,
      field => `${this.tableName}.${this._readableColumn(field, 'select')}`
    );
    const snapshot = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    return snapshot._compileProjection(results.sql, read);
  }

  _projectRelations(
    fields: readonly string[],
    relations: Record<
      string,
      { fields: readonly string[]; includeSensitive?: readonly string[] } | undefined
    >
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
    snapshot._joinedTargets = { ...this._joinedTargets };
    snapshot._aliases = this._aliasAllocator().copy();
    snapshot._simpleJoins = Object.assign(Object.create(null), this._simpleJoins);
    const rootFields = [...new Set(fields)];
    const results = new SqlResultColumns();
    const readRoot = results.select(
      rootFields,
      field => `${this.tableName}.${this._readableColumn(field, 'selectRelated')}`
    );
    const requested = Object.entries(relations).flatMap(([name, selection]) =>
      selection === undefined ? [] : [{ name, selection, join: snapshot._getJoinInfo(name) }]
    );
    const readers = requested.map(({ name, selection, join }, index) => {
      if (rootFields.includes(name))
        throw new TypeError(`Projection field '${name}' clashes with a relation.`);
      if (!join || join.cardinality !== 'one') {
        throw new TypeError(
          `selectRelated() requires a declared to-one relation; received '${name}'.`
        );
      }
      if (!selection.fields.length) throw new TypeError(`Select at least one field on '${name}'.`);
      const target = snapshot._getRelatedModel(name, join);
      if (!target) throw new Error(`Related model not found for relation '${name}'.`);
      let joined = snapshot._joinedTargets?.[name];
      if (!Object.hasOwn(snapshot._simpleJoins ?? {}, name)) {
        joined = snapshot._inlineJoinConflict(join)
          ? snapshot._addInlineJoin(join, { name, index })
          : snapshot._addSimpleJoin(name);
      }
      const { reference, present } = joined!;

      const marker = results.add(`(${present})`);
      const readFields = results.select(selection.fields, field => {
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
        return columnReference(target._getDbFieldName(field), 'configured-identifier', reference);
      });
      return {
        name,
        read: (row: JsonObject) => (row[marker] ? Object.freeze(readFields(row)) : null),
      };
    });
    if (!results.sql.length) throw new TypeError('selectRelated() requires at least one field.');
    return snapshot._compileProjection(results.sql, row =>
      Object.fromEntries([
        ...Object.entries(readRoot(row)),
        ...readers.map(({ name, read }) => [name, read(row)]),
      ])
    );
  }

  _aliasAllocator(): SqlAliases {
    return (this._aliases ??= new SqlAliases([this.tableName]));
  }

  _reserveDeclaredJoinTables(aliases: SqlAliases): RelationJoinInfo[] {
    const declared = this.modelClass
      .getRelations()
      .flatMap(({ name }) => this._getJoinInfo(name) ?? []);
    for (const join of declared) {
      aliases.reserve(join.table);
      aliases.reserve(join.joinTable);
    }
    return declared;
  }

  _buildJoinedTarget(
    join: RelationJoinInfo,
    reference = join.table
  ): JoinedTarget & { source: string } {
    const source = reference === join.table ? join.table : `${join.table} AS ${reference}`;
    if (join.targetConditionKind === 'equality') {
      return {
        source,
        reference,
        present: `${columnReference(join.targetColumn, 'configured-sql', reference)} IS NOT NULL`,
      };
    }
    // Reserve identifiers used by ON as well as modeled columns: custom SQL can
    // reference database columns that are absent from the model schema.
    const aliases = this._aliasAllocator();
    const declared = this._reserveDeclaredJoinTables(aliases);
    const conditions = [
      join.condition,
      ...declared.flatMap(info => [
        info.condition,
        ...(info.joinTableOn ? [info.joinTableOn] : []),
      ]),
    ];
    const marker = aliases.allocate('__rev_dal_marker');
    const columnNames = new SqlAliases([
      ...this.modelClass.getColumnNames(this.modelClass.getSensitiveFieldNames()),
      ...conditions.flatMap(
        condition => condition.match(/"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9$]*/g) ?? []
      ),
    ]);
    const markerColumn = columnNames.allocate('__rev_dal_present');
    return {
      source: `${source} CROSS JOIN (SELECT TRUE AS ${markerColumn}) AS ${marker}`,
      reference,
      present: `${marker}.${markerColumn} IS TRUE`,
    };
  }

  _addInlineJoin(join: RelationJoinInfo, alias?: { name: string; index: number }): JoinedTarget {
    const aliases = this._aliasAllocator();
    aliases.reserve(join.table);
    aliases.reserve(join.joinTable);

    let targetReference = join.table;
    let junctionSource = join.joinTable;
    let junctionCondition = join.joinTableOn;
    let condition = join.condition;

    if (alias) {
      if (join.joinTable && join.junctionConditionKind !== 'equality') {
        throw new Error(`Cannot alias relation '${alias.name}' with a custom junction condition.`);
      }
      if (join.targetConditionKind !== 'equality') {
        throw new Error(`Cannot alias relation '${alias.name}' with a custom join condition.`);
      }
      this._reserveDeclaredJoinTables(aliases);
      targetReference = aliases.allocate(`__rev_dal_relation_${alias.index}`);
      const column = (reference: string, field: string) =>
        columnReference(field, 'configured-sql', reference);
      let source = column(this.tableName, join.sourceColumn);
      if (join.joinTable && join.joinTableSourceColumn && join.joinTableTargetColumn) {
        const junctionReference = aliases.allocate(`__rev_dal_junction_${alias.index}`);
        junctionSource = `${join.joinTable} AS ${junctionReference}`;
        junctionCondition = `${source} = ${column(junctionReference, join.joinTableSourceColumn)}`;
        source = column(junctionReference, join.joinTableTargetColumn);
      }
      condition = `${source} = ${column(targetReference, join.targetColumn)}`;
    }

    const target = this._buildJoinedTarget(join, targetReference);
    if (junctionSource && junctionCondition) {
      this._joins.push(`LEFT JOIN ${junctionSource} ON ${junctionCondition}`);
    }
    if (join.hasRevisions) {
      if (join.targetConditionKind === 'custom') condition = `(${condition})`;
      condition += ` AND ${target.reference}._old_rev_of IS NULL AND (${target.reference}._rev_deleted IS NULL OR ${target.reference}._rev_deleted = false)`;
    }
    this._joins.push(`LEFT JOIN ${target.source} ON ${condition}`);
    return target;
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
    const execute = async ({ sql, params }: { sql: string; params: unknown[] }) => {
      try {
        const result = await snapshot._query(sql, cloneRowValue(params));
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
    return { definition, column };
  }

  _readableColumn(field: string, operation: string): string {
    const { definition, column } = this._persistedField(field, operation);
    if (definition.isSensitive && !this._includeSensitive.includes(field)) {
      throw new TypeError(`${operation}('${field}') requires includeSensitive('${field}').`);
    }
    return columnReference(column, 'configured-identifier');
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

    const valueTransform = placeholder => `(${renderParameterCast(placeholder, cast)})`;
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
    if (typeof field === 'string') {
      if (isConfiguredIdentifier(field)) {
        const column = this._resolveFieldName(field);
        expression = columnReference(
          String(column),
          'configured-sql',
          this._rootTableReference().sql
        );
      } else if (!field.includes('(')) {
        const { table, column } = this._splitFieldReference(field);
        const resolvedColumn = this._resolvePredicateColumn(table || null, column);
        expression = table ? `${table}.${resolvedColumn}` : resolvedColumn;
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
      return this._joinedTargets?.[relationName]; // Already joined (e.g. by whereRelated)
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

    const target = this._addInlineJoin(joinInfo);
    (this._joinedTargets ??= {})[relationName] = target;

    // Mark this relation for result processing
    if (!this._simpleJoins) {
      this._simpleJoins = {};
    }
    this._simpleJoins[relationName] = joinInfo;
    return target;
  }

  /**
   * Explain why a relation's tables can't be joined inline into this query,
   * or return null if they can. Joined tables are referenced by name rather
   * than by alias, so each table may appear only once.
   * @private
   */
  _inlineJoinConflict(joinInfo: RelationJoinInfo): string | null {
    const joined = [this.tableName];
    for (const info of Object.values(this._simpleJoins ?? {})) {
      joined.push(info.table);
      if (info.joinTable) joined.push(info.joinTable);
    }

    for (const table of [joinInfo.table, joinInfo.joinTable]) {
      if (!table) continue;
      if (this._aliases?.isGenerated(table))
        return `'${table}' conflicts with a generated join alias`;
      if (joined.some(reference => tableReferencesConflict(reference, table))) {
        return tableReferencesConflict(table, this.tableName)
          ? `it refers back to '${table}', the table being queried`
          : `'${table}' is already joined by another relation`;
      }
      joined.push(table);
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
        targetConditionKind:
          targetCondition ===
          `${joinTableName}.${throughTargetKey} = ${targetTableName}.${targetColumn}`
            ? 'equality'
            : 'custom',
        junctionConditionKind:
          joinTableOn === `${this.tableName}.${sourceColumn} = ${joinTableName}.${throughSourceKey}`
            ? 'equality'
            : 'custom',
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
      targetConditionKind:
        directCondition === `${this.tableName}.${sourceColumn} = ${targetTableName}.${targetColumn}`
          ? 'equality'
          : 'custom',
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

  _rootTableReference(): SqlTableReference {
    return sqlTableReference(this.tableName);
  }

  async _query<TRow extends JsonObject = JsonObject>(
    sql: string,
    params?: unknown[],
    transaction: QueryExecutor | null | undefined = this._transaction
  ) {
    if (this._forUpdate) await assertActiveTransaction(transaction ?? undefined);
    return this.dal.query<TRow>(sql, params, transaction);
  }

  async _runRows(extraColumns: Record<string, string> = {}) {
    try {
      const { sql, params, inlineResults } = this._buildSelectQuery(extraColumns);
      const result = await this._query(sql, params);
      const aliases = Object.keys(extraColumns);
      const metadata = aliases.length
        ? result.rows.map(row => {
            const extra = Object.fromEntries(aliases.map(alias => [alias, row[alias]]));
            for (const alias of aliases) delete row[alias];
            return extra;
          })
        : [];
      const rows = await this._processResults(result.rows, inlineResults);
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
    if (this._joins.length) {
      throw new TypeError(
        'Composite cursor pagination cannot use inline joins; use whereExists() to filter roots and batch joins to load relations.'
      );
    }
    const snapshot = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    snapshot._where = [...this._where];
    const table = this._rootTableReference();
    const timestamp = table.qualify(this._readableColumn(cursorField, 'chronologicalFeed'));
    const tie = table.qualify(this._readableColumn(tieBreaker, 'chronologicalFeed'));
    // Inspect the database type: a model's string/number declaration cannot
    // establish whether PostgreSQL's text output preserves the cursor boundary.
    const description = await this._query(`SELECT ${tie} FROM ${table.sql} LIMIT 0`);
    const typeId = description.fields[0]?.dataTypeID;
    // bool, int8, int2, int4, text, bpchar, varchar, numeric, uuid.
    const exactTextTypes = new Set([16, 20, 21, 23, 25, 1042, 1043, 1700, 2950]);
    if (!exactTextTypes.has(typeId)) {
      throw new TypeError(
        'Composite tie-breaker has an unsupported database type; use text, UUID, integer, numeric, or boolean.'
      );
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
    const results = new SqlResultColumns(this.modelClass.getColumnNames(this._includeSensitive));
    const timestampAlias = results.add(`to_json(${timestamp}) #>> '{}'`);
    const tieAlias = results.add(`${tie}::text`);
    const { rows, metadata } = await snapshot._runRows(results.expressions);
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

    const relatedModel = this._getRelatedModel(relationName, joinInfo);
    const spec = recordJoinApply(joinSpec._apply, relatedModel?.schema);
    // A wildcard fallback needs PostgreSQL's actual result names before metadata
    // aliases can be reserved. Registered models normally supply these names.
    const wildcardColumns = !relatedModel?.getSafeColumnNames().length
      ? (await this._query(`SELECT * FROM ${joinInfo.table} LIMIT 0`)).fields.map(field =>
          quoteIdentifier(field.name)
        )
      : [];

    const { query, params, joinSourceAlias, joinRankAlias, omitAfterQuery } =
      this._buildComplexJoinQuery(relationName, joinInfo, sourceValues, spec, wildcardColumns);

    const relatedResult = await this._query(query, params);
    const groupedRows = this._groupRelatedRows(
      relatedResult.rows,
      joinSourceAlias,
      joinRankAlias,
      omitAfterQuery
    );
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
    const column = persisted || mapped !== field ? mapped : this._normalizeColumnName(field);
    if (typeof column !== 'string' || !isConfiguredIdentifier(column)) {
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
      columnReference(this._correlationColumn(model, name), 'configured-identifier', alias);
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
    const innerModel = this._getModelRegistry()?.get(resolveModelLookupName(model));
    if (!outerModel || !innerModel)
      throw new TypeError('Correlated queries require registered models.');
    if (!Array.isArray(options.correlate) || options.correlate.length === 0) {
      throw new TypeError('Correlated queries require at least one field comparison.');
    }
    const innerAlias = new SqlAliases([outerAlias]).allocate(`_correlated_${index}`);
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
    if (revisioned) {
      if (!options.includeStale) clauses.push(`${innerAlias}._old_rev_of IS NULL`);
      if (!options.includeDeleted) clauses.push(`${innerAlias}._rev_deleted = false`);
    }
    const filters = [
      ...Object.entries(options.filterWhere ?? {}),
      ...Object.entries(options.revisionData ?? {}),
    ];
    clauses.push(
      ...this._batchFilterSql(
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
  _buildComplexJoinQuery(
    relationName: string,
    joinInfo: RelationJoinInfo,
    sourceValues: unknown[],
    spec: JoinApplySpec | null = null,
    wildcardColumns: string[] = []
  ) {
    const params: unknown[] = [sourceValues];
    const nextParam = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };

    const targetAlias = '_join_target';
    const throughAlias = '_join_through';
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
        .map(column => columnReference(column, 'configured-sql', targetAlias));
    } else {
      selectList = [`${targetAlias}.*`];
      omitAfterQuery = spec?.without ?? [];
    }

    const metadata = new SqlResultColumns([...safeColumns, ...wildcardColumns]);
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
        ...this._batchFilterSql(filters, targetAlias, resolve, params, 'batch', arrayColumns)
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

    const joinSourceAlias = metadata.add(sourceExpr);
    let joinRankAlias: string | undefined;
    const columns = [...selectList, ...metadata.sql];
    const order = orderSql ? ` ORDER BY ${orderSql}` : '';
    const where = (sourceFilter: string) =>
      ` WHERE ${[sourceFilter, ...whereClauses].join(' AND ')}`;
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

    return { query, params, joinSourceAlias, joinRankAlias, omitAfterQuery };
  }

  _groupRelatedRows(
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
  async _processResults(
    rows: Array<Record<string, unknown>>,
    inlineResults?: {
      columns: SqlResultColumns;
      relations: Array<{ name: string; present: string; read: (row: JsonObject) => JsonObject }>;
    }
  ): Promise<TInstance[]> {
    const BaseModel = this.modelClass as QueryModel<TData, TVirtual, TInstance, TRelations> &
      typeof Model;
    return rows.map(row => {
      const main = { ...row };
      for (const alias of Object.keys(inlineResults?.columns.expressions ?? {})) delete main[alias];
      const instance = this._instantiateRelated(BaseModel, main) as TInstance;
      for (const relation of inlineResults?.relations ?? []) {
        const model = this._getRelatedModel(relation.name, this._simpleJoins?.[relation.name]);
        (instance as Record<string, unknown>)[relation.name] =
          row[relation.present] === true
            ? this._instantiateRelated(model, relation.read(row))
            : null;
      }
      return instance;
    });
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
      const result = await this._query(sql, params);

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
      const result = await this._query(sql, params);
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
      const result = await this._query(sql, params);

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
    const transaction = options.transaction ?? this._transaction;
    assertTransactionClient(transaction);
    const { sql, params } = this._buildDeleteQuery(options);
    try {
      const result = await this._query(sql, params, transaction);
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
    const transaction = options.transaction ?? this._transaction;
    assertTransactionClient(transaction);
    const hasRevisions = this._hasRevisionFields();
    if (hasRevisions) {
      this._assertPurgeAllowed(options, 'deleteById');
    }

    const query = hasRevisions
      ? `DELETE FROM ${this.tableName} WHERE id = $1 OR _old_rev_of = $1`
      : `DELETE FROM ${this.tableName} WHERE id = $1`;

    try {
      const result = await this._query(query, [id], transaction);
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
        predicate.valueTransform = placeholder => renderParameterCast(placeholder, options.cast);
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
      const outer = this._rootTableReference().sql;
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
    const rootTable = this._rootTableReference();
    let selectClause = this._select.join(', ');
    let inlineResults:
      | {
          columns: SqlResultColumns;
          relations: Array<{
            name: string;
            present: string;
            read: (row: JsonObject) => JsonObject;
          }>;
        }
      | undefined;

    // Replace SELECT * with explicit column list to exclude sensitive fields
    // (e.g., passwords). For models without sensitive fields, getColumnNames()
    // returns all columns, equivalent to SELECT *.
    if (this._select.includes('*')) {
      const columns = this.modelClass.getColumnNames(this._includeSensitive);
      const mainTableColumns = columns.map(col =>
        columnReference(col, 'configured-sql', rootTable.sql)
      );

      if (this._joins.length > 0) {
        selectClause = mainTableColumns.join(', ');

        // Add columns from simple joins with prefixed aliases
        if (this._simpleJoins) {
          const results = new SqlResultColumns([...columns, ...Object.keys(extraColumns)]);
          inlineResults = { columns: results, relations: [] };
          for (const [name, join] of Object.entries(this._simpleJoins)) {
            const model = this._getRelatedModel(name, join);
            if (!model) throw new Error(`Related model not found for relation '${name}'.`);
            const safe = model.getSafeColumnNames();
            // Model constructors consume configured storage keys; PostgreSQL
            // result-name folding applies only to SQL references, not these keys.
            const target = this._joinedTargets![name];
            const read = results.select(safe, column =>
              columnReference(column, 'configured-sql', target.reference)
            );
            const present = results.add(target.present);
            inlineResults.relations.push({ name, read, present });
          }
          if (results.sql.length) selectClause += ', ' + results.sql.join(', ');
        }
      } else {
        // No joins, just list the columns
        selectClause = mainTableColumns.join(', ');
      }
    }

    const extras = Object.entries(extraColumns).map(
      ([alias, expression]) => `${expression} AS ${quoteIdentifier(alias)}`
    );
    let query = `SELECT ${[selectClause, ...extras].join(', ')} FROM ${rootTable.sql}`;

    if (this._joins.length > 0) {
      query += ' ' + this._joins.join(' ');
    }

    const where = this._buildWhereClause({ qualifyColumns: true });
    if (where.sql) {
      query += ' WHERE ' + where.sql;
    }

    if (this._orderBy.length > 0) {
      query += ' ORDER BY ' + this._orderBy.join(', ');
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
      const relation = quoteIdentifier(effectivePostgresIdentifier(this.tableName));
      query += ` FOR UPDATE OF ${relation}`;
    }

    return { sql: query, params, inlineResults };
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
      return `${columnReference(column, 'configured-identifier')} = $${params.length}`;
    });
    const results = new SqlResultColumns();
    const read = results.select(options.returning ?? [], field =>
      this._readableColumn(field, 'returning')
    );
    const returning = results.sql;
    const sql =
      `UPDATE ${this.tableName} SET ${assignments.join(', ')} WHERE ${where.sql}` +
      (returning.length ? ` RETURNING ${returning.join(', ')}` : '');
    try {
      const result = await this._query(sql, params, transaction);
      return {
        rowCount: result.rowCount ?? 0,
        rows: result.rows.map(row => Object.freeze(read(row))),
      };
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

    const counter = columnReference(dbField, 'configured-sql');
    let query = `UPDATE ${this.tableName} SET ${counter} = ${counter} + ${amountPlaceholder} WHERE ${where.sql}`;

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

    const result = await this._query<TRow>(query, params);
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
