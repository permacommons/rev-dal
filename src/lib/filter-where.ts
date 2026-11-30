import {
  createOperators,
  FILTER_OPERATOR_TOKEN,
  type InternalFilterOperator,
  isOperatorToken,
} from './filter-operator.js';
import type { ModelRuntime } from './model.js';
import type {
  InferData,
  InferInstance,
  ManifestVirtualFields,
  ModelManifest,
} from './model-manifest.js';
import { getRegisteredModelKey } from './model-registry.js';
import type {
  ChronologicalFeedOptions,
  ChronologicalFeedPage,
  CompositeFeedCursor,
  CompositeFeedOptions,
  CompositeFeedPage,
  DateKeys,
  DeleteOptions,
  ExplainFormat,
  ExplainOptions,
  ExplainResult,
  FilterWhereJoinSpec,
  FilterWhereLiteral,
  FilterWhereOperators,
  FilterWhereQueryBuilder,
  JsonObject,
  ModelConstructor,
  ModelInstance,
  NumericKeys,
  ProjectedQuery,
  RelationOrderOptions,
  RevisionDataRecord,
  RevisionPerDocumentOptions,
  RowLockOptions,
  SelectableData,
  SqlStatement,
} from './model-types.js';
import { withQueryCall } from './query/call-context.js';
import { collectStatement, type StatementCapture } from './query/capture.js';
import QueryBuilder, {
  type ModelCorrelationOptions,
  normalizeSortDirection,
} from './query-builder.js';
import type { QueryExecutor } from './transaction.js';

/**
 * Shared implementation for the typed {@link ModelConstructor.filterWhere} surface.
 *
 * Every manifest-driven model mixes in the helpers defined here so calling
 * `Model.filterWhere({ ... })` yields a typed builder with revision-aware
 * defaults and a small bag of operator helpers (`Model.ops`).
 *
 * ⚠️ Helpers must be invoked inline where the target field is known:
 * destructuring `const { neq } = Thing.ops` is fine, but avoid caching helper
 * *results* (for example `const isBlocked = neq(id)`). Once detached from the
 * literal, TypeScript can no longer narrow the operator to a specific field,
 * so it will compile even if you later attach it to the wrong column.
 */

type Predicate = QueryBuilder['_where'][number];

type RevisionLiteral = FilterWhereLiteral<
  RevisionDataRecord,
  FilterWhereOperators<RevisionDataRecord>
>;

/**
 * Typed facade around the legacy `QueryBuilder`. It injects default
 * revision-aware predicates, exposes the fluent DAL surface, and keeps the
 * `PromiseLike` contract so `await Model.filterWhere(...)` call sites work
 * without forcing `.run()`.
 */
class FilterWhereBuilder<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string,
> implements FilterWhereQueryBuilder<TData, TVirtual, TInstance, TRelations>
{
  private readonly _builder: QueryBuilder<TData, TVirtual, TInstance, TRelations>;
  private readonly _hasRevisions: boolean;
  private _includeDeleted = false;
  private _includeStale = false;
  private _revisionFiltersApplied = false;
  private _revisionScope: Predicate[] = [];

  constructor(
    builder: QueryBuilder<TData, TVirtual, TInstance, TRelations>,
    hasRevisions: boolean
  ) {
    this._builder = builder;
    this._hasRevisions = hasRevisions;
  }

  private _ensureRevisionFilters(): void {
    if (this._revisionFiltersApplied) {
      return;
    }

    this._revisionFiltersApplied = true;

    if (!this._hasRevisions) {
      return;
    }

    if (!this._includeStale) {
      this._revisionScope.push(this._builder._addWhereCondition('_old_rev_of', 'IS', null));
    }

    if (!this._includeDeleted) {
      this._revisionScope.push(this._builder._addWhereCondition('_rev_deleted', '=', false));
    }
  }

  private _createFieldPredicate<K extends keyof TData>(
    field: K,
    value: FilterWhereLiteral<TData, FilterWhereOperators<TData>>[K],
    mutate: boolean
  ): Predicate | null {
    if (value === undefined) {
      return null;
    }

    const dbField = this._builder._resolveFieldName(field as string | symbol);
    this._builder._assertResolvedField(dbField);

    if (isOperatorToken(value)) {
      return value.build({ builder: this._builder, field: dbField, mutate });
    }

    return mutate
      ? this._builder._addWhereCondition(dbField, '=', value)
      : this._builder._createPredicate(dbField, '=', value);
  }

  private _applyLiteral(
    literal: FilterWhereLiteral<TData, FilterWhereOperators<TData>> | undefined,
    mutate: boolean,
    conjunction: 'AND' | 'OR' = 'AND'
  ): this {
    if (!literal) {
      return this;
    }

    if (conjunction === 'OR') {
      const predicates: Predicate[] = [];
      for (const [key, rawValue] of Object.entries(literal) as [keyof TData, unknown][]) {
        const predicate = this._createFieldPredicate(key, rawValue as never, false);
        if (predicate) {
          predicates.push(predicate);
        }
      }

      if (predicates.length > 0) {
        this._builder._where.push({
          type: 'group',
          conjunction: 'OR',
          predicates,
        });
      }

      return this;
    }

    for (const [key, rawValue] of Object.entries(literal) as [keyof TData, unknown][]) {
      this._createFieldPredicate(key, rawValue as never, mutate);
    }

    return this;
  }

  private _createRevisionFieldPredicate(
    field: keyof RevisionDataRecord,
    value: RevisionLiteral[keyof RevisionDataRecord],
    mutate: boolean
  ): Predicate | null {
    if (value === undefined) {
      return null;
    }

    const dbField = this._builder._resolveFieldName(field as string | symbol);
    this._builder._assertResolvedField(dbField);

    if (isOperatorToken(value)) {
      return value.build({ builder: this._builder, field: dbField, mutate });
    }

    return mutate
      ? this._builder._addWhereCondition(dbField, '=', value)
      : this._builder._createPredicate(dbField, '=', value);
  }

  and(literal: FilterWhereLiteral<TData, FilterWhereOperators<TData>>): this {
    return this._applyLiteral(literal, true, 'AND');
  }

  or(literal: FilterWhereLiteral<TData, FilterWhereOperators<TData>>): this {
    return this._applyLiteral(literal, false, 'OR');
  }

  includeDeleted(): this {
    this._includeDeleted = true;
    return this;
  }

  includeStale(): this {
    this._includeStale = true;
    return this;
  }

  includeSensitive(fields: string | string[]): this {
    this._builder.includeSensitive(fields);
    return this;
  }

  withTransaction(transaction: Parameters<QueryBuilder['withTransaction']>[0]): this {
    this._builder.withTransaction(transaction);
    return this;
  }

  forUpdate(options?: RowLockOptions): this {
    this._builder.forUpdate(options);
    return this;
  }

  select: FilterWhereQueryBuilder<TData, TVirtual, TInstance, TRelations>['select'] = (
    ...fields
  ) => {
    this._ensureRevisionFilters();
    return this._labelProjection('select', this._builder._project(fields)) as never;
  };

  selectRelated: FilterWhereQueryBuilder<TData, TVirtual, TInstance, TRelations>['selectRelated'] =
    options => {
      this._ensureRevisionFilters();
      return this._labelProjection(
        'selectRelated',
        this._builder._projectRelations(options.fields, options.relations)
      ) as never;
    };

  /**
   * Run `execute` as one labeled call, so every statement it sends is logged
   * with the same call ID and a label naming the model and method. Async, so
   * errors thrown while preparing the statement still reject the promise.
   */
  private async _call<T>(method: string, execute: () => Promise<T>): Promise<T> {
    const model = getRegisteredModelKey(this._builder.modelClass) ?? this._builder.tableName;
    return withQueryCall(`${model}.${method}`, execute);
  }

  private _labelProjection<Row>(
    method: string,
    projected: ProjectedQuery<Row>
  ): ProjectedQuery<Row> {
    const run = () => this._call(method, () => projected.run());
    return Object.freeze({
      run,
      first: () => this._call(method, () => projected.first()),
      then: <TResult1 = Readonly<Row>[], TResult2 = never>(
        onFulfilled?: ((value: Readonly<Row>[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) => run().then(onFulfilled, onRejected),
    });
  }

  /**
   * Get all revisions of a document (current + archived) ordered by revision date.
   *
   * This bypasses standard revision filtering to include stale and deleted revisions.
   *
   * @param documentId The document ID to retrieve revisions for
   */
  getAllRevisions(documentId: string): this {
    this._includeStale = true;
    this._includeDeleted = true;
    this._builder.getAllRevisions(documentId);
    return this;
  }

  /**
   * Find a specific revision by its revision ID within a document's history.
   *
   * @param revId The revision ID to find
   * @param documentId The document ID the revision belongs to
   */
  getRevisionByRevId(revId: string, documentId: string): this {
    this._includeStale = true;
    this._includeDeleted = true;
    this._builder._addWhereCondition('_rev_id', '=', revId);
    this._builder.getAllRevisions(documentId);
    this._builder.limit(1);
    return this;
  }

  revisionData(literal: RevisionLiteral): this {
    if (!literal) {
      return this;
    }

    for (const [key, rawValue] of Object.entries(literal) as [
      keyof RevisionDataRecord,
      unknown,
    ][]) {
      this._createRevisionFieldPredicate(key, rawValue as never, true);
    }

    return this;
  }

  distinctOn(...fields: [string, ...string[]]): this {
    this._builder.distinctOn(...fields);
    return this;
  }

  revisionPerDocument(options?: RevisionPerDocumentOptions): this {
    this._builder.revisionPerDocument(options);
    this._includeStale = true;
    this._includeDeleted = true;
    this._builder._where = this._builder._where.filter(
      predicate => !this._revisionScope.includes(predicate)
    );
    this._revisionScope = [];
    return this;
  }

  /**
   * Order results by a model column.
   *
   * @param field Field to sort by (camelCase or qualified string)
   * @param direction Sort direction
   */
  orderBy(field: Extract<keyof TData, string> | string, direction: 'ASC' | 'DESC' = 'ASC'): this {
    const dbField = this._builder._resolveFieldName(field);
    this._builder._assertResolvedField(dbField);
    if (typeof dbField !== 'string') {
      throw new TypeError('FilterWhereBuilder.orderBy requires a string column reference.');
    }
    this._builder.orderBy(dbField, direction);
    return this;
  }

  /**
   * Order results using a column on a joined relation (through metadata).
   *
   * @param relation Relation key from the manifest
   * @param field Column on the related table (camelCase)
   * @param direction Sort direction
   */
  orderByRelation(
    relation: TRelations,
    field: string,
    direction: 'ASC' | 'DESC' = 'ASC',
    options?: RelationOrderOptions
  ): this {
    this._builder.orderByRelation(relation, field, direction, options);
    return this;
  }

  limit(count: number): this {
    this._builder.limit(count);
    return this;
  }

  sample(count = 1): Promise<TInstance[]> {
    return this._call('sample', () => {
      this._ensureRevisionFilters();
      return this._builder.sample(count);
    });
  }

  offset(count: number): this {
    this._builder.offset(count);
    return this;
  }

  /**
   * Run a chronological feed query against a date-backed field using limit+1 cursor pagination.
   *
   * @param options Cursor pagination options.
   */
  chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: CompositeFeedOptions<TData, K>
  ): Promise<CompositeFeedPage<TInstance>>;
  chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: ChronologicalFeedOptions<TData, K>
  ): Promise<ChronologicalFeedPage<NonNullable<TData[K]>, TInstance>>;
  chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: ChronologicalFeedOptions<TData, K> | CompositeFeedOptions<TData, K>
  ): Promise<ChronologicalFeedPage<NonNullable<TData[K]> | CompositeFeedCursor, TInstance>> {
    return this._call('chronologicalFeed', () => this._chronologicalFeed(options));
  }

  private async _chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: ChronologicalFeedOptions<TData, K> | CompositeFeedOptions<TData, K>
  ): Promise<ChronologicalFeedPage<NonNullable<TData[K]> | CompositeFeedCursor, TInstance>> {
    this._builder._assertNoDistinctOn('chronologicalFeed');
    const { cursorField, cursor, direction: rawDirection = 'DESC', limit = 10 } = options ?? {};
    const direction = normalizeSortDirection(rawDirection);
    const normalizedLimit = Math.max(0, Math.floor(limit));

    this._ensureRevisionFilters();

    if (normalizedLimit === 0) {
      return {
        rows: [],
        hasMore: false,
        nextCursor: undefined,
      };
    }

    if (options && 'tieBreaker' in options) {
      return this._builder._runCompositeFeed(
        options.cursorField,
        options.tieBreaker,
        direction,
        normalizedLimit,
        options.cursor
      );
    }

    const dbField = this._builder._resolveFieldName(cursorField as string | symbol);
    this._builder._assertResolvedField(dbField);
    if (typeof dbField !== 'string') {
      throw new TypeError(
        'FilterWhereBuilder.chronologicalFeed requires a string column reference.'
      );
    }

    if (cursor !== undefined && cursor !== null) {
      const operator = direction === 'ASC' ? '>' : '<';
      this._builder._addWhereCondition(dbField, operator, cursor);
    }

    this._builder.orderBy(dbField, direction);
    this._builder.limit(normalizedLimit + 1);

    const results = await this._builder.run();
    const hasMore = results.length > normalizedLimit;
    const rows = hasMore ? results.slice(0, normalizedLimit) : results;

    let nextCursor: NonNullable<TData[K]> | undefined;
    if (hasMore && rows.length > 0) {
      const cursorValue = rows[rows.length - 1]?.[cursorField];
      if (cursorValue !== undefined && cursorValue !== null) {
        nextCursor = cursorValue as unknown as NonNullable<TData[K]>;
      }
    }

    return {
      rows,
      hasMore,
      nextCursor,
    };
  }

  getJoin(joinSpec: FilterWhereJoinSpec<TRelations>): this {
    this._builder.getJoin(joinSpec);
    return this;
  }

  whereIn(
    field: Extract<keyof TData, string>,
    values: unknown[],
    options: { cast?: string } = {}
  ): this {
    const dbField = this._builder._resolveFieldName(field);
    this._builder._assertResolvedField(dbField);
    if (typeof dbField !== 'string') {
      throw new TypeError('FilterWhereBuilder.whereIn requires a string column reference.');
    }
    this._builder.whereIn(dbField, values, options);
    return this;
  }

  whereRelated(relation: TRelations, field: string, value: unknown, operator: string = '='): this {
    (this._builder as QueryBuilder).whereRelated(relation as string, field, operator, value);
    return this;
  }

  whereExists<Target extends { tableName: string }>(
    model: Target,
    options: ModelCorrelationOptions<Target, SelectableData<TData, TInstance>>
  ): this {
    this._builder.whereExists(model, options);
    return this;
  }

  run(): Promise<TInstance[]> {
    return this._call('run', () => {
      this._ensureRevisionFilters();
      return this._builder.run();
    });
  }

  first(): Promise<TInstance | null> {
    return this._call('first', async () => {
      this._ensureRevisionFilters();
      return (await this._builder.first()) ?? null;
    });
  }

  count(): Promise<number> {
    return this._call('count', () => {
      this._ensureRevisionFilters();
      return this._builder.count();
    });
  }

  average(field: Extract<keyof TData, string>): Promise<number | null> {
    return this._call('average', async () => {
      this._ensureRevisionFilters();
      const dbField = this._builder._resolveFieldName(field);
      this._builder._assertResolvedField(dbField);
      if (typeof dbField !== 'string') {
        throw new TypeError('FilterWhereBuilder.average requires a string column reference.');
      }
      return this._builder.average(dbField);
    });
  }

  groupBy(fields: string | readonly string[]): this {
    const fieldArray: readonly string[] = typeof fields === 'string' ? [fields] : fields;
    const resolvedFields = fieldArray.map(field => {
      const dbField = this._builder._resolveFieldName(field);
      this._builder._assertResolvedField(dbField);
      if (typeof dbField !== 'string') {
        throw new TypeError('FilterWhereBuilder.groupBy requires string column references.');
      }
      return dbField;
    });
    this._builder.groupBy(resolvedFields);
    return this;
  }

  aggregateGrouped(
    func: 'COUNT' | 'AVG' | 'SUM' | 'MIN' | 'MAX',
    options: { aggregateField?: string } = {}
  ): Promise<Map<string, number>> {
    return this._call('aggregateGrouped', async () => {
      this._ensureRevisionFilters();
      const resolvedOptions = { ...options };
      if (options.aggregateField) {
        const dbField = this._builder._resolveFieldName(options.aggregateField);
        this._builder._assertResolvedField(dbField);
        if (typeof dbField !== 'string') {
          throw new TypeError(
            'FilterWhereBuilder.aggregateGrouped requires a string column reference.'
          );
        }
        resolvedOptions.aggregateField = dbField;
      }
      return this._builder.aggregateGrouped(func, resolvedOptions);
    });
  }

  /**
   * Atomically increment a numeric column scoped by the current predicates.
   *
   * @param field Numeric model field to increment
   * @param options Configure the increment step and returned columns
   */
  increment<
    K extends Extract<NumericKeys<TData>, string>,
    R extends Extract<keyof TData, string> = K,
  >(
    field: K,
    options: { by?: number; returning?: R[] } = {}
  ): Promise<{ rowCount: number; rows: Array<Pick<TData, R>> }> {
    return this._call('increment', async () => {
      this._ensureRevisionFilters();
      const result = await (this._builder as QueryBuilder).increment(
        field as string,
        options.by ?? 1,
        { returning: options.returning as string[] | undefined }
      );

      return result as { rowCount: number; rows: Array<Pick<TData, R>> };
    });
  }

  /**
   * Atomically decrement a numeric column scoped by the current predicates.
   *
   * @param field Numeric model field to decrement
   * @param options Configure the decrement step and returned columns
   */
  decrement<
    K extends Extract<NumericKeys<TData>, string>,
    R extends Extract<keyof TData, string> = K,
  >(
    field: K,
    options: { by?: number; returning?: R[] } = {}
  ): Promise<{
    rowCount: number;
    rows: Array<Pick<TData, R>>;
  }> {
    const amount = options.by ?? 1;
    return this._call('decrement', () =>
      this.increment(field, { ...options, by: -Math.abs(amount) })
    );
  }

  update: FilterWhereQueryBuilder<TData, TVirtual, TInstance, TRelations>['update'] = (
    data,
    options
  ) => this._call('update', () => this._builder.updateMatching(data, options)) as never;

  /**
   * Delete rows matching the current predicates. Models with revision tracking
   * require `{ purge: true }`, which also removes the matched documents'
   * archived revisions; use `deleteAllRevisions(user)` to soft-delete instead.
   *
   * @param options Delete options
   */
  delete(options: DeleteOptions = {}): Promise<number> {
    return this._call('delete', () => {
      this._ensureRevisionFilters();
      return this._builder.delete(options);
    });
  }

  /**
   * Delete the row with the given ID, provided it also matches the current
   * predicates. Same revision rules as {@link FilterWhereBuilder.delete}.
   *
   * @param id Record ID
   * @param options Delete options
   */
  deleteById(id: string, options: DeleteOptions = {}): Promise<number> {
    return this._call('deleteById', () => {
      this._builder._addWhereCondition('id', '=', id);
      return this.delete(options);
    });
  }

  /**
   * Return the statement a terminal method would send, without sending it.
   * The callback receives a copy of this query and runs one terminal method on
   * it; without a callback, the statement is the one `run()` would send. This
   * query is left unchanged.
   *
   * @param execute Runs a terminal method on the copy it receives.
   */
  async toSQL(execute?: (query: this) => unknown): Promise<SqlStatement> {
    return (await this._captureStatement(execute)).statement;
  }

  /**
   * Run `EXPLAIN` on the statement {@link toSQL} would return, on the same
   * transaction client, and return the plan. With `analyze`, statements that
   * write or lock rows run inside a savepoint that is rolled back afterwards,
   * within the query's transaction or a new one.
   *
   * @param execute Optional callback selecting the terminal method, as for `toSQL()`.
   * @param options `analyze` and `format`.
   */
  explain<Format extends ExplainFormat = 'text'>(
    options?: ExplainOptions<Format>
  ): Promise<ExplainResult<Format>>;
  explain<Format extends ExplainFormat = 'text'>(
    execute: (query: this) => unknown,
    options?: ExplainOptions<Format>
  ): Promise<ExplainResult<Format>>;
  explain(
    executeOrOptions?: ((query: this) => unknown) | ExplainOptions,
    maybeOptions?: ExplainOptions
  ): Promise<string | JsonObject[]> {
    const execute = typeof executeOrOptions === 'function' ? executeOrOptions : undefined;
    const options =
      (typeof executeOrOptions === 'function' ? maybeOptions : executeOrOptions) ?? {};
    return this._call('explain', async () => {
      const { analyze = false, format = 'text' } = options;
      if (format !== 'text' && format !== 'json') {
        throw new TypeError("explain() format must be 'text' or 'json'.");
      }
      const { statement, transaction } = await this._captureStatement(execute);
      const dal = this._builder.dal;
      const text = `EXPLAIN (${analyze ? 'ANALYZE, ' : ''}FORMAT ${format.toUpperCase()}) ${statement.text}`;
      const params = [...statement.params];
      const explainOn = (client: QueryExecutor | null) =>
        dal.query<{ 'QUERY PLAN': unknown }>(text, params, client);

      // Generated reads start with SELECT; claims, updates and deletes do not.
      const changesRows =
        !/^SELECT\b/.test(statement.text) || /\bFOR UPDATE\b/.test(statement.text);
      let result: Awaited<ReturnType<typeof explainOn>>;
      if (analyze && changesRows) {
        const rolledBack = async (client: QueryExecutor) => {
          await dal.query('SAVEPOINT __rev_dal_explain', [], client);
          try {
            return await explainOn(client);
          } finally {
            await dal.query('ROLLBACK TO SAVEPOINT __rev_dal_explain', [], client);
            await dal.query('RELEASE SAVEPOINT __rev_dal_explain', [], client);
          }
        };
        if (transaction) {
          result = await rolledBack(transaction);
        } else if (typeof dal.transaction === 'function') {
          result = await dal.transaction(rolledBack);
        } else {
          throw new TypeError(
            'explain({ analyze: true }) of this statement requires a transaction.'
          );
        }
      } else {
        result = await explainOn(transaction);
      }

      const plans = result.rows.map(row => row['QUERY PLAN']);
      return format === 'json' ? (plans[0] as JsonObject[]) : plans.map(String).join('\n');
    });
  }

  private async _captureStatement(
    execute?: (query: this) => unknown
  ): Promise<{ statement: SqlStatement; transaction: QueryExecutor | null }> {
    const fork = this._fork();
    const capture: StatementCapture = {};
    fork._builder._capture = capture;
    const statement = await collectStatement(capture, () => (execute ? execute(fork) : fork.run()));
    return { statement, transaction: capture.transaction ?? null };
  }

  /**
   * Copy this query, including its revision scope, for {@link toSQL}.
   */
  private _fork(): this {
    const fork = new (
      this.constructor as new (
        builder: QueryBuilder<TData, TVirtual, TInstance, TRelations>,
        hasRevisions: boolean
      ) => this
    )(this._builder._fork(), this._hasRevisions);
    fork._includeDeleted = this._includeDeleted;
    fork._includeStale = this._includeStale;
    fork._revisionFiltersApplied = this._revisionFiltersApplied;
    fork._revisionScope = [...this._revisionScope];
    return fork;
  }

  then<TResult1 = TInstance[], TResult2 = never>(
    onFulfilled?: ((value: TInstance[]) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected);
  }

  catch<TResult = never>(
    onRejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<TInstance[] | TResult> {
    return this.run().catch(onRejected);
  }

  finally(onFinally?: (() => void) | null): Promise<TInstance[]> {
    return this.run().finally(onFinally ?? undefined);
  }
}

/**
 * Produces the concrete `filterWhere` static bound to a manifest-derived
 * constructor. This stays lightweight so every model gets the same behaviour
 * without bespoke wiring inside the manifest definition itself.
 *
 * @param hasRevisions - Whether the model uses revision tracking
 * @returns A filterWhere method bound to the model type
 */
function createFilterWhereMethod<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string,
>(hasRevisions: boolean) {
  /**
   * Typed entry point for building a `filterWhere` query.
   *
   * @param this Model constructor the query should operate on.
   * @param literal Initial predicate literal applied to the builder.
   */
  function filterWhere(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    literal: FilterWhereLiteral<TData, FilterWhereOperators<TData>>
  ) {
    const builder = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return new FilterWhereBuilder<TData, TVirtual, TInstance, TRelations>(
      builder,
      hasRevisions
    ).and(literal);
  }

  return filterWhere;
}

type RelationNames<Manifest extends ModelManifest> =
  Manifest['relations'] extends readonly (infer Relations)[]
    ? Relations extends { name: infer Name }
      ? Name extends string
        ? Name
        : never
      : never
    : never;

/**
 * Helper consumed by `createModel` so all manifest-based models expose the new
 * statics even before the DAL bootstrap finishes initializing the underlying
 * constructors.
 *
 * @param _manifest - Manifest describing the model being registered
 * @returns Static methods object with filterWhere and ops
 */
function createFilterWhereStatics<Manifest extends ModelManifest>(_manifest: Manifest) {
  type Data = InferData<Manifest['schema']>;
  type Virtual = ManifestVirtualFields<Manifest>;
  type Instance = InferInstance<Manifest>;
  type Relations = RelationNames<Manifest>;

  return {
    ops: createOperators<Data>(),
    filterWhere: createFilterWhereMethod<Data, Virtual, Instance, Relations>(
      Boolean(_manifest.hasRevisions)
    ),
  } as const;
}

export {
  FILTER_OPERATOR_TOKEN,
  FilterWhereBuilder,
  createFilterWhereStatics,
  createOperators,
  createFilterWhereMethod,
};
export type { InternalFilterOperator };
