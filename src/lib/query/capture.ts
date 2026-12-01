import { DALError } from '../errors.js';
import type { SqlStatement } from '../model-types.js';
import type { QueryExecutor } from '../transaction.js';

/**
 * Records the first statement a builder would send while `toSQL()` runs a
 * terminal method on a copy of it.
 * @internal
 */
export interface StatementCapture {
  statement?: SqlStatement;
  /** Transaction client the statement would have been sent on. */
  transaction?: QueryExecutor | null;
}

/**
 * Thrown in place of executing a captured statement, so the terminal method
 * stops before anything reaches the database. Extends {@link DALError} so the
 * builder's error conversion passes it through unchanged.
 * @internal
 */
export class CapturedStatement extends DALError {
  readonly statement: SqlStatement;

  constructor(statement: SqlStatement) {
    super('Statement captured by toSQL(); it was not executed.');
    this.statement = statement;
  }
}

/**
 * Record a statement on the capture and stop execution.
 * @internal
 */
export function captureStatement(
  capture: StatementCapture,
  text: string,
  params: unknown[] | undefined,
  transaction: QueryExecutor | null | undefined
): never {
  if (!capture.statement) {
    // Keep the bound values themselves: the driver serializes them, and a
    // copy can lose state it needs, such as a toPostgres() method's fields.
    capture.statement = Object.freeze({ text, params: Object.freeze([...(params ?? [])]) });
    capture.transaction = transaction ?? null;
  }
  throw new CapturedStatement(capture.statement);
}

/**
 * Run `execute` and return the statement it captured. Errors other than the
 * capture signal propagate, so validation that execution performs before
 * sending a statement is reported by `toSQL()` too.
 * @internal
 */
export async function collectStatement(
  capture: StatementCapture,
  execute: () => unknown
): Promise<SqlStatement> {
  try {
    await execute();
  } catch (error) {
    if (!capture.statement) throw error;
  }
  if (!capture.statement) {
    throw new TypeError(
      'toSQL() found no statement to return. The callback must run a terminal method on the query it receives, and that method must send a statement (a feed with limit 0 sends none).'
    );
  }
  return capture.statement;
}
