import type { Pool, PoolClient, QueryResult } from 'pg';
import type { ModelSchemaField } from './model.js';
import type { InferConstructor, ModelManifest } from './model-manifest.js';
import type { JoinApplyBuilder, JoinOptions, ModelCorrelationOptions } from './query-builder.js';
import type { SqlTag } from './sql-template.js';

export type JsonValue = unknown;

export interface JsonObject {
  [key: string]: JsonValue;
}

export interface FilterWhereOperator<K extends PropertyKey, TValue> {
  readonly __allowedKeys: K;
  readonly value: TValue;
}

/**
 * Result of a chronological feed query.
 */
export interface ChronologicalFeedPage<CursorValue, TInstance> {
  rows: TInstance[];
  hasMore: boolean;
  nextCursor?: CursorValue;
}

/**
 * Options for chronological feed pagination on date-backed fields.
 */
export interface ChronologicalFeedOptions<
  TData extends JsonObject,
  K extends Extract<DateKeys<TData>, string>,
> {
  /**
   * Date-backed manifest key to use as the cursor (camelCase).
   */
  cursorField: K;
  /**
   * Exclusive cursor value returned by the previous page (Date).
   */
  cursor?: NonNullable<TData[K]>;
  /**
   * Sort direction; defaults to DESC for newest-first feeds.
   */
  direction?: 'ASC' | 'DESC';
  /**
   * Page size; defaults to 10.
   */
  limit?: number;
}

export interface CompositeFeedCursor {
  timestamp: string;
  tieBreaker: string;
}

export interface CompositeFeedPage<TInstance>
  extends ChronologicalFeedPage<CompositeFeedCursor, TInstance> {
  /** Lossless cursor for the last returned row, including on the final page. */
  lastCursor?: CompositeFeedCursor;
}

export type CompositeFeedOptions<
  TData extends JsonObject,
  K extends Extract<DateKeys<TData>, string>,
> = Omit<ChronologicalFeedOptions<TData, K>, 'cursor'> & {
  /** Persisted field whose value uniquely identifies a matching row. */
  tieBreaker: Extract<keyof TData, string>;
  cursor?: CompositeFeedCursor;
};

/**
 * A function with any parameter types. Method syntax makes parameters compare
 * bivariantly, so functions with specific parameters match under
 * `strictFunctionTypes`, while unannotated ones are still typed as `unknown`.
 */
export type Method<TResult = unknown> = { method(...args: unknown[]): TResult }['method'];

type OperatorResultForKey<TOps, K extends PropertyKey> = {
  [P in keyof TOps]: TOps[P] extends Method<FilterWhereOperator<infer Keys, infer TValue>>
    ? K extends Keys
      ? FilterWhereOperator<K, TValue>
      : never
    : never;
}[keyof TOps];

export type FilterWhereLiteral<TRecord extends JsonObject, TOps> = Partial<{
  [K in keyof TRecord]: TRecord[K] | OperatorResultForKey<TOps, K & PropertyKey>;
}>;

export interface TransactionOptions {
  transaction?: PoolClient | null;
}

export interface SaveOptions extends TransactionOptions {
  skipValidation?: boolean;
  includeSensitive?: string[];
  updateSensitive?: string[];
}

export interface InsertIfAbsentOptions<TData extends JsonObject> extends TransactionOptions {
  conflictFields: readonly (keyof TData & string)[];
}

export interface UpsertOptions<TData extends JsonObject> extends InsertIfAbsentOptions<TData> {
  updateFields: readonly (keyof TData & string)[];
  /** Sensitive schema fields explicitly allowed in the conflict update. */
  updateSensitive?: readonly (keyof TData & string)[];
  /** Sensitive schema fields to include in the returned instance. */
  includeSensitive?: readonly (keyof TData & string)[];
}

export interface DeleteOptions extends TransactionOptions {
  soft?: boolean;
  /**
   * Required to hard-delete from a model with revision tracking. When set,
   * matching documents are removed together with their archived revisions.
   * Prefer `deleteAllRevisions(user)` for the usual soft delete.
   */
  purge?: boolean;
}

export interface FilteredUpdateOptions<Field extends string, DataField extends string = Field>
  extends TransactionOptions {
  returning?: readonly Field[];
  updateSensitive?: readonly DataField[];
}

export interface FilteredUpdateResult<Row> {
  rowCount: number;
  rows: Array<Readonly<Row>>;
}

export interface RevisionMetadata extends TransactionOptions {
  tags?: string[];
  date?: Date;
}

export interface RevisionActor {
  id: string;
}

export interface RowLockOptions {
  /** Omit rows that another transaction has locked. */
  skipLocked?: boolean;
}

export interface ReadOptions extends TransactionOptions {
  forUpdate?: boolean;
}

export interface GetOptions extends JsonObject {
  transaction?: PoolClient | null | boolean | JsonObject;
  forUpdate?: boolean | JsonObject;
  includeSensitive?: string[];
}

/**
 * Core behaviour shared by every model instance irrespective of its schema.
 * This mirrors the public surface area exposed by the DAL: change tracking,
 * persistence helpers, and the value accessors that respect camel↔snake
 * mappings. Model authors rarely reference this directly—use
 * {@link ModelInstance} instead, which intersects these behaviours with the
 * inferred data fields.
 */
export interface ModelInstanceCore<TData extends JsonObject, TVirtual extends JsonObject> {
  _data: Record<string, unknown>;
  _changed: Set<string>;
  _isNew: boolean;
  _originalData: Record<string, unknown>;

  save(options?: SaveOptions): Promise<ModelInstance<TData, TVirtual>>;
  saveAll(joinOptions?: JoinOptions): Promise<ModelInstance<TData, TVirtual>>;
  delete(options?: DeleteOptions): Promise<boolean>;
  getValue<K extends keyof (TData & TVirtual)>(key: K): (TData & TVirtual)[K];
  setValue<K extends keyof (TData & TVirtual)>(key: K, value: (TData & TVirtual)[K]): void;
  generateVirtualValues(): void;

  [key: string]: unknown;
}

/**
 * Concrete instance shape exported to application code. Combines the stored
 * fields inferred from the manifest (`TData`), any virtual fields
 * (`TVirtual`), and the shared DAL behaviours defined in
 * {@link ModelInstanceCore}.
 */
export type ModelInstance<
  TData extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
> = TData & TVirtual & ModelInstanceCore<TData, TVirtual>;

type ExtractArray<T> = Extract<T, readonly unknown[] | unknown[]>;

type ArrayElement<T> =
  ExtractArray<T> extends readonly (infer U)[]
    ? U
    : ExtractArray<T> extends (infer U)[]
      ? U
      : never;

type StringArrayKeys<T> = {
  [K in keyof T]-?: ExtractArray<T[K]> extends never
    ? never
    : ArrayElement<T[K]> extends string
      ? K
      : never;
}[keyof T];

type ComparablePrimitive = string | number | bigint | Date;

type ComparableKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends ComparablePrimitive ? K : never;
}[keyof T];

export type DateKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends Date ? K : never;
}[keyof T];

export type NumericKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends number | bigint ? K : never;
}[keyof T];

type EqualityComparablePrimitive = string | number | bigint | boolean | Date;

type EqualityComparableKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends EqualityComparablePrimitive ? K : never;
}[keyof T];

type BooleanKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends boolean ? K : never;
}[keyof T];

type JsonObjectKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends JsonObject ? K : never;
}[keyof T];

type StringKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends string ? K : never;
}[keyof T];

type NonEmptyArray<T> = readonly [T, ...T[]] | [T, ...T[]];

/**
 * Helper bag exposed as `Model.ops`. Call helpers at the point where you build
 * a predicate literal so TypeScript can associate the result with the
 * corresponding field; caching helper *results* widens their allowed keys.
 */
export interface FilterWhereOperators<TRecord extends JsonObject> {
  neq<K extends keyof TRecord>(value: TRecord[K] | null): FilterWhereOperator<K, TRecord[K] | null>;
  lt<K extends ComparableKeys<TRecord>>(
    value: NonNullable<TRecord[K]>
  ): FilterWhereOperator<K, NonNullable<TRecord[K]>>;
  lte<K extends ComparableKeys<TRecord>>(
    value: NonNullable<TRecord[K]>
  ): FilterWhereOperator<K, NonNullable<TRecord[K]>>;
  gt<K extends ComparableKeys<TRecord>>(
    value: NonNullable<TRecord[K]>
  ): FilterWhereOperator<K, NonNullable<TRecord[K]>>;
  gte<K extends ComparableKeys<TRecord>>(
    value: NonNullable<TRecord[K]>
  ): FilterWhereOperator<K, NonNullable<TRecord[K]>>;
  containsAll<K extends StringArrayKeys<TRecord>>(
    value: string | readonly string[] | string[]
  ): FilterWhereOperator<K, TRecord[K]>;
  containsAny<K extends StringArrayKeys<TRecord>>(
    value: string | readonly string[] | string[]
  ): FilterWhereOperator<K, TRecord[K]>;
  in<K extends EqualityComparableKeys<TRecord>, TValue extends TRecord[K]>(
    values: NonEmptyArray<TValue>,
    options?: { cast?: string }
  ): FilterWhereOperator<K, TValue[]>;
  notIn<K extends EqualityComparableKeys<TRecord>, TValue extends TRecord[K]>(
    values: NonEmptyArray<TValue>,
    options?: { cast?: string }
  ): FilterWhereOperator<K, TValue[]>;
  not<K extends BooleanKeys<TRecord>>(): FilterWhereOperator<K, true>;
  between<K extends ComparableKeys<TRecord>>(
    lower: NonNullable<TRecord[K]>,
    upper: NonNullable<TRecord[K]>,
    options?: {
      leftBound?: 'open' | 'closed';
      rightBound?: 'open' | 'closed';
    }
  ): FilterWhereOperator<
    K,
    {
      lower: NonNullable<TRecord[K]>;
      upper: NonNullable<TRecord[K]>;
      options: {
        leftBound: 'open' | 'closed';
        rightBound: 'open' | 'closed';
      };
    }
  >;
  notBetween<K extends ComparableKeys<TRecord>>(
    lower: NonNullable<TRecord[K]>,
    upper: NonNullable<TRecord[K]>,
    options?: {
      leftBound?: 'open' | 'closed';
      rightBound?: 'open' | 'closed';
    }
  ): FilterWhereOperator<
    K,
    {
      lower: NonNullable<TRecord[K]>;
      upper: NonNullable<TRecord[K]>;
      options: {
        leftBound: 'open' | 'closed';
        rightBound: 'open' | 'closed';
      };
    }
  >;
  jsonContains<K extends JsonObjectKeys<TRecord>>(
    value: JsonObject
  ): FilterWhereOperator<K, JsonObject>;
  ilike<K extends StringKeys<TRecord>>(pattern: string): FilterWhereOperator<K, string>;
  like<K extends StringKeys<TRecord>>(pattern: string): FilterWhereOperator<K, string>;
  notLike<K extends StringKeys<TRecord>>(pattern: string): FilterWhereOperator<K, string>;
  notIlike<K extends StringKeys<TRecord>>(pattern: string): FilterWhereOperator<K, string>;
}

/**
 * Extension of {@link ModelInstance} used by revision-enabled models.
 * Adds revision metadata properties plus helpers such as `newRevision`.
 */
export type RevisionFieldMap = {
  _revID?: string;
  _revUser?: string;
  _revDate?: Date;
  _revTags?: string[];
  _revSummary?: Record<string, string> | null;
  _revDeleted?: boolean;
  _oldRevOf?: string | null;
};

export type VersionedModelInstance<
  TData extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
> = ModelInstance<TData, TVirtual> &
  RevisionFieldMap & {
    newRevision<
      TThis extends VersionedModelInstance<TData, TVirtual> = VersionedModelInstance<
        TData,
        TVirtual
      >,
    >(this: TThis, user: RevisionActor | null, options?: RevisionMetadata): Promise<TThis>;
    deleteAllRevisions<
      TThis extends VersionedModelInstance<TData, TVirtual> = VersionedModelInstance<
        TData,
        TVirtual
      >,
    >(this: TThis, user?: RevisionActor | null, options?: RevisionMetadata): Promise<TThis>;
  };

export type RevisionDataRecord = JsonObject & RevisionFieldMap;

/** Persisted fields available to a projection, including versioned metadata. */
declare const expressionData: unique symbol;

/**
 * Carries a model's expression field types on its instance type, without
 * exposing them as instance properties: expression fields are evaluated only
 * when a query names them.
 */
export interface ExpressionFieldCarrier<TExpressions extends JsonObject> {
  readonly [expressionData]?: TExpressions;
}

/** Expression field types of a model instance type. */
export type ExpressionData<TInstance> = TInstance extends {
  readonly [expressionData]?: infer TExpressions extends JsonObject;
}
  ? TExpressions
  : Record<never, never>;

/** Fields a query can filter on: persisted fields and expression fields. */
export type FilterableData<TData, TInstance> = TData & ExpressionData<TInstance>;

export type SelectableData<TData, TInstance> = PersistedSelectableData<TData, TInstance> &
  ExpressionData<TInstance>;

/**
 * Persisted and revision fields, without expression fields. Used where a
 * query compares columns directly: batch `_apply` filters and correlations.
 */
export type PersistedSelectableData<TData, TInstance> = TData &
  (TInstance extends { newRevision: unknown } ? RevisionFieldMap : Record<never, never>);

/**
 * A statement as rev-dal sends it to PostgreSQL: the SQL text and its bound
 * parameter values. Returned by `toSQL()`.
 */
export interface SqlStatement {
  readonly text: string;
  readonly params: readonly unknown[];
}

export type ExplainFormat = 'text' | 'json';

export interface ExplainOptions<Format extends ExplainFormat = ExplainFormat> {
  /**
   * Run the statement and report actual times and row counts. Statements that
   * write or lock rows are rolled back to a savepoint afterwards.
   */
  analyze?: boolean;
  /** `text` (default) returns the plan as a string; `json` as PostgreSQL's JSON plan. */
  format?: Format;
}

/** A plan from `explain()`: a string for `text`, PostgreSQL's JSON plan array for `json`. */
export type ExplainResult<Format extends ExplainFormat> = Format extends 'json'
  ? JsonObject[]
  : string;

/** A terminal query returning plain, shallowly frozen rows rather than models. */
export interface ProjectedQuery<Row> extends PromiseLike<Readonly<Row>[]> {
  run(): Promise<Readonly<Row>[]>;
  first(): Promise<Readonly<Row> | null>;
}

export type InstanceMethod<TInstance extends ModelInstance = ModelInstance> = {
  method(this: TInstance, ...args: unknown[]): unknown;
}['method'];

/**
 * A relation with a typed `target()`: the target model and the target field
 * the relation joins on.
 */
export interface BatchRelation<Target = unknown, Key extends string = string> {
  readonly target: Target;
  readonly key: Key;
}

/** Selectable data of each typed relation target. */
export type BatchRelationData<TBatchData extends Record<string, BatchRelation>> = {
  [Name in keyof TBatchData]: SelectableModelData<TBatchData[Name]['target']>;
};

type RelationTargetInstance<Relation extends BatchRelation> = Relation['target'] extends {
  prototype: infer Instance;
}
  ? Instance
  : unknown;

export type FilterWhereJoinSpec<
  TRelations extends string,
  TBatchData extends Record<string, BatchRelation> = Record<never, never>,
> = keyof TBatchData extends never
  ? Partial<Record<TRelations, boolean | JsonObject>>
  : {
      [Name in TRelations]?:
        | boolean
        | (JsonObject & {
            /** Load only these target fields, plus the key, as plain read-only rows. */
            fields?: Name extends keyof TBatchData
              ? readonly FieldName<BatchRelationData<TBatchData>[Name]>[]
              : readonly string[];
            _apply?: (
              builder: JoinApplyBuilder<
                Name extends keyof TBatchData
                  ? PersistedSelectableModelData<TBatchData[Name]['target']>
                  : JsonObject
              >
            ) => unknown;
          });
    };

/** What a relation named in `getJoin()` adds to each returned instance. */
type JoinedValue<Relation extends BatchRelation, Spec> = Spec extends {
  fields: readonly (infer Field extends string)[];
}
  ? Readonly<
      Pick<
        SelectableModelData<Relation['target']>,
        Extract<Field | Relation['key'], keyof SelectableModelData<Relation['target']>>
      >
    >
  : RelationTargetInstance<Relation>;

/**
 * Relations loaded by `getJoin(spec)`: a to-one relation is its target or
 * `null`, a to-many relation an array. Relations without a typed target are
 * left as they are.
 */
export type JoinedRelations<
  Spec,
  TBatchData extends Record<string, BatchRelation>,
  TRelationData extends Record<string, JsonObject>,
> = {
  [Name in keyof Spec as Name extends keyof TBatchData
    ? Spec[Name] extends false | undefined
      ? never
      : Name
    : never]: Name extends keyof TBatchData
    ?
        | (Name extends keyof TRelationData
            ? JoinedValue<TBatchData[Name], Spec[Name]> | null
            : JoinedValue<TBatchData[Name], Spec[Name]>[])
        // A non-literal boolean may skip the join, leaving the property unset.
        | ([Extract<Spec[Name], false>] extends [never] ? never : undefined)
    : never;
};

export type ModelViewBuilder<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
> = FilterWhereQueryBuilder<TData, TVirtual, TInstance, TRelations> &
  ModelQueryBuilder<TData, TVirtual, TInstance, TRelations>;

export interface ModelViewDefinition<
  TInstance extends ModelInstance = ModelInstance,
  TView extends JsonObject = JsonObject,
> {
  description?: string;
  project(instance: TInstance): TView;
}

export interface ModelViewFetchOptions<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
> {
  includeSensitive?: Extract<keyof TData, string>[];
  configure?(builder: ModelViewBuilder<TData, TVirtual, TInstance, TRelations>): void;
}

/**
 * Select the earliest or latest matching revision for each document.
 */
export interface RevisionPerDocumentOptions {
  order?: 'first' | 'last';
  documentIds?: readonly string[];
}

export interface RelationOrderOptions {
  /** Defaults to the junction for a through relation and the target for a direct relation. */
  source?: 'target' | 'junction';
}

/** Field names of `Data`, or any string when `Data` is not typed. */
type FieldName<Data> = Extract<keyof Data, string>;

/**
 * A root field, or a `relation.field` path on a declared to-one relation.
 * Accepted by `distinctOn()` and `orderBy()`.
 */
type FieldPath<Root, Related> =
  | FieldName<Root>
  | {
      [Name in FieldName<Related>]: `${Name}.${FieldName<Related[Name]>}`;
    }[FieldName<Related>];

/** Fields of the named relation's target, or any string when the target is not typed. */
type RelatedField<Related, Name> = Name extends keyof Related ? FieldName<Related[Name]> : string;

/** The value type of a related field, for equality comparisons. */
type RelatedValue<Related, Name, Field> = Name extends keyof Related
  ? Field extends keyof Related[Name]
    ? Exclude<Related[Name][Field], undefined>
    : unknown
  : unknown;

/** Comparisons accepted by `whereRelated()`; values are always bound parameters. */
export type RelatedComparison =
  | '='
  | '!='
  | '<>'
  | '<'
  | '<='
  | '>'
  | '>='
  | 'LIKE'
  | 'NOT LIKE'
  | 'ILIKE'
  | 'NOT ILIKE'
  | 'IS'
  | 'IS NOT';

export type AggregateFunction = 'COUNT' | 'AVG' | 'SUM' | 'MIN' | 'MAX';

/** Numeric field names of `Data`, or any string when `Data` is not typed. */
export type NumericFieldName<Data> = string extends keyof Data
  ? string
  : Extract<NumericKeys<Data>, string>;

/** `AVG` and `SUM` take numeric fields; `COUNT`, `MIN` and `MAX` take any field. */
type AggregateField<Data, Func> = string extends keyof Data
  ? string
  : Func extends 'AVG' | 'SUM'
    ? NumericFieldName<Data>
    : FieldName<Data>;

type GroupByFields<Data> = FieldName<Data> | readonly FieldName<Data>[];

export interface ModelQueryBuilder<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
  TRelationData extends Record<string, JsonObject> = Record<TRelations, JsonObject>,
> extends PromiseLike<TInstance[]> {
  run(): Promise<TInstance[]>;
  first(): Promise<TInstance | null>;
  withTransaction(transaction: PoolClient): this;
  forUpdate(options?: RowLockOptions): this;
  includeSensitive(
    fields: string | string[]
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  getJoin(
    joinSpec: FilterWhereJoinSpec<TRelations>
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  distinctOn(
    first: FieldPath<SelectableData<TData, TInstance>, TRelationData>,
    ...rest: FieldPath<SelectableData<TData, TInstance>, TRelationData>[]
  ): this;
  orderBy(
    field: FieldPath<SelectableData<TData, TInstance>, TRelationData>,
    direction?: 'ASC' | 'DESC'
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  orderByRelation<Name extends TRelations>(
    relation: Name,
    field: RelatedField<TRelationData, Name>,
    direction?: 'ASC' | 'DESC',
    options?: RelationOrderOptions
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  orderByRelation(
    relation: TRelations,
    field: string,
    direction: 'ASC' | 'DESC' | undefined,
    options: RelationOrderOptions & { source: 'junction' }
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  limit(count: number): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  between(
    startDate: Date,
    endDate: Date,
    options?: JsonObject
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  contains(
    field: string,
    value: unknown
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  groupBy(
    fields: GroupByFields<SelectableData<TData, TInstance>>
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  delete(options?: DeleteOptions): Promise<number>;
  deleteById(id: string, options?: DeleteOptions): Promise<number>;
  count(): Promise<number>;
  average(field: string): Promise<number | null>;
  aggregateGrouped<Func extends AggregateFunction>(
    func: Func,
    options?: { aggregateField?: AggregateField<SelectableData<TData, TInstance>, Func> }
  ): Promise<Map<string, number>>;
  [key: string]: unknown;
}

type NonEmptyProjectionFields<Field> = readonly [Field, ...Field[]] | readonly [...Field[], Field];

export type RelationProjection<Models extends Record<string, JsonObject>> = {
  [Name in keyof Models]?: {
    fields: NonEmptyProjectionFields<Extract<keyof Models[Name], string>>;
    includeSensitive?: readonly Extract<keyof Models[Name], string>[];
  };
};

type IsUnion<Value, Whole = Value> = Value extends Whole
  ? [Whole] extends [Value]
    ? false
    : true
  : never;

type MandatoryProjectionKeys<Fields> = Fields extends readonly [infer Head, ...infer Tail]
  ? (IsUnion<Head> extends false ? Head : never) | MandatoryProjectionKeys<Tail>
  : Fields extends readonly [...infer Prefix, infer Last]
    ? MandatoryProjectionKeys<Prefix> | (IsUnion<Last> extends false ? Last : never)
    : never;

type ConservativeProjection<
  Model,
  Fields,
  Selected extends keyof Model,
> = Fields extends readonly (infer Field)[]
  ? Pick<Model, Selected | (MandatoryProjectionKeys<Fields> & keyof Model)> &
      Partial<Pick<Model, Exclude<Field & keyof Model, Selected | MandatoryProjectionKeys<Fields>>>>
  : never;

type LastUnionMember<Value> = (
  Value extends unknown
    ? (accept: () => Value) => void
    : never
) extends (accept: infer Overloads) => void
  ? Overloads extends () => infer Last
    ? Last
    : never
  : never;

type FourAlternatives = [unknown, unknown, unknown, unknown];
type ExactProjectionBudget = [
  ...FourAlternatives,
  ...FourAlternatives,
  ...FourAlternatives,
  ...FourAlternatives,
];

// Add the existing combination count once per alternative, stopping at the budget.
type CountProjectionChoices<
  Remaining,
  Combinations extends unknown[],
  Total extends unknown[] = [],
> = Total extends [...ExactProjectionBudget, unknown, ...unknown[]]
  ? never
  : [Remaining] extends [never]
    ? Total
    : CountProjectionChoices<
        Exclude<Remaining, LastUnionMember<Remaining>>,
        Combinations,
        [...Total, ...Combinations]
      >;

type ProjectedChoice<
  Model,
  Head,
  Tail,
  Selected extends keyof Model,
  Combinations extends unknown[],
> = Head extends keyof Model ? ProjectedFields<Model, Tail, Selected | Head, Combinations> : never;

type ProjectedUnion<
  Model,
  Fields,
  Head,
  Tail,
  Selected extends keyof Model,
  NextCount extends unknown[],
> = [NextCount] extends [never]
  ? ConservativeProjection<Model, Fields, Selected>
  : ProjectedChoice<Model, Head, Tail, Selected, NextCount>;

type ProjectedFields<
  Model,
  Fields,
  Selected extends keyof Model = never,
  Combinations extends unknown[] = [unknown],
> = Fields extends readonly []
  ? Pick<Model, Selected>
  : Fields extends readonly [infer Head, ...infer Tail]
    ? IsUnion<Head> extends true
      ? ProjectedUnion<
          Model,
          Fields,
          Head,
          Tail,
          Selected,
          CountProjectionChoices<Head, Combinations>
        >
      : ProjectedChoice<Model, Head, Tail, Selected, Combinations>
    : ConservativeProjection<Model, Fields, Selected>;

type ProjectedRelation<Model, Selection> = Selection extends {
  fields: infer Fields;
}
  ? Readonly<ProjectedFields<Model, Fields>> | null
  : never;

type ProjectedRelationBranch<Models, Selection> = {
  readonly [Name in keyof Selection & keyof Models as undefined extends Selection[Name]
    ? never
    : Name]: ProjectedRelation<Models[Name], Selection[Name]>;
} & {
  readonly [Name in keyof Selection & keyof Models as [NonNullable<Selection[Name]>] extends [never]
    ? never
    : undefined extends Selection[Name]
      ? Name
      : never]?: ProjectedRelation<Models[Name], Selection[Name]>;
};

export type ProjectedRelations<Models, Selection> = Selection extends unknown
  ? ProjectedRelationBranch<Models, Selection>
  : never;

type KeysOfUnion<Value> = Value extends unknown ? keyof Value : never;

declare const persistedModelData: unique symbol;

export type PersistedModelData<Model> = Model extends {
  readonly [persistedModelData]?: infer Data extends JsonObject;
}
  ? Data
  : never;

export type SelectableModelData<Model> = SelectableData<
  PersistedModelData<Model>,
  Model extends { prototype: infer Instance } ? Instance : unknown
>;

/** A model's persisted and revision fields, without expression fields. */
export type PersistedSelectableModelData<Model> = PersistedSelectableData<
  PersistedModelData<Model>,
  Model extends { prototype: infer Instance } ? Instance : unknown
>;

/**
 * Query builder with typed predicates, revision guards, and helpers.
 */
export interface FilterWhereQueryBuilder<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
  TRelationData extends Record<string, JsonObject> = Record<TRelations, JsonObject>,
  TBatchData extends Record<string, BatchRelation> = Record<never, never>,
  THasRevisions extends boolean = boolean,
> extends PromiseLike<TInstance[]> {
  and(
    criteria: FilterWhereLiteral<
      FilterableData<TData, TInstance>,
      FilterWhereOperators<FilterableData<TData, TInstance>>
    >
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  select<
    const Fields extends NonEmptyProjectionFields<
      Extract<keyof SelectableData<TData, TInstance>, string>
    >,
  >(...fields: Fields): ProjectedQuery<ProjectedFields<SelectableData<TData, TInstance>, Fields>>;
  selectRelated<
    const Fields extends readonly Extract<keyof SelectableData<TData, TInstance>, string>[],
    const Relations extends RelationProjection<TRelationData>,
  >(options: {
    fields: Fields;
    relations: Relations & Record<Exclude<KeysOfUnion<Relations>, keyof TRelationData>, never>;
  }): ProjectedQuery<
    ProjectedFields<SelectableData<TData, TInstance>, Fields> &
      ProjectedRelations<TRelationData, Relations>
  >;
  or(
    criteria: FilterWhereLiteral<
      FilterableData<TData, TInstance>,
      FilterWhereOperators<FilterableData<TData, TInstance>>
    >
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  includeDeleted(): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  includeStale(): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  includeSensitive(
    fields: string | string[]
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  /**
   * Get all revisions of a document (current + archived) ordered by revision date.
   */
  getAllRevisions(
    documentId: string
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  /**
   * Find a specific revision by its revision ID within a document's history.
   */
  getRevisionByRevId(
    revId: string,
    documentId: string
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  distinctOn(
    first: FieldPath<SelectableData<TData, TInstance>, TRelationData>,
    ...rest: FieldPath<SelectableData<TData, TInstance>, TRelationData>[]
  ): this;
  revisionPerDocument(
    this: [THasRevisions] extends [false] ? never : this,
    options?: RevisionPerDocumentOptions
  ): this;
  /**
   * Order by a root field, or by a `relation.field` path on a declared to-one
   * relation.
   */
  orderBy(
    field: FieldPath<SelectableData<TData, TInstance>, TRelationData>,
    direction?: 'ASC' | 'DESC'
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  /**
   * Order by a field of a relation's target. Fields are typed for declared
   * to-one relations. Junction columns of a through relation are not typed.
   */
  orderByRelation<Name extends TRelations>(
    relation: Name,
    field: RelatedField<TRelationData, Name>,
    direction?: 'ASC' | 'DESC',
    options?: RelationOrderOptions
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  orderByRelation(
    relation: TRelations,
    field: string,
    direction: 'ASC' | 'DESC' | undefined,
    options: RelationOrderOptions & { source: 'junction' }
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  increment<
    K extends Extract<NumericKeys<TData>, string>,
    R extends Extract<keyof TData, string> = K,
  >(
    field: K,
    options?: { by?: number; returning?: R[] }
  ): Promise<{ rowCount: number; rows: Array<Pick<TData, R>> }>;
  decrement<
    K extends Extract<NumericKeys<TData>, string>,
    R extends Extract<keyof TData, string> = K,
  >(
    field: K,
    options?: { by?: number; returning?: R[] }
  ): Promise<{ rowCount: number; rows: Array<Pick<TData, R>> }>;
  limit(
    count: number
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  sample(count?: number): Promise<TInstance[]>;
  offset(
    count: number
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  /**
   * Include related records. Use `true` for all relations - the system
   * automatically selects inline join for one-to-one or batch loader for
   * one-to-many based on the relation's cardinality in the manifest.
   */
  getJoin<const Spec extends FilterWhereJoinSpec<TRelations, TBatchData>>(
    joinSpec: Spec
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance & JoinedRelations<Spec, TBatchData, TRelationData>,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  /**
   * Filter on a field of a relation's target. With the default `=`
   * comparison, the value is typed from that field; `null` matches `IS NULL`.
   */
  whereRelated<
    Name extends TRelations,
    Field extends RelatedField<BatchRelationData<TBatchData>, Name>,
  >(
    relation: Name,
    field: Field,
    value: RelatedValue<BatchRelationData<TBatchData>, Name, Field>
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  whereRelated<Name extends TRelations>(
    relation: Name,
    field: RelatedField<BatchRelationData<TBatchData>, Name>,
    value: unknown,
    operator: Exclude<RelatedComparison, 'IS' | 'IS NOT'>
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  whereRelated<Name extends TRelations>(
    relation: Name,
    field: RelatedField<BatchRelationData<TBatchData>, Name>,
    value: null | boolean,
    operator: 'IS' | 'IS NOT'
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  whereExists<Target extends { tableName: string }>(
    model: Target,
    options: ModelCorrelationOptions<Target, PersistedSelectableData<TData, TInstance>>
  ): this;
  whereIn(
    field: Extract<keyof FilterableData<TData, TInstance>, string>,
    values: unknown[],
    options?: { cast?: string }
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  revisionData(
    criteria: FilterWhereLiteral<RevisionDataRecord, FilterWhereOperators<RevisionDataRecord>>
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  groupBy(
    fields: GroupByFields<SelectableData<TData, TInstance>>
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  run(): Promise<TInstance[]>;
  first(): Promise<TInstance | null>;
  /**
   * Return the statement a terminal method would send, without sending it.
   * The callback receives a copy of this query; without one, the statement is
   * the one `run()` would send.
   */
  toSQL(execute?: (query: this) => PromiseLike<unknown>): Promise<SqlStatement>;
  /**
   * Run `EXPLAIN` on the statement `toSQL()` would return and return the plan.
   * The callback, if given, selects the terminal method as for `toSQL()`.
   */
  explain<Format extends ExplainFormat = 'text'>(
    options?: ExplainOptions<Format>
  ): Promise<ExplainResult<Format>>;
  explain<Format extends ExplainFormat = 'text'>(
    execute: (query: this) => PromiseLike<unknown>,
    options?: ExplainOptions<Format>
  ): Promise<ExplainResult<Format>>;
  withTransaction(transaction: PoolClient): this;
  forUpdate(options?: RowLockOptions): this;
  count(): Promise<number>;
  average(field: NumericFieldName<FilterableData<TData, TInstance>>): Promise<number | null>;
  aggregateGrouped<Func extends AggregateFunction>(
    func: Func,
    options?: { aggregateField?: AggregateField<SelectableData<TData, TInstance>, Func> }
  ): Promise<Map<string, number>>;
  update<const Fields extends readonly Extract<keyof TData, string>[] = readonly []>(
    data: Partial<TData>,
    options?: Omit<FilteredUpdateOptions<Extract<keyof TData, string>>, 'returning'> & {
      returning?: Fields;
    }
  ): Promise<FilteredUpdateResult<ProjectedFields<TData, Fields>>>;
  delete(options?: DeleteOptions): Promise<number>;
  deleteById(id: string, options?: DeleteOptions): Promise<number>;
  chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: CompositeFeedOptions<TData, K>
  ): Promise<CompositeFeedPage<TInstance>>;
  chronologicalFeed<K extends Extract<DateKeys<TData>, string>>(
    options: ChronologicalFeedOptions<TData, K>
  ): Promise<ChronologicalFeedPage<NonNullable<TData[K]>, TInstance>>;
}

/**
 * Runtime constructor exported by each manifest. It exposes the DAL's static
 * helpers (`create`, `get`, `filterWhere`, etc.) while producing instances typed as
 * {@link ModelInstance}. Individual models extend this interface with their
 * own static methods through `ThisType` in the manifest definition.
 */
export interface ModelConstructor<
  TData extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
  TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
  TRelations extends string = string,
  TRelationData extends Record<string, JsonObject> = Record<TRelations, JsonObject>,
  TBatchData extends Record<string, BatchRelation> = Record<never, never>,
  THasRevisions extends boolean = boolean,
> {
  new (data?: Partial<TData & TVirtual>): TInstance;
  [persistedModelData]?: TData;
  tableName: string;
  schema: Record<string, ModelSchemaField>;
  dal: DataAccessLayer;
  prototype: TInstance;

  createFromRow(row: JsonObject): TInstance;

  get(id: string, options?: GetOptions, readOptions?: ReadOptions): Promise<TInstance>;
  getAll(...ids: string[]): Promise<TInstance[]>;
  getAll(options: ReadOptions, ...ids: string[]): Promise<TInstance[]>;
  filterWhere(
    criteria: FilterWhereLiteral<
      FilterableData<TData, TInstance>,
      FilterWhereOperators<FilterableData<TData, TInstance>>
    >
  ): FilterWhereQueryBuilder<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    THasRevisions
  >;
  create(data: Partial<TData>, options?: JsonObject): Promise<TInstance>;
  upsert(data: Partial<TData>, options: UpsertOptions<TData>): Promise<TInstance>;
  insertIfAbsent(data: Partial<TData>, options: InsertIfAbsentOptions<TData>): Promise<boolean>;
  update(id: string, data: Partial<TData>): Promise<TInstance>;
  delete(id: string, options?: DeleteOptions): Promise<boolean>;

  orderBy(
    field: FieldPath<SelectableData<TData, TInstance>, TRelationData>,
    direction?: 'ASC' | 'DESC'
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  limit(count: number): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  /**
   * Attach related records defined in the manifest.
   *
   * Use `true` for all relations. The system automatically selects the optimal
   * join strategy based on the relation's cardinality: inline join for `one`
   * relations, batch loader for `many` relations.
   */
  getJoin(
    joinSpec: FilterWhereJoinSpec<TRelations>
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  between(
    startDate: Date,
    endDate: Date,
    options?: JsonObject
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  contains(
    field: string,
    value: unknown
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;
  getMultipleNotStaleOrDeleted(
    ids: string[]
  ): ModelQueryBuilder<TData, TVirtual, TInstance, TRelations, TRelationData>;

  define(name: string, handler: InstanceMethod<TInstance>): void;
  defineRelation(name: string, config: JsonObject): void;
  defineView<TView extends JsonObject = JsonObject>(
    name: string,
    definition: ModelViewDefinition<TInstance, TView>
  ): void;

  readonly ops: FilterWhereOperators<FilterableData<TData, TInstance>>;
  getView<TView extends JsonObject = JsonObject>(
    name: string
  ): ModelViewDefinition<TInstance, TView> | null;
  fetchView<TView extends JsonObject = JsonObject>(
    name: string,
    options?: ModelViewFetchOptions<TData, TVirtual, TInstance, TRelations>
  ): Promise<TView[]>;
  loadManyRelated(
    relationName: TRelations,
    sourceIds: string[]
  ): Promise<Map<string, ModelInstance<JsonObject, JsonObject>[]>>;
  addManyRelated(
    relationName: TRelations,
    sourceId: string,
    targetIds: string[],
    options?: { onConflict?: 'ignore' | 'error' }
  ): Promise<void>;

  [key: string]: unknown;
}

export interface VersionedModelConstructor<
  TData extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
  TInstance extends VersionedModelInstance<TData, TVirtual> = VersionedModelInstance<
    TData,
    TVirtual
  >,
  TRelations extends string = string,
  TRelationData extends Record<string, JsonObject> = Record<TRelations, JsonObject>,
  TBatchData extends Record<string, BatchRelation> = Record<never, never>,
> extends ModelConstructor<
    TData,
    TVirtual,
    TInstance,
    TRelations,
    TRelationData,
    TBatchData,
    true
  > {
  createFirstRevision(user: RevisionActor, options?: RevisionMetadata): Promise<TInstance>;
  getNotStaleOrDeleted(id: string, joinOptions?: JoinOptions): Promise<TInstance>;
}

export interface DataAccessLayer {
  schemaNamespace?: string;
  connect(): Promise<this>;
  disconnect(): Promise<void>;
  migrate(): Promise<void>;
  rollback(migrationsPath?: string): Promise<void>;
  query<TRecord extends JsonObject = JsonObject>(
    text: string,
    params?: unknown[],
    client?: Pool | PoolClient | null
  ): Promise<QueryResult<TRecord>>;
  getModel<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TRelations extends string = string,
  >(name: string): ModelConstructor<TData, TVirtual, ModelInstance<TData, TVirtual>, TRelations>;
  /**
   * Resolve this DAL's constructor for a `defineModel()`/`referenceModel()`
   * handle, or for a constructor (including a handle cast to a model type).
   */
  getModel<Model extends ModelConstructor>(model: Model): Model;
  /** Resolve a manifest's `tableName` in this DAL's registry, typed from the manifest. */
  getModel<Manifest extends ModelManifest>(manifest: Manifest): InferConstructor<Manifest>;
  createModel<TData extends JsonObject = JsonObject, TVirtual extends JsonObject = JsonObject>(
    name: string,
    schema: Record<string, ModelSchemaField>,
    options?: JsonObject
  ): ModelConstructor<TData, TVirtual>;
  getRegisteredModels(): Map<string, ModelConstructor>;
  getModelRegistry?(): unknown;
  transaction?<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
  /** Tagged template for queries outside the query builder (see `SqlTag`). */
  readonly sql?: SqlTag;
  pool?: Pool | null;
}
