import { columnReference } from './sql-identifiers.js';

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
