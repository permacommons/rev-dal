import { convertPostgreSQLError } from './errors.js';
import { type CompiledExpression, ExpressionReference } from './expression.js';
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
  PersistedSelectableModelData,
  ProjectedQuery,
  RelationOrderOptions,
  RevisionFieldMap,
  RevisionPerDocumentOptions,
  RowLockOptions,
  SelectableData,
  SelectableModelData,
} from './model-types.js';
import type { SqlTableReference } from './query/aliases.js';
import { SqlAliases, sqlTableReference } from './query/aliases.js';
import { captureStatement, type StatementCapture } from './query/capture.js';
import { assertClaimKey, buildClaimUpdate } from './query/claim-update.js';
import { buildDistinctOn } from './query/distinct-on.js';
import { runCompositeFeed } from './query/feed.js';
import type {
  CorrelationField,
  CorrelationFields,
  CorrelationSpec,
  FilterSemantics,
  JoinApplySpec,
} from './query/join-execution.js';
import {
  assignJoinResults,
  batchFilterSql,
  batchRevisionGuards,
  buildComplexJoinQuery,
  correlationColumn,
  correlationExpression,
  correlationOperators,
  existenceSql,
  extractJoinSourceValues,
  getRowValue,
  groupRelatedRows,
  instantiateRelated,
  processComplexJoin,
  resolveJoinColumn,
} from './query/join-execution.js';
import type { ComplexJoinSpec, JoinedTarget, RelationJoinInfo } from './query/join-planning.js';
import {
  addComplexJoin,
  addInlineJoin,
  addSimpleJoin,
  aliasAllocator,
  buildJoinedTarget,
  getJoinInfo,
  getPersistedRelationField,
  getRelatedModel,
  getRelationExpressionField,
  getTableName,
  inlineJoinConflict,
  processJoin,
  reserveDeclaredJoinTables,
  resolveTableReference,
} from './query/join-planning.js';
import type { SortDirection } from './query/options.js';
import { assertRowCount, normalizeSortDirection } from './query/options.js';
import type {
  BasicPredicate,
  GroupPredicate,
  Predicate,
  PredicateOptions,
  RawPredicate,
} from './query/predicates.js';
import {
  buildWhereClause,
  createPredicate,
  qualifyColumn,
  renderBasicPredicate,
  renderPredicate,
} from './query/predicates.js';
import { compileProjection, project, projectRelations } from './query/projection.js';
import { debug } from './runtime.js';
import {
  columnReference,
  configuredIdentifierParts,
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
import { NumberType } from './type.js';

type IncrementResult<TRow extends JsonObject> = {
  rowCount: number;
  rows: TRow[];
};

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
type CorrelationOperator = (typeof correlationOperators)[number];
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
  PersistedSelectableModelData<Target>
>;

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
const AGGREGATE_FUNCTIONS = new Set(['COUNT', 'AVG', 'SUM', 'MIN', 'MAX']);

/** Comparisons `whereRelated()` accepts; the value is always a bound parameter. */
const RELATED_COMPARISONS = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  'LIKE',
  'NOT LIKE',
  'ILIKE',
  'NOT ILIKE',
  'IS',
  'IS NOT',
]);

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
  _distinctOn: string[] = [];
  _limit: number | null;
  _offset: number | null;
  _params: unknown[];
  _paramIndex: number;
  _includeSensitive: string[];
  _groupBy: string[];
  /** Field names passed to groupBy(), checked for sensitivity by aggregates. */
  _groupByFields: string[];
  /** How each relation named in getJoin() is loaded. */
  _joinShapes: Record<string, 'instances' | 'fields'> = Object.create(null);
  _joinSpecs?: Array<Record<string, unknown>>;
  _simpleJoins?: Record<string, RelationJoinInfo>;
  _joinedTargets?: Record<string, JoinedTarget>;
  _aliases?: SqlAliases;
  _complexJoins?: Record<string, ComplexJoinSpec>;
  _transaction?: QueryExecutor;
  _forUpdate = false;
  _skipLocked = false;
  /** Set on a copy made by `toSQL()`: statements are recorded, not sent. */
  _capture?: StatementCapture;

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
    this._groupByFields = [];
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

  forUpdate({ skipLocked = false }: RowLockOptions = {}): this {
    if (typeof skipLocked !== 'boolean') throw new TypeError('skipLocked must be a boolean.');
    this._forUpdate = true;
    this._skipLocked = skipLocked;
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

  _project(fields: readonly string[]): ProjectedQuery<Record<string, unknown>> {
    return project(this, fields);
  }

  _projectRelations(
    fields: readonly string[],
    relations: Record<
      string,
      { fields: readonly string[]; includeSensitive?: readonly string[] } | undefined
    >
  ): ProjectedQuery<Record<string, unknown>> {
    return projectRelations(this, fields, relations);
  }

  _aliasAllocator(): SqlAliases {
    return aliasAllocator(this);
  }

  _reserveDeclaredJoinTables(aliases: SqlAliases): RelationJoinInfo[] {
    return reserveDeclaredJoinTables(this, aliases);
  }

  _buildJoinedTarget(
    join: RelationJoinInfo,
    reference = join.table
  ): JoinedTarget & { source: string } {
    return buildJoinedTarget(this, join, reference);
  }

  _addInlineJoin(join: RelationJoinInfo, alias?: { name: string; index: number }): JoinedTarget {
    return addInlineJoin(this, join, alias);
  }

  _compileProjection(
    columns: string[],
    read: (row: JsonObject) => JsonObject
  ): ProjectedQuery<JsonObject> {
    return compileProjection(this, columns, read);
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

  /**
   * Resolve a model field name given to a public builder method to its
   * column. Only persisted schema fields, including revision fields on
   * revisioned models, are accepted; column names and expressions are not.
   */
  _fieldColumn(field: unknown, operation: string): string {
    if (typeof field !== 'string') {
      throw new TypeError(`${operation}() requires a model field name.`);
    }
    // rev-dal treats `id` as the primary key, so lookups by id work even when
    // the manifest does not declare it.
    if (field === 'id' && !Object.hasOwn(this.modelClass.schema, 'id')) {
      return String(this._resolveFieldName('id'));
    }
    return this._persistedField(field, operation).column;
  }

  /**
   * Resolve a column of a related table that has no registered model, which
   * has no schema to check against: a plain name, converted from camelCase.
   */
  _unmodeledColumn(field: unknown, operation: string): string {
    const column = typeof field === 'string' ? this._normalizeColumnName(field) : '';
    if (!isConfiguredIdentifier(column)) {
      throw new TypeError(
        `${operation}() requires a column name for a relation without a registered model; received '${String(field)}'.`
      );
    }
    return column;
  }

  /**
   * Accept a field or column name given to a legacy builder method: a plain
   * identifier, which field mappings may still resolve. Expressions and
   * qualified references are rejected.
   */
  _plainField(field: unknown, operation: string): string {
    if (typeof field !== 'string' || !isConfiguredIdentifier(field)) {
      throw new TypeError(
        `${operation}() requires a field or column name; received '${String(field)}'.`
      );
    }
    return field;
  }

  /** The expression field of this model with the given name, if declared. */
  _expressionField(field: unknown): CompiledExpression | undefined {
    if (typeof field !== 'string') return undefined;
    return (
      this.modelClass as { getExpressionField?: (name: string) => CompiledExpression | undefined }
    ).getExpressionField?.(field);
  }

  /**
   * Resolve a field named in a predicate: a persisted field's column, or a
   * reference to an expression field rendered against the root table.
   */
  _filterOperand(field: unknown, operation: string): string | ExpressionReference {
    const expression = this._expressionField(field);
    return expression ? new ExpressionReference(expression) : this._fieldColumn(field, operation);
  }

  /**
   * Resolve a field to SQL qualified with the root table name: a persisted
   * column or an expression field. Used for grouping and aggregates.
   */
  _rootFieldSql(field: unknown, operation: string): string {
    const expression = this._expressionField(field);
    return expression
      ? expression.render(this.tableName)
      : `${this.tableName}.${this._fieldColumn(field, operation)}`;
  }

  /**
   * Resolve a selected field to SQL qualified with the root table name,
   * requiring `includeSensitive()` for sensitive fields and expressions.
   */
  _readableSql(field: string, operation: string): string {
    const expression = this._expressionField(field);
    if (!expression) return `${this.tableName}.${this._readableColumn(field, operation)}`;
    if (expression.isSensitive && !this._includeSensitive.includes(field)) {
      throw new TypeError(
        `${operation}('${field}') requires includeSensitive('${field}'), since it reads a sensitive field.`
      );
    }
    return expression.render(this.tableName);
  }

  /**
   * Require `includeSensitive()` for a sensitive field or expression whose
   * values a query returns, such as a group key or an aggregated field.
   */
  _assertReadable(field: string, operation: string): void {
    const expression = this._expressionField(field);
    const sensitive = expression
      ? expression.isSensitive
      : Boolean(this.modelClass.schema[field]?.isSensitive);
    if (sensitive && !this._includeSensitive.includes(field)) {
      throw new TypeError(`${operation}('${field}') requires includeSensitive('${field}').`);
    }
  }

  /**
   * Resolve a root field or a `relation.field` path on a declared to-one
   * relation to a qualified column, for ordering and DISTINCT ON.
   */
  _orderColumn(field: unknown, operation: string): string {
    if (
      typeof field === 'string' &&
      field.includes('.') &&
      !Object.hasOwn(this.modelClass.schema, field)
    ) {
      const [relation, relatedField, ...extra] = field.split('.');
      const expression = extra.length
        ? undefined
        : this._relatedOrderColumn(relation, relatedField);
      if (!expression) {
        throw new TypeError(
          `${operation}() requires a persisted field on a to-one relation; received '${field}'.`
        );
      }
      return expression;
    }
    const expression = this._expressionField(field);
    if (expression) return expression.render(this._rootTableReference().sql);
    return this._rootTableReference().qualify(this._fieldColumn(field, operation));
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
    this._addWhereCondition(this._fieldColumn(field, 'contains'), '@>', values, {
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
    this._addWhereCondition(this._plainField(field, 'containsJsonb'), '@>', value, {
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
    this._addWhereCondition(this._plainField(field, 'hasFields'), '?', key);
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
  whereIn(
    field: string | ExpressionReference,
    values: unknown[],
    { cast }: { cast?: string } = {}
  ): this {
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
    const operand =
      field instanceof ExpressionReference ? field : this._plainField(field, 'whereIn');
    this._addWhereCondition(operand, '= ANY', values, { valueTransform });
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

  distinctOn(...fields: [string, ...string[]]): this {
    this._assertNoDistinctOn('distinctOn');
    if (!fields.length) throw new TypeError('distinctOn() requires at least one field.');
    this._distinctOn = [
      ...new Set(
        fields.map(field => {
          if (typeof field !== 'string')
            throw new TypeError('distinctOn() requires model field names.');
          return this._orderColumn(field, 'distinctOn');
        })
      ),
    ];
    return this;
  }

  revisionPerDocument({ order = 'first', documentIds }: RevisionPerDocumentOptions = {}): this {
    this._assertNoDistinctOn('revisionPerDocument');
    if (!this._hasRevisionFields()) {
      throw new TypeError('revisionPerDocument() requires a revisioned model.');
    }
    if (order !== 'first' && order !== 'last') {
      throw new TypeError("revisionPerDocument() order must be 'first' or 'last'.");
    }
    if (
      documentIds !== undefined &&
      (!Array.isArray(documentIds) || documentIds.some(id => typeof id !== 'string'))
    ) {
      throw new TypeError('revisionPerDocument() documentIds must be an array of strings.');
    }
    const root = this._rootTableReference();
    const id = this._readableColumn('id', 'revisionPerDocument');
    const document = `COALESCE(${root.qualify('_old_rev_of')}, ${root.qualify(id)})`;
    this._distinctOn = [document];
    const direction = order === 'first' ? 'ASC' : 'DESC';
    this._orderBy = [
      `${document} ASC`,
      `${root.qualify('_rev_date')} ${direction}`,
      `${root.qualify('_rev_id')} ${direction}`,
      ...this._orderBy,
    ];
    if (documentIds !== undefined) {
      this._where.push({
        type: 'basic',
        column: document,
        operator: '= ANY',
        value: [...documentIds],
        valueTransform: placeholder => `(${placeholder})`,
      });
    }
    return this;
  }

  _assertNoDistinctOn(operation: string): void {
    if (this._distinctOn.length) {
      throw new TypeError(`${operation}() cannot be combined with DISTINCT ON.`);
    }
  }

  _relatedOrderColumn(
    relation: string,
    field: string,
    join = this._getJoinInfo(relation)
  ): string | undefined {
    if (join?.cardinality !== 'one') return undefined;
    const target = this._getRelatedModel(relation, join);
    const persisted = getPersistedRelationField(target, field);
    const expression = persisted ? undefined : getRelationExpressionField(target, field);
    if (!persisted && !expression) return undefined;

    const joined = this._addSimpleJoin(relation);
    return expression
      ? expression.render(joined!.reference)
      : columnReference(persisted!.column, 'configured-identifier', joined!.reference);
  }

  /**
   * Add ORDER BY clause
   * @param field - Field to order by
   * @param direction - Sort direction (ASC/DESC)
   * @returns {QueryBuilder} This instance for chaining
   */
  orderBy(field: string, direction: SortDirection = 'ASC') {
    const normalizedDirection = normalizeSortDirection(direction);
    this._orderBy.push(`${this._orderColumn(field, 'orderBy')} ${normalizedDirection}`);
    return this;
  }

  orderByRelation(
    relationName: string,
    field: string,
    direction: SortDirection = 'ASC',
    { source }: RelationOrderOptions = {}
  ) {
    const normalizedDirection = normalizeSortDirection(direction);
    const joinInfo = this._getJoinInfo(relationName);
    if (!joinInfo) {
      throw new TypeError(
        `orderByRelation() requires a declared relation; received '${relationName}'.`
      );
    }

    if (source !== undefined && source !== 'target' && source !== 'junction') {
      throw new TypeError("Relation ordering source must be 'target' or 'junction'.");
    }
    if (source === 'junction' && !joinInfo.joinTable) {
      throw new TypeError(`Relation '${relationName}' has no junction table.`);
    }

    const useJunction = source === 'junction' || (source === undefined && joinInfo.joinTable);
    if (!useJunction) {
      const related = this._relatedOrderColumn(relationName, field, joinInfo);
      if (related) {
        this._orderBy.push(`${related} ${normalizedDirection}`);
        return this;
      }
      if (source === 'target') {
        throw new TypeError(
          `Target ordering requires a persisted field on a to-one relation; received '${relationName}.${field}'.`
        );
      }
    }

    let column: string;
    if (useJunction) {
      // Junction tables have no schema; accept a plain column name only.
      column = typeof field === 'string' ? this._normalizeColumnName(field) : '';
      if (!isConfiguredIdentifier(column)) {
        throw new TypeError(
          `orderByRelation() requires a junction column name; received '${String(field)}'.`
        );
      }
    } else {
      const target = this._getRelatedModel(relationName, joinInfo);
      const persisted = getPersistedRelationField(target, field);
      const expression = persisted ? undefined : getRelationExpressionField(target, field);
      const unmodeled = target ? undefined : this._unmodeledColumn(field, 'orderByRelation');
      if (!persisted && !expression && !unmodeled) {
        throw new TypeError(
          `orderByRelation() requires a persisted field of '${relationName}'; received '${String(field)}'.`
        );
      }
      if (expression) {
        const joined = this._addSimpleJoin(relationName);
        if (!joined?.reference) {
          throw new TypeError(`Relation '${relationName}' is missing table metadata for ordering.`);
        }
        this._orderBy.push(`${expression.render(joined.reference)} ${normalizedDirection}`);
        return this;
      }
      column = unmodeled ?? columnReference(persisted!.column, 'configured-identifier');
    }

    const joined = this._addSimpleJoin(relationName);
    const targetTable = useJunction ? joined?.junctionReference : joined?.reference;
    if (!targetTable) {
      throw new TypeError(`Relation '${relationName}' is missing table metadata for ordering.`);
    }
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
  groupBy(fields: string | readonly string[]): this {
    const fieldArray: readonly string[] = typeof fields === 'string' ? [fields] : fields;
    for (const field of fieldArray) {
      this._groupBy.push(this._rootFieldSql(field, 'groupBy'));
      this._groupByFields.push(field);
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

    // A relation loads either model instances or projected rows; the result
    // type cannot describe one replaced by the other, so reject a change.
    for (const [relationName, relationSpec] of Object.entries(joinSpec)) {
      if (relationSpec === false || relationSpec == null) continue;
      const shape =
        typeof relationSpec === 'object' && (relationSpec as JsonObject).fields !== undefined
          ? 'fields'
          : 'instances';
      const previous = this._joinShapes[relationName];
      if (previous && previous !== shape) {
        throw new TypeError(
          `Relation '${relationName}' is already joined as ${previous === 'fields' ? 'projected rows' : 'model instances'}.`
        );
      }
      this._joinShapes[relationName] = shape;
    }

    // Process joins and add to query
    for (const [relationName, relationSpec] of Object.entries(joinSpec)) {
      this._processJoin(relationName, relationSpec);
    }

    return this;
  }

  _processJoin(relationName, relationSpec) {
    return processJoin(this, relationName, relationSpec);
  }

  _addSimpleJoin(relationName: string) {
    return addSimpleJoin(this, relationName);
  }

  _inlineJoinConflict(joinInfo: RelationJoinInfo): string | null {
    return inlineJoinConflict(this, joinInfo);
  }

  _addComplexJoin(relationName, relationSpec) {
    return addComplexJoin(this, relationName, relationSpec);
  }

  _getJoinInfo(relationName: string): RelationJoinInfo | null {
    return getJoinInfo(this, relationName);
  }

  _resolveTableReference(tableRef) {
    return resolveTableReference(this, tableRef);
  }

  _getTableName(baseName) {
    return getTableName(this, baseName);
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
    if (this._forUpdate) {
      // Checking that the transaction is active queries the database, which
      // toSQL() does not do; the client must still be supplied.
      if (!this._capture) await assertActiveTransaction(transaction ?? undefined);
      else if (!transaction) throw new TypeError('forUpdate() requires an active transaction.');
    }
    return this._execute<TRow>(sql, params, transaction);
  }

  /**
   * Send a statement, or record it when this builder is a `toSQL()` copy.
   * @internal
   */
  async _execute<TRow extends JsonObject = JsonObject>(
    sql: string,
    params: unknown[] | undefined,
    transaction: QueryExecutor | null | undefined
  ) {
    if (this._capture) captureStatement(this._capture, sql, params, transaction);
    return this.dal.query<TRow>(sql, params, transaction);
  }

  /**
   * Copy this builder so a terminal method can run on the copy without
   * changing this builder's state.
   * @internal
   */
  _fork(): this {
    const fork = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
    fork._select = [...this._select];
    fork._where = [...this._where];
    fork._joins = [...this._joins];
    fork._orderBy = [...this._orderBy];
    fork._distinctOn = [...this._distinctOn];
    fork._params = [...this._params];
    fork._includeSensitive = [...this._includeSensitive];
    fork._groupBy = [...this._groupBy];
    fork._groupByFields = [...this._groupByFields];
    fork._joinShapes = Object.assign(Object.create(null), this._joinShapes);
    if (this._joinSpecs) fork._joinSpecs = [...this._joinSpecs];
    if (this._simpleJoins) fork._simpleJoins = { ...this._simpleJoins };
    if (this._joinedTargets) fork._joinedTargets = { ...this._joinedTargets };
    if (this._complexJoins) fork._complexJoins = { ...this._complexJoins };
    if (this._aliases) fork._aliases = this._aliases.copy();
    return fork;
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
    return runCompositeFeed(this, cursorField, tieBreaker, direction, limit, cursor);
  }

  async _processComplexJoin(
    mainRows: Array<Record<string, unknown>>,
    relationName: string,
    joinSpec: ComplexJoinSpec
  ): Promise<void> {
    return processComplexJoin(this, mainRows, relationName, joinSpec);
  }

  _extractJoinSourceValues(
    mainRows: Array<Record<string, unknown>>,
    sourceColumn: string | undefined
  ) {
    return extractJoinSourceValues(this, mainRows, sourceColumn);
  }

  _resolveJoinColumn(
    relatedModel: {
      _getDbFieldName?: (field: string) => string;
      schema?: Record<string, { isVirtual?: boolean }>;
    } | null,
    relationName: string,
    field: string
  ): string {
    return resolveJoinColumn(this, relatedModel, relationName, field);
  }

  _batchRevisionGuards(
    alias: string,
    revisioned: boolean,
    options: { includeStale?: boolean; includeDeleted?: boolean }
  ): string[] {
    return batchRevisionGuards(alias, revisioned, options);
  }

  _batchFilterSql(
    entries: Array<{ field: string; value: unknown }>,
    alias: string,
    resolve: (field: string) => string,
    params: unknown[],
    semantics: FilterSemantics,
    arrayColumns?: ReadonlySet<string>
  ): string[] {
    return batchFilterSql(this, entries, alias, resolve, params, semantics, arrayColumns);
  }

  _correlationColumn(
    model: NonNullable<ReturnType<QueryBuilder['_getRelatedModel']>>,
    field: string
  ): string {
    return correlationColumn(model, field);
  }

  _correlationExpression(
    model: NonNullable<ReturnType<QueryBuilder['_getRelatedModel']>>,
    alias: string,
    field: CorrelationField<JsonObject>
  ): string {
    return correlationExpression(this, model, alias, field);
  }

  _existenceSql(
    correlation: CorrelationSpec,
    outerModel: ReturnType<QueryBuilder['_getRelatedModel']>,
    outerAlias: string,
    index: number,
    params: unknown[]
  ): string {
    return existenceSql(this, correlation, outerModel, outerAlias, index, params);
  }

  _buildComplexJoinQuery(
    relationName: string,
    joinInfo: RelationJoinInfo,
    sourceValues: unknown[],
    spec: JoinApplySpec | null = null,
    wildcardColumns: string[] = [],
    fields?: readonly string[]
  ) {
    return buildComplexJoinQuery(
      this,
      relationName,
      joinInfo,
      sourceValues,
      spec,
      wildcardColumns,
      fields
    );
  }

  _groupRelatedRows(
    rows: Array<Record<string, unknown>>,
    joinSourceAlias: string,
    joinRankAlias?: string,
    omitFields: readonly string[] = []
  ) {
    return groupRelatedRows(rows, joinSourceAlias, joinRankAlias, omitFields);
  }

  _assignJoinResults(
    mainRows: Array<Record<string, unknown>>,
    relationName: string,
    joinInfo: RelationJoinInfo,
    groupedRows: Map<unknown, Record<string, unknown>[]>,
    materialize?: (row: Record<string, unknown>) => unknown
  ) {
    return assignJoinResults(this, mainRows, relationName, joinInfo, groupedRows, materialize);
  }

  private _instantiateRelated(
    RelatedModel: (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null,
    data: Record<string, unknown>
  ): ModelInstance | Record<string, unknown> {
    return instantiateRelated(RelatedModel, data);
  }

  _getRowValue(row: Record<string, unknown> | ModelInstance, column: string | undefined) {
    return getRowValue(row, column);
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

  _getRelatedModel(
    relationName: string,
    joinInfo: RelationJoinInfo | null = null
  ): (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null {
    return getRelatedModel(this, relationName, joinInfo);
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
    this._assertNoDistinctOn('count');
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
   * @param field - Model field or expression field to aggregate.
   * @returns Numeric average or `null` when no rows satisfy the predicates.
   */
  async average(field: string): Promise<number | null> {
    const sql = this._rootFieldSql(field, 'average');
    this._assertReadable(field, 'average');
    return this._aggregateFunction('AVG', sql);
  }

  /**
   * Compute an aggregate for the active query.
   *
   * @param func - SQL aggregate function identifier (e.g., `AVG`).
   * @param field - Qualified SQL of the field to aggregate, from `_rootFieldSql()`.
   * @returns Numeric aggregate result or `null` when no rows match.
   */
  async _aggregateFunction(func: 'AVG' | 'SUM' | 'MIN' | 'MAX', field: string) {
    this._assertNoDistinctOn('average');
    if (this._forUpdate) throw new TypeError('forUpdate() requires a row query.');
    try {
      const { sql, params } = this._buildAggregateQuery(func, field);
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
    if (!AGGREGATE_FUNCTIONS.has(func)) {
      throw new TypeError('aggregateGrouped() supports COUNT, AVG, SUM, MIN and MAX.');
    }
    this._assertNoDistinctOn('aggregateGrouped');
    if (this._forUpdate) throw new TypeError('forUpdate() requires a row query.');
    try {
      if (this._groupBy.length === 0) {
        throw new Error('aggregateGrouped requires groupBy() to be called first');
      }
      if (this._groupBy.length > 1) {
        throw new Error('aggregateGrouped requires exactly one grouping column');
      }

      let aggregateColumn = '*';
      for (const field of this._groupByFields) this._assertReadable(field, 'aggregateGrouped');
      if (options.aggregateField !== undefined) {
        this._assertReadable(options.aggregateField, 'aggregateGrouped');
        aggregateColumn = this._rootFieldSql(options.aggregateField, 'aggregateGrouped');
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
    this._assertNoDistinctOn('delete');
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
    this._assertNoDistinctOn('deleteById');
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
    field: string | number | symbol | ExpressionReference,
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
      throw new TypeError(
        `whereRelated() requires a declared relation; received '${relationName}'.`
      );
    }
    const comparison =
      typeof operator === 'string' ? operator.trim().replace(/\s+/g, ' ').toUpperCase() : '';
    if (!RELATED_COMPARISONS.has(comparison)) {
      throw new TypeError(
        `whereRelated() does not support the operator '${String(operator)}'. Use one of: ${[...RELATED_COMPARISONS].join(', ')}.`
      );
    }
    if (
      (comparison === 'IS' || comparison === 'IS NOT') &&
      value !== null &&
      typeof value !== 'boolean'
    ) {
      throw new TypeError('whereRelated(): IS and IS NOT compare with null or a boolean.');
    }
    const target = this._getRelatedModel(relationName, joinInfo);
    const persisted = getPersistedRelationField(target, field);
    const expression = persisted ? undefined : getRelationExpressionField(target, field);
    const unmodeled = target ? undefined : this._unmodeledColumn(field, 'whereRelated');
    if (!persisted && !expression && !unmodeled) {
      throw new TypeError(
        `whereRelated() requires a persisted field of '${relationName}'; received '${String(field)}'.`
      );
    }

    const joined = this._addSimpleJoin(relationName);
    if (unmodeled) {
      this._addWhereCondition(unmodeled, comparison, value, { table: joined!.reference });
      return this;
    }
    if (expression) {
      this._addWhereCondition(
        new ExpressionReference(expression, joined!.reference),
        comparison,
        value
      );
      return this;
    }
    const column = columnReference(persisted!.column, 'configured-identifier');
    this._addWhereCondition(column, comparison, value, { table: joined!.reference });
    return this;
  }

  _createPredicate(
    field: string | number | symbol | ExpressionReference,
    operator: string,
    value: unknown,
    options: PredicateOptions = {}
  ): BasicPredicate {
    return createPredicate(this, field, operator, value, options);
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

    const parts = configuredIdentifierParts(field);
    if (parts) {
      return { table: parts.slice(0, -1).join('.') || null, column: parts.at(-1)! };
    }

    const table = field.slice(0, dotIndex);
    const column = field.slice(dotIndex + 1);
    return { table, column };
  }

  _buildWhereClause(options: { qualifyColumns?: boolean } = {}): {
    sql: string;
    params: unknown[];
  } {
    return buildWhereClause(this, options);
  }

  _renderPredicate(predicate, context) {
    return renderPredicate(this, predicate, context);
  }

  _renderBasicPredicate(predicate, context) {
    return renderBasicPredicate(this, predicate, context);
  }

  _qualifyColumn(predicate, context) {
    return qualifyColumn(predicate, context);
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
    const distinct = buildDistinctOn(this._distinctOn, this._orderBy, {
      grouped: this._groupBy.length > 0,
      locked: this._forUpdate,
    });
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
    let query = `SELECT ${distinct}${[selectClause, ...extras].join(', ')} FROM ${rootTable.sql}`;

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
      query += ` FOR UPDATE OF ${relation}${this._skipLocked ? ' SKIP LOCKED' : ''}`;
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
   * The joins relation filters added, for an aggregate's FROM clause. A to-many
   * join repeats root rows, which would skew every aggregate but a count of
   * groups, so aggregates reject it.
   */
  _aggregateJoins(aggregate: string): string {
    if (!this._joins.length) return '';
    const toMany = Object.entries(this._simpleJoins ?? {}).find(
      ([, join]) => join.cardinality !== 'one'
    );
    if (toMany) {
      throw new TypeError(
        `${aggregate.split('(')[0]}() cannot aggregate across the to-many relation '${toMany[0]}', which repeats rows; filter it with whereExists() instead.`
      );
    }
    return ` ${this._joins.join(' ')}`;
  }

  /**
   * Build an aggregate query (`AVG`, `COUNT`, etc.) for the current predicates.
   *
   * @param func - Aggregate function keyword.
   * @param column - Fully qualified column expression.
   * @returns SQL fragment plus bound params.
   */
  _buildAggregateQuery(func: string, column: string) {
    let query = `SELECT ${func}(${column}) as value FROM ${this.tableName}${this._aggregateJoins(func)}`;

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
    let query = `SELECT ${groupByField} as group_key, ${aggregateExpr} as aggregate_value FROM ${this.tableName}${this._aggregateJoins(aggregateExpr)}`;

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
    this._assertNoDistinctOn('update');
    if (this._hasRevisionFields()) {
      throw new Error('Filtered updates are not supported for revisioned models.');
    }
    if (
      this._joins.length ||
      Object.keys(this._complexJoins ?? {}).length ||
      this._groupBy.length ||
      this._offset !== null
    ) {
      throw new Error('Filtered updates require a root query without joins, grouping, or offset.');
    }
    const limit = this._limit;
    if (limit === null && (this._orderBy.length || this._forUpdate)) {
      throw new Error('Filtered updates with ordering or locks require limit().');
    }
    if (limit !== null && !this._orderBy.length) {
      throw new Error('Limited filtered updates require orderBy().');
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
    const table = this._rootTableReference();
    const results = new SqlResultColumns();
    const read = results.select(options.returning ?? [], field => {
      const column = this._readableColumn(field, 'returning');
      return limit === null ? column : table.qualify(column);
    });
    const returning = results.sql;
    let sql: string;
    if (limit === null) {
      sql =
        `UPDATE ${this.tableName} SET ${assignments.join(', ')} WHERE ${where.sql}` +
        (returning.length ? ` RETURNING ${returning.join(', ')}` : '');
    } else {
      params.push(limit);
      const identity = this._persistedField('id', 'limited update').column;
      // The key check queries the catalog; toSQL() skips it.
      if (!this._capture) await assertClaimKey(this.dal, this.tableName, identity, transaction);
      sql = buildClaimUpdate({
        table,
        lockTarget: quoteIdentifier(effectivePostgresIdentifier(this.tableName)),
        identityColumn: columnReference(identity, 'configured-identifier'),
        where: where.sql,
        orderBy: this._orderBy,
        limitPlaceholder: `$${params.length}`,
        skipLocked: this._skipLocked,
        assignments,
        returning: results,
      });
    }
    try {
      // The claim's locks only need to last for this statement. An explicit
      // transaction, if provided, still owns them until it ends.
      const result =
        limit === null
          ? await this._query(sql, params, transaction)
          : await this._execute(sql, params, transaction);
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
    this._assertNoDistinctOn('increment');
    if (!Number.isFinite(amount)) {
      throw new TypeError('QueryBuilder.increment amount must be a finite number.');
    }

    if (this._joins.length > 0) {
      throw new Error('QueryBuilder.increment does not support joined queries.');
    }

    const dbField = this._fieldColumn(field, 'increment');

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
      const resolvedColumns = returningColumns.map(column =>
        this._fieldColumn(column, 'increment')
      );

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
    this._assertNoDistinctOn('sample');
    // Add ORDER BY RANDOM() and LIMIT to get random sample
    this._orderBy = ['RANDOM()'];
    this._limit = assertRowCount(count, 'LIMIT');

    const results = await this.run();
    return results;
  }
}

export { QueryBuilder, normalizeSortDirection };
export default QueryBuilder;
