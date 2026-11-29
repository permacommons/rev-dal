import {
  effectivePostgresIdentifier,
  postgresIdentifierParts,
  quoteIdentifier,
} from '../sql-identifiers.js';

export interface SqlTableReference {
  readonly sql: string;
  qualify(columnSql: string): string;
}

export function sqlTableReference(sql: string): SqlTableReference {
  return { sql, qualify: columnSql => `${sql}.${columnSql}` };
}

export function tableReferencesConflict(left: string, right: string): boolean {
  const leftParts = postgresIdentifierParts(left);
  const rightParts = postgresIdentifierParts(right);
  return (
    leftParts.at(-1) === rightParts.at(-1) &&
    (leftParts.length === 1 ||
      rightParts.length === 1 ||
      JSON.stringify(leftParts) === JSON.stringify(rightParts))
  );
}

export class SqlAliases {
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
