import { cloneRowValue } from '../clone.js';
import { convertPostgreSQLError } from '../errors.js';
import type { JsonObject, ProjectedQuery } from '../model-types.js';
import type { QueryBuilder } from '../query-builder.js';
import { columnReference } from '../sql-identifiers.js';
import { SqlResultColumns } from '../sql-results.js';
import { getPersistedRelationField, getRelationExpressionField } from './join-planning.js';
import { fieldNameList } from './options.js';

/** Compile an independent, terminal projection without model hydration. */
export function project(
  builder: QueryBuilder,
  fields: readonly string[]
): ProjectedQuery<Record<string, unknown>> {
  if (!fields.length) throw new TypeError('select() requires at least one field.');
  if (
    (builder._joins.length &&
      (!builder._distinctOn.length ||
        Object.values(builder._simpleJoins ?? {}).some(join => join.cardinality !== 'one'))) ||
    Object.keys(builder._complexJoins ?? {}).length ||
    builder._groupBy.length
  ) {
    throw new TypeError('select() cannot be combined with getJoin() or groupBy().');
  }
  const results = new SqlResultColumns();
  const read = results.select(fields, field => builder._readableSql(field, 'select'));
  const snapshot = Object.assign(
    Object.create(Object.getPrototypeOf(builder)),
    builder
  ) as typeof builder;
  return snapshot._compileProjection(results.sql, read);
}

export function projectRelations(
  builder: QueryBuilder,
  fields: readonly string[],
  relations: Record<
    string,
    { fields: readonly string[]; includeSensitive?: readonly string[] } | undefined
  >
): ProjectedQuery<Record<string, unknown>> {
  if (
    builder._groupBy.length ||
    Object.keys(builder._complexJoins ?? {}).length ||
    Object.values(builder._simpleJoins ?? {}).some(join => join.cardinality !== 'one')
  ) {
    throw new TypeError('selectRelated() requires a root query with only to-one joins.');
  }
  const snapshot = Object.assign(
    Object.create(Object.getPrototypeOf(builder)),
    builder
  ) as typeof builder;
  snapshot._joins = [...builder._joins];
  snapshot._joinedTargets = Object.assign(Object.create(null), builder._joinedTargets);
  snapshot._aliases = builder._aliasAllocator().copy();
  snapshot._simpleJoins = Object.assign(Object.create(null), builder._simpleJoins);
  const rootFields = [...new Set(fields)];
  const results = new SqlResultColumns();
  const readRoot = results.select(rootFields, field =>
    builder._readableSql(field, 'selectRelated')
  );
  const requested = Object.entries(relations).flatMap(([name, selection]) =>
    selection === undefined ? [] : [{ name, selection, join: snapshot._getJoinInfo(name) }]
  );
  const readers = requested.map(({ name, selection, join }) => {
    if (rootFields.includes(name))
      throw new TypeError(`Projection field '${name}' clashes with a relation.`);
    if (!join || join.cardinality !== 'one') {
      throw new TypeError(
        `selectRelated() requires a declared to-one relation; received '${name}'.`
      );
    }
    if (!selection.fields.length) throw new TypeError(`Select at least one field on '${name}'.`);
    const includeSensitive = fieldNameList(
      selection.includeSensitive,
      `selectRelated() relation '${name}': includeSensitive`
    );
    const target = snapshot._getRelatedModel(name, join);
    if (!target) throw new Error(`Related model not found for relation '${name}'.`);
    const { reference, present } = snapshot._addSimpleJoin(name)!;

    const marker = results.add(`(${present})`);
    const readFields = results.select(selection.fields, field => {
      const persisted = getPersistedRelationField(target, field);
      const expression = persisted ? undefined : getRelationExpressionField(target, field);
      if (!persisted && !expression) {
        throw new TypeError(
          `selectRelated() requires a persisted field on '${name}'; received '${field}'.`
        );
      }
      const sensitive = persisted ? persisted.definition.isSensitive : expression!.isSensitive;
      if (sensitive && !includeSensitive.includes(field)) {
        throw new TypeError(
          `Selecting '${name}.${field}' requires the relation's includeSensitive option.`
        );
      }
      return expression
        ? expression.render(reference)
        : columnReference(persisted!.column, 'configured-identifier', reference);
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

export function compileProjection(
  builder: Pick<QueryBuilder, '_limit' | '_select' | '_buildSelectQuery' | '_query'>,
  columns: string[],
  read: (row: JsonObject) => JsonObject
): ProjectedQuery<JsonObject> {
  // Compile now so later mutations of the originating builder cannot alter the projection.
  const snapshot = builder;
  snapshot._select = columns;
  const all = snapshot._buildSelectQuery();
  snapshot._limit = builder._limit === 0 ? 0 : 1;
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
