import type { PoolClient } from 'pg';
import type { DataAccessLayer } from './model-types.js';

export type QueryExecutor = PoolClient;

export function assertTransactionClient(
  client: unknown
): asserts client is PoolClient | null | undefined {
  if (
    client != null &&
    (typeof client !== 'object' ||
      typeof (client as PoolClient).query !== 'function' ||
      typeof (client as PoolClient).release !== 'function')
  ) {
    throw new TypeError(
      'transaction must be a checked-out PostgreSQL client, not a pool. Use dal.transaction().'
    );
  }
}

/**
 * Run `callback` inside a transaction.
 *
 * When the caller already supplies a client (their own transaction), the work
 * joins it and the caller stays responsible for COMMIT/ROLLBACK. Otherwise a
 * new transaction is opened on the DAL and committed or rolled back here.
 *
 * @param dal DAL used to open a transaction when none is supplied
 * @param executor Caller-supplied client, if any
 * @param callback Work to run with the transaction client
 */
export async function runInTransaction<T>(
  dal: DataAccessLayer,
  executor: QueryExecutor | null | undefined,
  callback: (client: QueryExecutor) => Promise<T>
): Promise<T> {
  assertTransactionClient(executor);

  if (executor) {
    return callback(executor);
  }

  if (typeof dal.transaction !== 'function') {
    throw new Error('This DAL does not support transactions.');
  }

  return dal.transaction(client => callback(client));
}

/** SAVEPOINT is accepted only inside an explicit transaction block. */
export async function assertActiveTransaction(client: QueryExecutor | undefined): Promise<void> {
  if (!client) throw new TypeError('forUpdate() requires an active transaction.');
  try {
    await client.query('SAVEPOINT __rev_dal_lock_check; RELEASE SAVEPOINT __rev_dal_lock_check');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '25P01') {
      throw new TypeError(
        'forUpdate() requires an active transaction. Use dal.transaction() or BEGIN.'
      );
    }
    throw error;
  }
}
