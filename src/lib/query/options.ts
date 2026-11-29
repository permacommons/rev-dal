export type SortDirection = 'ASC' | 'DESC';

/**
 * Validate a LIMIT/OFFSET value. Anything other than a non-negative safe
 * integer is rejected rather than coerced; callers should parse and clamp
 * untrusted input (e.g. query strings) before passing it in.
 *
 * @param value Candidate row count
 * @param clause Clause name used in the error message
 * @returns The validated count
 */
export function assertRowCount(value: unknown, clause: 'LIMIT' | 'OFFSET'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `QueryBuilder ${clause} must be a non-negative integer; received ${JSON.stringify(value) ?? String(value)}.`
    );
  }
  return value;
}

/**
 * Validate and normalize a sort direction. Directions are interpolated into
 * SQL, so only `ASC` and `DESC` (case-insensitive) are accepted.
 *
 * @param direction Candidate sort direction
 * @returns Upper-cased direction
 */
export function normalizeSortDirection(direction: unknown): SortDirection {
  if (typeof direction === 'string') {
    const upper = direction.toUpperCase();
    if (upper === 'ASC' || upper === 'DESC') {
      return upper;
    }
  }
  throw new TypeError(
    `QueryBuilder sort direction must be 'ASC' or 'DESC'; received ${JSON.stringify(direction) ?? String(direction)}.`
  );
}
