import type { ExpressionReference } from './expression.js';
import type { FilterWhereOperators, JsonObject } from './model-types.js';
import type QueryBuilder from './query-builder.js';
import { renderParameterCast } from './sql-identifiers.js';

export const FILTER_OPERATOR_TOKEN = Symbol('lib.reviews.filterWhere.operator');
type Predicate = QueryBuilder['_where'][number];

export type OperatorBuilderContext = {
  builder: QueryBuilder;
  field: string | number | symbol | ExpressionReference;
  mutate: boolean;
};

export interface InternalFilterOperator<K extends PropertyKey, TValue> {
  readonly [FILTER_OPERATOR_TOKEN]: true;
  readonly __allowedKeys: K;
  readonly value: TValue;
  build(context: OperatorBuilderContext): Predicate | null;
}

export function isOperatorToken(
  value: unknown
): value is InternalFilterOperator<PropertyKey, unknown> {
  return Boolean(value && typeof value === 'object' && FILTER_OPERATOR_TOKEN in value);
}

export function makeOperator<K extends PropertyKey, TValue>(
  value: TValue,
  build: (context: OperatorBuilderContext) => Predicate | null
): InternalFilterOperator<K, TValue> {
  return {
    [FILTER_OPERATOR_TOKEN]: true,
    __allowedKeys: null as unknown as K,
    value,
    build,
  };
}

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

/**
 * Normalizes string-or-array helper inputs so the SQL builder always receives a
 * mutable `string[]`. Accepts readonly arrays because call sites often share
 * literals (for example, `Thing.ops.containsAll(thing.urls)`).
 *
 * @param value Single string or readonly array supplied to an operator helper.
 */
function normalizeArrayValue(value: string | readonly string[]): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return [...value];
}

function normalizeNonEmptyArrayValue<T>(value: readonly [T, ...T[]] | [T, ...T[]]): T[] {
  const normalized = Array.from(value) as T[];
  if (normalized.length === 0) {
    throw new TypeError('FilterWhere ops.in requires at least one value.');
  }
  return normalized;
}

function createGroupedPredicate(
  builder: QueryBuilder,
  field: string | number | symbol | ExpressionReference,
  mutate: boolean,
  left: { operator: string; value: unknown; options?: Record<string, unknown> },
  right: { operator: string; value: unknown; options?: Record<string, unknown> },
  conjunction: 'AND' | 'OR'
): Predicate {
  const leftPredicate = builder._createPredicate(field, left.operator, left.value, left.options);
  const rightPredicate = builder._createPredicate(
    field,
    right.operator,
    right.value,
    right.options
  );
  const groupPredicate = {
    type: 'group',
    conjunction,
    predicates: [leftPredicate, rightPredicate],
  } as Predicate;

  if (mutate) {
    builder._where.push(groupPredicate);
  }

  return groupPredicate;
}

type PredicateOptions = Parameters<QueryBuilder['_createPredicate']>[3];

type RangeBounds = { leftBound: 'open' | 'closed'; rightBound: 'open' | 'closed' };

type RangeValue<T> = { lower: T; upper: T; options: RangeBounds };

/**
 * Apply a predicate: `and()` adds it to the builder (mutate), while `or()`
 * only creates it so it can be grouped.
 */
function applyPredicate(
  { builder, field, mutate }: OperatorBuilderContext,
  operator: string,
  value: unknown,
  options?: PredicateOptions
): Predicate {
  return mutate
    ? builder._addWhereCondition(field, operator, value, options)
    : builder._createPredicate(field, operator, value, options);
}

/** Operator comparing the field with one value (`!=`, `<`, `LIKE`, …). */
function comparison<K extends PropertyKey, TValue>(
  operator: string,
  value: TValue,
  options?: PredicateOptions
): InternalFilterOperator<K, TValue> {
  return makeOperator<K, TValue>(value, context =>
    applyPredicate(context, operator, value, options)
  );
}

/**
 * Operator comparing a text-array column with a list of strings
 * (`@>` contains all, `&&` overlaps). An empty list matches everything for
 * `@>` and nothing for `&&`, so `emptyMatches` decides.
 */
function arrayComparison<K extends PropertyKey, TValue>(
  operator: '@>' | '&&',
  value: string | readonly string[],
  emptyMatches: 'all' | 'none'
): InternalFilterOperator<K, TValue> {
  const normalized = normalizeArrayValue(value);
  return makeOperator<K, TValue>(normalized as unknown as TValue, context => {
    if (normalized.length === 0) {
      if (emptyMatches === 'all') {
        return null;
      }
      // Overlap with an empty set is always false: match no rows rather
      // than silently dropping the filter.
      const predicate = context.builder._createMatchNothingPredicate();
      if (context.mutate) {
        context.builder._where.push(predicate);
      }
      return predicate;
    }
    return applyPredicate(context, operator, normalized, { cast: 'text[]' });
  });
}

/** Operator testing membership in a non-empty list (`= ANY`, `!= ALL`). */
function membership<K extends PropertyKey, TValue>(
  operator: '= ANY' | '!= ALL',
  values: readonly [TValue, ...TValue[]] | [TValue, ...TValue[]],
  cast: string | undefined
): InternalFilterOperator<K, TValue[]> {
  const normalized = normalizeNonEmptyArrayValue(values);
  return makeOperator<K, TValue[]>(normalized, context =>
    applyPredicate(context, operator, normalized, {
      valueTransform: (placeholder: string) => `(${renderParameterCast(placeholder, cast)})`,
    })
  );
}

/**
 * Operator testing whether the field lies within (or outside) a range.
 * Bounds default to closed; `outside` negates the range.
 */
function range<K extends PropertyKey, T>(
  lower: T,
  upper: T,
  options: { leftBound?: 'open' | 'closed'; rightBound?: 'open' | 'closed' },
  outside: boolean
): InternalFilterOperator<K, RangeValue<T>> {
  const bounds = {
    leftBound: options.leftBound ?? 'closed',
    rightBound: options.rightBound ?? 'closed',
  } as const;
  const leftOpen = bounds.leftBound === 'open';
  const rightOpen = bounds.rightBound === 'open';
  return makeOperator<K, RangeValue<T>>(
    { lower, upper, options: bounds },
    ({ builder, field, mutate }) =>
      createGroupedPredicate(
        builder,
        field,
        mutate,
        { operator: outside ? (leftOpen ? '<=' : '<') : leftOpen ? '>' : '>=', value: lower },
        { operator: outside ? (rightOpen ? '>=' : '>') : rightOpen ? '<' : '<=', value: upper },
        outside ? 'OR' : 'AND'
      )
  );
}

/**
 * Generates the operator helper bag exposed via `Model.ops`. The helpers are
 * intentionally minimal for now: `neq` works on any field, `containsAll`
 * targets string-array-backed columns for “must include every element”, and
 * `containsAny` uses the overlap operator until we add richer casts.
 */
export function createOperators<TRecord extends JsonObject>(): FilterWhereOperators<TRecord> {
  return {
    neq<K extends keyof TRecord>(value: TRecord[K] | null) {
      return comparison<K, TRecord[K] | null>('!=', value);
    },
    lt<K extends ComparableKeys<TRecord>>(value: NonNullable<TRecord[K]>) {
      return comparison<K, NonNullable<TRecord[K]>>('<', value);
    },
    lte<K extends ComparableKeys<TRecord>>(value: NonNullable<TRecord[K]>) {
      return comparison<K, NonNullable<TRecord[K]>>('<=', value);
    },
    gt<K extends ComparableKeys<TRecord>>(value: NonNullable<TRecord[K]>) {
      return comparison<K, NonNullable<TRecord[K]>>('>', value);
    },
    gte<K extends ComparableKeys<TRecord>>(value: NonNullable<TRecord[K]>) {
      return comparison<K, NonNullable<TRecord[K]>>('>=', value);
    },
    containsAll<K extends StringArrayKeys<TRecord>>(
      value: string | readonly string[] | string[]
    ): InternalFilterOperator<K, TRecord[K]> {
      return arrayComparison<K, TRecord[K]>('@>', value, 'all');
    },
    containsAny<K extends StringArrayKeys<TRecord>>(
      value: string | readonly string[] | string[]
    ): InternalFilterOperator<K, TRecord[K]> {
      return arrayComparison<K, TRecord[K]>('&&', value, 'none');
    },
    in<K extends EqualityComparableKeys<TRecord>, TValue extends TRecord[K]>(
      values: readonly [TValue, ...TValue[]] | [TValue, ...TValue[]],
      options: { cast?: string } = {}
    ): InternalFilterOperator<K, TValue[]> {
      return membership<K, TValue>('= ANY', values, options.cast);
    },
    notIn<K extends EqualityComparableKeys<TRecord>, TValue extends TRecord[K]>(
      values: readonly [TValue, ...TValue[]] | [TValue, ...TValue[]],
      options: { cast?: string } = {}
    ): InternalFilterOperator<K, TValue[]> {
      return membership<K, TValue>('!= ALL', values, options.cast);
    },
    not<K extends BooleanKeys<TRecord>>(): InternalFilterOperator<K, true> {
      return comparison<K, true>('IS NOT', true);
    },
    between<K extends ComparableKeys<TRecord>>(
      lower: NonNullable<TRecord[K]>,
      upper: NonNullable<TRecord[K]>,
      options: { leftBound?: 'open' | 'closed'; rightBound?: 'open' | 'closed' } = {}
    ): InternalFilterOperator<K, RangeValue<NonNullable<TRecord[K]>>> {
      return range<K, NonNullable<TRecord[K]>>(lower, upper, options, false);
    },
    notBetween<K extends ComparableKeys<TRecord>>(
      lower: NonNullable<TRecord[K]>,
      upper: NonNullable<TRecord[K]>,
      options: { leftBound?: 'open' | 'closed'; rightBound?: 'open' | 'closed' } = {}
    ): InternalFilterOperator<K, RangeValue<NonNullable<TRecord[K]>>> {
      return range<K, NonNullable<TRecord[K]>>(lower, upper, options, true);
    },
    jsonContains<K extends JsonObjectKeys<TRecord>>(
      value: JsonObject
    ): InternalFilterOperator<K, JsonObject> {
      return comparison<K, JsonObject>('@>', value, {
        cast: 'jsonb',
        serializeValue: JSON.stringify,
      });
    },
    ilike<K extends StringKeys<TRecord>>(pattern: string): InternalFilterOperator<K, string> {
      return comparison<K, string>('ILIKE', pattern);
    },
    like<K extends StringKeys<TRecord>>(pattern: string): InternalFilterOperator<K, string> {
      return comparison<K, string>('LIKE', pattern);
    },
    notLike<K extends StringKeys<TRecord>>(pattern: string): InternalFilterOperator<K, string> {
      return comparison<K, string>('NOT LIKE', pattern);
    },
    notIlike<K extends StringKeys<TRecord>>(pattern: string): InternalFilterOperator<K, string> {
      return comparison<K, string>('NOT ILIKE', pattern);
    },
  } satisfies FilterWhereOperators<TRecord>;
}
