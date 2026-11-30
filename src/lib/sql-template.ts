import type { PoolClient } from 'pg';
import type { CompiledExpression } from './expression.js';
import type { InferConstructor, ModelManifest } from './model-manifest.js';
import type {
  JsonObject,
  ModelConstructor,
  SelectableModelData,
  SqlStatement,
} from './model-types.js';
import { withQueryCall } from './query/call-context.js';
import { columnReference, isConfiguredIdentifier } from './sql-identifiers.js';

const fragmentMarker = Symbol('rev-dal.sqlFragment');

/** SQL text rev-dal renders from model metadata, never from caller input. */
interface SqlFragment {
  readonly [fragmentMarker]: () => string;
}

const fragment = (render: () => string): SqlFragment => ({ [fragmentMarker]: render });
const isFragment = (value: unknown): value is SqlFragment =>
  Boolean(value && typeof value === 'object' && fragmentMarker in value);

/**
 * A model's table under an alias, for use in `dal.sql` queries. Interpolated
 * on its own, it renders `table alias` for a FROM or JOIN clause.
 */
export interface SqlTable<Field extends string = string> extends SqlFragment {
  readonly alias: string;
  /** A persisted or expression field, qualified with the alias. */
  col(field: Field): SqlFragment;
  /** The model's non-sensitive persisted columns, for `Model.createFromRow()`. */
  columns(): SqlFragment;
  /** The revision guard selecting current, non-deleted rows of a revisioned model. */
  current(): SqlFragment;
}

/** A query written with `dal.sql`, sent when awaited or run. */
export interface SqlQuery<Row extends JsonObject = JsonObject> extends PromiseLike<Row[]> {
  run(): Promise<Row[]>;
  first(): Promise<Row | null>;
  /** The statement this query sends, without sending it. */
  toSQL(): SqlStatement;
  /** Run on a transaction client. */
  withTransaction(client: PoolClient): SqlQuery<Row>;
  /** Label the query's log lines, e.g. `forum.mentions` (default `sql`). */
  label(name: string): SqlQuery<Row>;
}

type ModelInput = ModelConstructor | ModelManifest | string;
type ResolvedModel<Model> = Model extends ModelManifest ? InferConstructor<Model> : Model;
type SqlTableField<Model> = Model extends string
  ? string
  : Extract<keyof SelectableModelData<ResolvedModel<Model>>, string>;

/**
 * Tagged template for queries outside the query builder. Interpolated values
 * are always bound as `$n` parameters; only rev-dal's own fragments (tables,
 * columns, revision guards) render as SQL. Row types are asserted.
 */
export interface SqlTag {
  <Row extends JsonObject = JsonObject>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): SqlQuery<Row>;
  /** Reference a model's table under an alias. */
  table<Model extends ModelInput>(model: Model, alias: string): SqlTable<SqlTableField<Model>>;
}

interface SqlModel {
  tableName: string;
  schema: Record<string, { isVirtual?: boolean; isSensitive?: boolean }>;
  _getDbFieldName(field: string): string;
  getExpressionField?(name: string): CompiledExpression | undefined;
}

interface SqlDal {
  query(text: string, params?: unknown[], client?: PoolClient | null): Promise<{ rows: unknown[] }>;
  getModel(model: ModelInput): unknown;
}

function render(strings: readonly string[], values: readonly unknown[]): SqlStatement {
  const params: unknown[] = [];
  let text = strings[0];
  values.forEach((value, index) => {
    if (isFragment(value)) {
      text += value[fragmentMarker]();
    } else {
      params.push(value);
      text += `$${params.length}`;
    }
    text += strings[index + 1];
  });
  return Object.freeze({ text, params: Object.freeze(params) });
}

function createTable(dal: SqlDal, input: ModelInput, alias: string): SqlTable {
  if (typeof alias !== 'string' || !isConfiguredIdentifier(alias)) {
    throw new TypeError(
      `dal.sql.table() requires an identifier alias; received '${String(alias)}'.`
    );
  }
  const model = dal.getModel(input) as SqlModel;
  const persisted = (field: string) => {
    const definition = Object.hasOwn(model.schema, field) ? model.schema[field] : undefined;
    return definition && !definition.isVirtual ? definition : undefined;
  };
  return Object.freeze({
    alias,
    [fragmentMarker]: () => `${model.tableName} ${alias}`,
    col(field: string) {
      const expression = persisted(field) ? undefined : model.getExpressionField?.(field);
      if (!persisted(field) && !expression) {
        throw new TypeError(
          `dal.sql: '${field}' is not a persisted or expression field of '${model.tableName}'.`
        );
      }
      return fragment(() =>
        expression
          ? expression.render(alias)
          : columnReference(model._getDbFieldName(field), 'configured-identifier', alias)
      );
    },
    columns() {
      const fields = Object.keys(model.schema).filter(field => {
        const definition = persisted(field);
        return definition && !definition.isSensitive;
      });
      return fragment(() =>
        fields
          .map(field =>
            columnReference(model._getDbFieldName(field), 'configured-identifier', alias)
          )
          .join(', ')
      );
    },
    current() {
      if (!persisted('_oldRevOf')) {
        throw new TypeError(`dal.sql: '${model.tableName}' has no revisions.`);
      }
      return fragment(() => `(${alias}._old_rev_of IS NULL AND ${alias}._rev_deleted IS NOT TRUE)`);
    },
  });
}

function createQuery<Row extends JsonObject>(
  dal: SqlDal,
  statement: SqlStatement,
  client: PoolClient | null = null,
  name = 'sql'
): SqlQuery<Row> {
  const run = () =>
    withQueryCall(name, async () => {
      const result = await dal.query(statement.text, [...statement.params], client);
      return result.rows as Row[];
    });
  return Object.freeze({
    run,
    first: async () => (await run())[0] ?? null,
    toSQL: () => statement,
    withTransaction: (transaction: PoolClient) =>
      createQuery<Row>(dal, statement, transaction, name),
    label: (label: string) => {
      if (typeof label !== 'string' || !/^[\w.-]+$/.test(label)) {
        throw new TypeError(
          'dal.sql label() requires letters, digits, dots, dashes or underscores.'
        );
      }
      return createQuery<Row>(dal, statement, client, `sql.${label}`);
    },
    then: <TResult1 = Row[], TResult2 = never>(
      onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ) => run().then(onfulfilled, onrejected),
  });
}

/** Create the `dal.sql` tag for a DAL. */
export function createSqlTag(dal: SqlDal): SqlTag {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!Array.isArray(strings) || !('raw' in strings)) {
      throw new TypeError('dal.sql must be used as a tagged template.');
    }
    return createQuery(dal, render(strings, values));
  };
  return Object.assign(tag, {
    table: (model: ModelInput, alias: string) => createTable(dal, model, alias),
  }) as SqlTag;
}
