import { columnReference, effectivePostgresIdentifier } from './sql-identifiers.js';

const columnMarker = Symbol('rev-dal.expressionColumn');
const sqlMarker = Symbol('rev-dal.expressionSql');

/** A reference to a schema field inside an expression, created by `col()`. */
export interface ExpressionColumn {
  readonly [columnMarker]: string;
}

/** SQL text with column references, created by the `sql` template tag. */
export interface ExpressionSql {
  readonly [sqlMarker]: true;
  readonly strings: readonly string[];
  readonly columns: readonly ExpressionColumn[];
}

export interface ExpressionHelpers<Field extends string = string> {
  /** Tag SQL text; only `col()` references may be interpolated. */
  sql(strings: TemplateStringsArray, ...columns: ExpressionColumn[]): ExpressionSql;
  /** Reference a persisted schema field of the model by name. */
  col(field: Field): ExpressionColumn;
}

export type ExpressionBuilder = (helpers: ExpressionHelpers) => ExpressionSql;

/**
 * Declaration of an expression field: a named SQL expression over the model's
 * own columns, evaluated by PostgreSQL when a query names it. Declared in a
 * manifest's `expressions` section with `types.expression<T>(build)`.
 */
export class ExpressionType<TValue = unknown> {
  readonly isExpression = true as const;
  /** Phantom marker for the declared value type. */
  declare readonly valueType?: TValue;

  constructor(readonly build: ExpressionBuilder) {
    if (typeof build !== 'function') {
      throw new TypeError('types.expression() requires a function that returns sql`...`.');
    }
  }
}

export type RelationAggregateFunction = 'COUNT' | 'MIN' | 'MAX' | 'SUM' | 'AVG';

/**
 * Declaration of a relation aggregate: an expression field computing COUNT,
 * MIN, MAX, SUM or AVG over each row's related rows through a declared
 * to-many relation. Created by `types.count()`, `types.min()` and the like.
 */
export class RelationAggregateType<
  Fn extends RelationAggregateFunction = RelationAggregateFunction,
  Relation extends string = string,
  Field extends string | undefined = string | undefined,
> {
  readonly isExpression = true as const;

  constructor(
    readonly fn: Fn,
    readonly relation: Relation,
    readonly field: Field
  ) {
    if (typeof relation !== 'string' || !relation) {
      throw new TypeError(`types.${fn.toLowerCase()}() requires a relation name.`);
    }
    if (fn !== 'COUNT' && (typeof field !== 'string' || !field)) {
      throw new TypeError(`types.${fn.toLowerCase()}() requires a field of the related model.`);
    }
  }
}

/** Join metadata a relation aggregate needs, resolved when first rendered. */
export interface AggregateRelationInfo {
  cardinality: string;
  table: string;
  hasRevisions: boolean;
  sourceColumn: string;
  targetColumn: string;
  joinTable?: string;
  joinTableSourceColumn?: string;
  joinTableTargetColumn?: string;
  target:
    | (ExpressionModel & { getExpressionField?(name: string): CompiledExpression | undefined })
    | null;
}

/** Model metadata an expression needs to resolve its columns. */
export interface ExpressionModel {
  schema: Record<string, { isVirtual?: boolean; isSensitive?: boolean }>;
  _getDbFieldName(field: string): string;
}

/** An expression field checked against its model, ready to render. */
export interface CompiledExpression {
  readonly name: string;
  /** True when the expression references a sensitive field. */
  readonly isSensitive: boolean;
  /** Render the expression, qualifying its columns with `table` when given. */
  render(table?: string): string;
}

/** Marks a predicate or projection operand that is an expression field. */
export class ExpressionReference {
  constructor(
    readonly expression: CompiledExpression,
    /** Table reference the columns are qualified with; defaults to the root. */
    readonly table?: string
  ) {}

  render(defaultTable?: string): string {
    return this.expression.render(this.table ?? defaultTable);
  }
}

const helpers: ExpressionHelpers = {
  sql(strings, ...columns) {
    for (const column of columns) {
      if (!column || typeof column !== 'object' || !(columnMarker in column)) {
        throw new TypeError(
          'Expression fields may only interpolate col() references; write constants in the SQL text.'
        );
      }
    }
    return { [sqlMarker]: true, strings: [...strings], columns };
  },
  col(field) {
    if (typeof field !== 'string' || !field) {
      throw new TypeError('col() requires a field name.');
    }
    return { [columnMarker]: field };
  },
};

/**
 * Identifiers in an expression's SQL text, outside string literals, comments,
 * function names and casts. Interpolations are treated as separators.
 */
function sqlIdentifiers(strings: readonly string[]): string[] {
  const text = strings.join('\u0000');
  const identifiers: string[] = [];
  let i = 0;
  const nextNonSpace = (from: number) => {
    let j = from;
    while (j < text.length && /\s/.test(text[j])) j++;
    return text[j];
  };
  while (i < text.length) {
    const char = text[i];
    if (char === "'") {
      // String literal, with '' as an escaped quote.
      i++;
      while (i < text.length && !(text[i] === "'" && text[i + 1] !== "'")) {
        i += text[i] === "'" ? 2 : 1;
      }
      i++;
    } else if (char === '$') {
      // Dollar-quoted string: $tag$ … $tag$.
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i))?.[0];
      if (!tag) {
        i++;
        continue;
      }
      const end = text.indexOf(tag, i + tag.length);
      i = end === -1 ? text.length : end + tag.length;
    } else if (char === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (char === '"') {
      let j = i + 1;
      let name = '';
      while (j < text.length) {
        if (text[j] === '"' && text[j + 1] === '"') {
          name += '"';
          j += 2;
        } else if (text[j] === '"') {
          break;
        } else {
          name += text[j++];
        }
      }
      if (nextNonSpace(j + 1) !== '(') identifiers.push(name);
      i = j + 1;
    } else if (/[A-Za-z_\u0080-\uFFFF]/.test(char)) {
      const match = /^[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/.exec(text.slice(i))![0];
      const isCast = text.slice(Math.max(0, i - 2), i) === '::';
      if (!isCast && nextNonSpace(i + match.length) !== '(') {
        identifiers.push(match.toLowerCase());
      }
      i += match.length;
    } else {
      i++;
    }
  }
  return identifiers;
}

/**
 * Reject column names written directly in an expression's SQL text. Columns
 * must come through col(), which qualifies them and lets sensitivity follow
 * the fields they read.
 */
function assertNoDirectColumns(
  name: string,
  strings: readonly string[],
  model: ExpressionModel
): void {
  const fieldsByColumn = new Map<string, string>();
  for (const [field, definition] of Object.entries(model.schema)) {
    if (definition.isVirtual) continue;
    fieldsByColumn.set(effectivePostgresIdentifier(model._getDbFieldName(field)), field);
  }
  for (const identifier of sqlIdentifiers(strings)) {
    const field = fieldsByColumn.get(identifier);
    if (field !== undefined) {
      throw new TypeError(
        `Expression field '${name}' references '${identifier}' directly; use col('${field}') so its table and sensitivity are known.`
      );
    }
  }
}

/**
 * Build an expression declaration once and check it against the model: every
 * `col()` must name a persisted schema field, and the SQL text cannot contain
 * parameter placeholders, since expression fields take no query-time values.
 */
export function compileExpression(
  name: string,
  declaration: unknown,
  model: ExpressionModel
): CompiledExpression {
  if (!(declaration instanceof ExpressionType)) {
    throw new TypeError(`Expression field '${name}' must be declared with types.expression().`);
  }
  const result = declaration.build(helpers);
  if (!result || typeof result !== 'object' || !(sqlMarker in result)) {
    throw new TypeError(`Expression field '${name}' must return sql\`...\`.`);
  }
  if (result.strings.some(text => /\$\d/.test(text))) {
    throw new TypeError(
      `Expression field '${name}' cannot contain parameter placeholders; expression fields take no query-time values.`
    );
  }
  assertNoDirectColumns(name, result.strings, model);
  const fields = result.columns.map(column => column[columnMarker]);
  for (const field of fields) {
    const definition = Object.hasOwn(model.schema, field) ? model.schema[field] : undefined;
    if (!definition || definition.isVirtual) {
      throw new TypeError(
        `Expression field '${name}' references '${field}', which is not a persisted field.`
      );
    }
  }
  const columns = fields.map(field => model._getDbFieldName(field));
  const isSensitive = fields.some(field => Boolean(model.schema[field].isSensitive));
  const { strings } = result;
  return Object.freeze({
    name,
    isSensitive,
    render(table?: string) {
      let text = strings[0];
      columns.forEach((column, index) => {
        text += columnReference(column, 'configured-identifier', table) + strings[index + 1];
      });
      return `(${text.trim()})`;
    },
  });
}

const AGGREGATE_ALIAS = /^_rev_dal_agg(\d+)$/;

/**
 * The alias for an aggregate's subquery: one level deeper than the table it
 * correlates with, so an aggregate over another aggregate's value never
 * shadows the outer alias.
 */
function aggregateAlias(table: string): string {
  // Compare the name PostgreSQL resolves, so `_REV_DAL_AGG1` and
  // `"_rev_dal_agg1"` count as the same alias.
  const level = AGGREGATE_ALIAS.exec(effectivePostgresIdentifier(table));
  return `_rev_dal_agg${level ? Number(level[1]) + 1 : 1}`;
}

/**
 * Prepare a relation aggregate. The relation and its target are resolved when
 * the aggregate is first rendered, since targets may register after the model
 * declaring it.
 */
export function compileRelationAggregate(
  name: string,
  declaration: RelationAggregateType,
  owner: { tableName: string },
  resolveRelation: (relation: string) => AggregateRelationInfo | null
): CompiledExpression {
  let prepared: { sql: (table: string) => string; isSensitive: boolean } | undefined;
  const prepare = () => {
    if (prepared) return prepared;
    const info = resolveRelation(declaration.relation);
    if (!info) {
      throw new TypeError(
        `Expression field '${name}' aggregates '${declaration.relation}', which is not a declared relation.`
      );
    }
    if (info.cardinality === 'one') {
      throw new TypeError(
        `Expression field '${name}' requires a to-many relation; '${declaration.relation}' is to-one.`
      );
    }
    let value: (alias: string) => string = () => '*';
    let isSensitive = false;
    if (declaration.field !== undefined) {
      const { target } = info;
      if (!target) {
        throw new TypeError(
          `Expression field '${name}' requires a registered model for relation '${declaration.relation}'.`
        );
      }
      const field = declaration.field;
      const definition = Object.hasOwn(target.schema, field) ? target.schema[field] : undefined;
      const expression = definition === undefined ? target.getExpressionField?.(field) : undefined;
      if ((!definition || definition.isVirtual) && !expression) {
        throw new TypeError(
          `Expression field '${name}' aggregates '${declaration.relation}.${field}', which is not a persisted or expression field.`
        );
      }
      const column = expression ? undefined : target._getDbFieldName(field);
      value = alias =>
        expression
          ? expression.render(alias)
          : columnReference(column!, 'configured-identifier', alias);
      isSensitive = expression ? expression.isSensitive : Boolean(definition?.isSensitive);
    }
    const aggregate = (alias: string) =>
      declaration.fn === 'COUNT'
        ? 'COUNT(*)::int'
        : declaration.fn === 'SUM' || declaration.fn === 'AVG'
          ? `${declaration.fn}(${value(alias)})::float8`
          : `${declaration.fn}(${value(alias)})`;
    const through = info.joinTable && info.joinTableSourceColumn && info.joinTableTargetColumn;
    prepared = {
      isSensitive,
      sql: table => {
        const alias = aggregateAlias(table);
        const junction = `${alias}_j`;
        const from = through
          ? `${info.table} ${alias} JOIN ${info.joinTable} ${junction} ON ${junction}.${info.joinTableTargetColumn} = ${alias}.${info.targetColumn}`
          : `${info.table} ${alias}`;
        const correlated = through
          ? `${junction}.${info.joinTableSourceColumn}`
          : `${alias}.${info.targetColumn}`;
        const guards = info.hasRevisions
          ? [`${alias}._old_rev_of IS NULL`, `${alias}._rev_deleted IS NOT TRUE`]
          : [];
        return `(SELECT ${aggregate(alias)} FROM ${from} WHERE ${[
          `${correlated} = ${table}.${info.sourceColumn}`,
          ...guards,
        ].join(' AND ')})`;
      },
    };
    return prepared;
  };
  return {
    name,
    get isSensitive() {
      return prepare().isSensitive;
    },
    render(table?: string) {
      return prepare().sql(table ?? owner.tableName);
    },
  };
}
