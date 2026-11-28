import { effectivePostgresIdentifier, quoteIdentifier } from './sql-identifiers.js';

/** SQL aliases are independent of decoding keys (model storage or public properties). */
export class SqlResultColumns {
  readonly expressions: Record<string, string> = Object.create(null);
  private readonly reserved: Set<string>;
  private next = 0;

  constructor(existingColumns: string[] = []) {
    this.reserved = new Set(existingColumns.map(effectivePostgresIdentifier));
  }

  add(expression: string): string {
    let alias: string;
    do {
      alias = `__rev_dal_r${this.next++}`;
    } while (this.reserved.has(alias));
    this.reserved.add(alias);
    this.expressions[alias] = expression;
    return alias;
  }

  get sql(): string[] {
    return Object.entries(this.expressions).map(
      ([alias, expression]) => `${expression} AS ${quoteIdentifier(alias)}`
    );
  }

  select(fields: readonly string[], expression: (field: string) => string) {
    const entries = [...new Set(fields)].map(
      field => [field, this.add(expression(field))] as const
    );
    return (row: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(entries.map(([field, alias]) => [field, row[alias]]));
  }
}
