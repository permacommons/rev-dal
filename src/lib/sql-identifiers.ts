export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function postgresIdentifierParts(reference: string): string[] {
  return (reference.match(/"(?:[^"]|"")*"|[^.]+/g) ?? [reference]).map(segment => {
    const identifier = segment.trim();
    return identifier.startsWith('"') && identifier.endsWith('"')
      ? identifier.slice(1, -1).replaceAll('""', '"')
      : identifier.replace(/[A-Z]/g, letter => letter.toLowerCase());
  });
}

export function effectivePostgresIdentifier(reference: string): string {
  return postgresIdentifierParts(reference).at(-1)!;
}

/**
 * configured-sql preserves existing SQL spelling and formatting.
 * configured-identifier quotes the effective configured PostgreSQL identifier.
 * exact-identifier treats the mapping as a literal database name (conflict writes).
 * Inputs are resolved model metadata, not arbitrary user SQL.
 */
export type ColumnReferencePolicy = 'configured-sql' | 'configured-identifier' | 'exact-identifier';

export function columnReference(
  column: string,
  policy: ColumnReferencePolicy,
  relation?: string
): string {
  const rendered =
    policy === 'configured-sql'
      ? column
      : quoteIdentifier(
          policy === 'configured-identifier' ? effectivePostgresIdentifier(column) : column
        );
  return relation ? `${relation}.${rendered}` : rendered;
}

const configuredIdentifier = String.raw`(?:[a-zA-Z_\u0080-\uFFFF][a-zA-Z_0-9$\u0080-\uFFFF]*|"(?:[^"]|"")+")`;
const singleIdentifier = new RegExp(`^${configuredIdentifier}$`);
const identifierPath = new RegExp(
  String.raw`^${configuredIdentifier}(?:\s*\.\s*${configuredIdentifier})*$`
);
const identifierSegment = new RegExp(configuredIdentifier, 'g');

export function isConfiguredIdentifier(column: string): boolean {
  return singleIdentifier.test(column);
}

/** Split a SQL identifier path, retaining the original quoting of each part. */
export function configuredIdentifierParts(path: string): string[] | null {
  const trimmed = path.trim();
  return identifierPath.test(trimmed) ? trimmed.match(identifierSegment) : null;
}

// A cast is a type name, with optional numeric modifiers and array dimensions.
// Multiword spellings are limited to PostgreSQL built-in type names.
const castIdentifier = String.raw`(?:[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9$\u0080-\uFFFF]*|"(?:[^"\u0000]|"")+")`;
const typeModifiers = String.raw`(?:\s*\(\s*[0-9]+(?:\s*,\s*-?[0-9]+)?\s*\))?`;
const simpleType = String.raw`${castIdentifier}(?:\s*\.\s*${castIdentifier})?${typeModifiers}`;
const builtInType = String.raw`(?:double\s+precision|(?:(?:national\s+)?char(?:acter)?|nchar)\s+varying${typeModifiers}|bit\s+varying${typeModifiers}|(?:time|timestamp)${typeModifiers}\s+(?:with|without)\s+time\s+zone)`;
const arrayDimensions = String.raw`(?:\s*\[\s*(?:[0-9]+\s*)?\])*`;
const parameterCast = new RegExp(
  String.raw`^\s*(?:${simpleType}|${builtInType})${arrayDimensions}\s*$`,
  'i'
);

export function renderParameterCast(placeholder: string, cast: string | undefined): string {
  if (cast === undefined || cast === '') return placeholder;
  if (typeof cast !== 'string' || !parameterCast.test(cast)) {
    throw new TypeError('Invalid PostgreSQL parameter cast. Expected a type name.');
  }
  return `${placeholder}::${cast}`;
}
