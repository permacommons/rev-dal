import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import { referenceModel } from '../src/lib/model-handle.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import type { SqlStatement } from '../src/lib/model-types.js';
import revision from '../src/lib/revision.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * `toSQL()` returns the statement a terminal method would send (#56). Each
 * case runs the same terminal twice: once through `toSQL()`, which must send
 * nothing, and once for real while recording what reaches `dal.query()`. The
 * returned statement must equal the recorded one.
 */

const authorManifest = {
  tableName: 'ts_authors',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    name: types.string().max(64),
  },
  relations: [
    {
      name: 'posts',
      target: () => referenceModel(postManifest),
      sourceKey: 'id',
      targetKey: 'author_id',
      cardinality: 'many',
    },
  ],
} as const satisfies ModelManifest;

const postManifest = {
  tableName: 'ts_posts',
  hasRevisions: true as const,
  schema: {
    id: types.string().uuid(4),
    authorId: types.string().uuid(4),
    title: types.string().max(64),
    score: types.number().integer(),
    createdAt: types.date(),
    ...revision.getSchema(),
  },
  camelToSnake: { authorId: 'author_id', createdAt: 'created_at' },
  relations: [
    {
      name: 'author',
      target: () => referenceModel(authorManifest),
      sourceKey: 'authorId',
      targetKey: 'id',
      cardinality: 'one',
    },
  ],
} as const satisfies ModelManifest;

const jobManifest = {
  tableName: 'ts_jobs',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    status: types.string().max(32),
    attempts: types.number().integer(),
    availableAt: types.date(),
  },
  camelToSnake: { availableAt: 'available_at' },
} as const satisfies ModelManifest;

defineModel(authorManifest);
defineModel(postManifest);
defineModel(jobManifest);

let dal: DataAccessLayer;
let schemaName: string;
let sent: SqlStatement[] = [];
const authorId = randomUUID();

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_ts_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`CREATE TABLE ${schemaName}.ts_authors (id UUID PRIMARY KEY, name VARCHAR(64))`);
  await dal.query(`
    CREATE TABLE ${schemaName}.ts_posts (
      id UUID PRIMARY KEY,
      author_id UUID NOT NULL,
      title VARCHAR(64),
      score INTEGER,
      created_at TIMESTAMPTZ NOT NULL,
      _rev_user UUID NOT NULL,
      _rev_date TIMESTAMP NOT NULL,
      _rev_id UUID NOT NULL,
      _old_rev_of UUID,
      _rev_deleted BOOLEAN DEFAULT FALSE,
      _rev_tags TEXT[] DEFAULT '{}',
      _rev_summary JSONB
    )
  `);
  await dal.query(`
    CREATE TABLE ${schemaName}.ts_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      status VARCHAR(32) NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);

  await dal.query(`INSERT INTO ${schemaName}.ts_authors (id, name) VALUES ($1, 'author')`, [
    authorId,
  ]);
  await dal.query(
    `INSERT INTO ${schemaName}.ts_posts
       (id, author_id, title, score, created_at, _rev_user, _rev_date, _rev_id)
     SELECT gen_random_uuid(), $1, 'post ' || n, n, NOW() - n * INTERVAL '1 hour', $1, NOW(), gen_random_uuid()
       FROM generate_series(1, 3) AS n`,
    [authorId]
  );
  await dal.query(
    `INSERT INTO ${schemaName}.ts_jobs (status) SELECT 'pending' FROM generate_series(1, 3)`
  );

  const send = dal.query.bind(dal);
  dal.query = ((text: string, params: unknown[] = [], client = null) => {
    sent.push({ text, params: [...params] });
    return send(text, params, client);
  }) as typeof dal.query;
});

after(async () => {
  if (!dal) return;
  try {
    await dal.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    await dal.disconnect();
  }
});

const Authors = () => dal.getModel(authorManifest);
const Posts = () => dal.getModel(postManifest);
const Jobs = () => dal.getModel(jobManifest);

/** Run `execute` and return the statements it sent through `dal.query()`. */
async function sentBy(execute: () => unknown): Promise<SqlStatement[]> {
  sent = [];
  await execute();
  const statements = sent;
  sent = [];
  return statements;
}

/**
 * Compare `toSQL()` with execution for a query built fresh each time.
 * @param pick Selects the executed statement `toSQL()` describes.
 */
async function assertDescribes<Q extends { toSQL(execute?: (query: Q) => unknown): unknown }>(
  build: () => Q,
  terminal: (query: Q) => unknown,
  pick: (statements: SqlStatement[]) => SqlStatement | undefined = statements => statements[0]
): Promise<SqlStatement> {
  let statement: SqlStatement | undefined;
  const duringToSQL = await sentBy(async () => {
    statement = (await build().toSQL(terminal)) as SqlStatement;
  });
  assert.deepEqual(duringToSQL, [], 'toSQL() must not send statements');
  const executed = await sentBy(() => terminal(build()));
  assert.deepEqual(statement, pick(executed));
  return statement as SqlStatement;
}

test('without a callback, toSQL() describes run(), including revision guards and inline joins', async () => {
  const statement = await assertDescribes(
    () =>
      Posts()
        .filterWhere({ authorId })
        .getJoin({ author: true })
        .orderBy('createdAt', 'DESC')
        .limit(2),
    query => query.run()
  );
  assert.match(statement.text, /_old_rev_of/);
  assert.match(statement.text, /LEFT JOIN/);
  assert.deepEqual(
    await Posts().filterWhere({ authorId }).toSQL(),
    await Posts()
      .filterWhere({ authorId })
      .toSQL(query => query.run())
  );
});

test('projections, first(), distinctOn() and relation paths', async () => {
  await assertDescribes(
    () => Posts().filterWhere({}).orderBy('score'),
    query => query.select('id', 'title')
  );
  await assertDescribes(
    () => Posts().filterWhere({}).orderBy('score'),
    query => query.select('id', 'title').first()
  );
  await assertDescribes(
    () =>
      Posts()
        .filterWhere({})
        .distinctOn('author.name')
        .orderBy('author.name')
        .orderBy('createdAt', 'DESC'),
    query => query.selectRelated({ fields: ['title'], relations: { author: { fields: ['name'] } } })
  );
  await assertDescribes(
    () => Posts().filterWhere({}),
    query => query.first()
  );
});

test('aggregates', async () => {
  await assertDescribes(
    () => Posts().filterWhere({ authorId }),
    query => query.count()
  );
  await assertDescribes(
    () => Posts().filterWhere({ authorId }),
    query => query.average('score')
  );
  await assertDescribes(
    () => Posts().filterWhere({}).groupBy('authorId'),
    query => query.aggregateGrouped('COUNT')
  );
});

test('batch relation loads are not included', async () => {
  let executed: SqlStatement[] = [];
  const statement = await assertDescribes(
    () => Authors().filterWhere({}).getJoin({ posts: {} }),
    query => query.run(),
    statements => {
      executed = statements;
      return statements[0];
    }
  );
  assert.equal(executed.length, 2);
  assert.doesNotMatch(statement.text, /ts_posts/);
});

test('chronological feeds include the limit+1 row and skip the tie-breaker type check', async () => {
  const feed = await assertDescribes(
    () => Posts().filterWhere({}),
    query => query.chronologicalFeed({ cursorField: 'createdAt', limit: 2 })
  );
  assert.equal(feed.params.at(-1), 3);

  let executed: SqlStatement[] = [];
  const composite = await assertDescribes(
    () => Posts().filterWhere({}),
    query => query.chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 2 }),
    statements => {
      executed = statements;
      return statements[1];
    }
  );
  assert.match(executed[0].text, /LIMIT 0$/, 'execution checks the tie-breaker type first');
  assert.equal(composite.params.at(-1), 3);
});

test('filtered updates, counters and deletes', async () => {
  await assertDescribes(
    () => Jobs().filterWhere({ status: 'none' }),
    query => query.update({ attempts: 1 }, { returning: ['id'] })
  );
  await assertDescribes(
    () => Jobs().filterWhere({ status: 'pending' }).orderBy('availableAt').limit(1),
    query => query.update({ status: 'processing' }, { returning: ['id', 'status'] }),
    statements => statements.at(-1)
  );
  await assertDescribes(
    () => Jobs().filterWhere({ status: 'none' }),
    query => query.increment('attempts', { by: 2, returning: ['attempts'] })
  );
  await assertDescribes(
    () => Jobs().filterWhere({ status: 'none' }),
    query => query.delete()
  );
  await assertDescribes(
    () => Posts().filterWhere({ title: 'none' }),
    query => query.delete({ purge: true })
  );
});

test('locking reads need a transaction client but do not check it', async () => {
  await dal.transaction(async client => {
    await assertDescribes(
      () => Jobs().filterWhere({ status: 'pending' }).withTransaction(client).forUpdate(),
      query => query.run()
    );
  });
  const withoutClient = /forUpdate\(\) requires a transaction client/;
  await assert.rejects(Jobs().filterWhere({}).forUpdate().toSQL(), withoutClient);
  await assert.rejects(Jobs().filterWhere({}).forUpdate().run(), withoutClient);
});

test('toSQL() leaves the query unchanged', async () => {
  const query = Posts().filterWhere({}).orderBy('score');
  const plain = await query.toSQL();
  await query.toSQL(q => q.chronologicalFeed({ cursorField: 'createdAt', limit: 1 }));
  await query.toSQL(q => q.first());
  await query.toSQL(q => q.orderBy('author.name').run());
  assert.deepEqual(await query.toSQL(), plain);
  const [executed] = await sentBy(() => query.run());
  assert.deepEqual(executed, plain);
});

test('validation errors that execution raises are raised by toSQL()', async () => {
  await assert.rejects(
    Posts()
      .filterWhere({})
      .getJoin({ author: true })
      .toSQL(q => q.chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 2 })),
    /cannot use inline joins/
  );
  await assert.rejects(
    Jobs()
      .filterWhere({ status: 'pending' })
      .offset(1)
      .toSQL(q => q.update({ status: 'x' })),
    /without joins, grouping, or offset/
  );
  await assert.rejects(
    Posts()
      .filterWhere({})
      .toSQL(q => q.chronologicalFeed({ cursorField: 'createdAt', limit: 0 })),
    /found no statement/
  );
});

test('toSQL() needs no database connection', async () => {
  const offline = new DataAccessLayer(resolveTestConfig());
  offline.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(offline);
  const statement = await offline
    .getModel(postManifest)
    .filterWhere({})
    .toSQL(q => q.chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 2 }));
  assert.match(statement.text, /ts_posts/);
});

test('explain() returns the plan of the statement toSQL() describes', async () => {
  const plan = await Posts().filterWhere({ authorId }).orderBy('createdAt').explain();
  assert.equal(typeof plan, 'string');
  assert.match(plan, /ts_posts/);

  const [json] = await Posts().filterWhere({ authorId }).explain({ format: 'json' });
  assert.ok(json && typeof json === 'object' && 'Plan' in json);

  const counted = await Posts()
    .filterWhere({})
    .explain(query => query.count());
  assert.match(counted, /Aggregate/);

  const analyzed = await Posts().filterWhere({}).explain({ analyze: true });
  assert.match(analyzed, /actual time/);

  await assert.rejects(
    Posts()
      .filterWhere({})
      .explain({ format: 'yaml' as 'json' }),
    /format must be 'text' or 'json'/
  );
});

const jobStatuses = async () =>
  (await dal.query<{ status: string }>(`SELECT status FROM ${schemaName}.ts_jobs ORDER BY id`)).rows
    .map(row => row.status)
    .join(',');

test('explain({ analyze: true }) rolls back writes and locks', async () => {
  const before = await jobStatuses();
  const plan = await Jobs()
    .filterWhere({ status: 'pending' })
    .explain(query => query.update({ status: 'analyzed' }), { analyze: true });
  assert.match(plan, /actual time/);
  assert.equal(await jobStatuses(), before, 'an analyzed update is rolled back');

  await Jobs()
    .filterWhere({ status: 'pending' })
    .orderBy('availableAt')
    .limit(1)
    .explain(query => query.update({ status: 'analyzed' }), { analyze: true });
  assert.equal(await jobStatuses(), before, 'an analyzed claim is rolled back');

  await dal.transaction(async client => {
    const pending = () => Jobs().filterWhere({ status: 'pending' }).withTransaction(client).count();
    await dal.query(`UPDATE ${schemaName}.ts_jobs SET attempts = attempts + 1`, [], client);
    const pendingBefore = await pending();
    assert.ok(pendingBefore > 0);

    await Jobs()
      .filterWhere({ status: 'pending' })
      .explain(query => query.delete({ transaction: client }), { analyze: true });
    assert.equal(
      await pending(),
      pendingBefore,
      'an analyzed delete is rolled back to its savepoint'
    );

    await Jobs()
      .filterWhere({ status: 'pending' })
      .withTransaction(client)
      .forUpdate()
      .explain({ analyze: true });

    const { rows } = await dal.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM ${schemaName}.ts_jobs WHERE attempts = 0`,
      [],
      client
    );
    assert.equal(
      Number(rows[0].count),
      0,
      "the caller's earlier changes survive in its transaction"
    );
    await dal.query(`UPDATE ${schemaName}.ts_jobs SET attempts = 0`, [], client);
  });
});

test('overlapping analyzed explains on one transaction each roll back their own write', async () => {
  await dal.transaction(async client => {
    const pending = () => Jobs().filterWhere({ status: 'pending' }).withTransaction(client).count();
    const before = await pending();
    assert.ok(before > 0);

    // Force both rollbacks to run before either release:
    // A: SAVEPOINT, DELETE … B: SAVEPOINT, DELETE … A: ROLLBACK, B: ROLLBACK, A: RELEASE.
    // With shared savepoint names, both rollbacks then target B's savepoint and
    // A's delete survives. A second explain that waits for the first never
    // reaches its rollback, so the first proceeds after a bounded wait.
    const query = dal.query;
    let second: Promise<unknown> | undefined;
    let secondAtRollback!: () => void;
    const secondReady = new Promise<void>(resolve => {
      secondAtRollback = resolve;
    });
    const explainDelete = () =>
      Jobs()
        .filterWhere({ status: 'pending' })
        .explain(q => q.delete({ transaction: client }), { analyze: true });
    dal.query = (async (text: string, ...rest: unknown[]) => {
      if (text.startsWith('ROLLBACK TO SAVEPOINT')) {
        if (!second) {
          second = explainDelete();
          await Promise.race([secondReady, new Promise(resolve => setTimeout(resolve, 200))]);
        } else {
          secondAtRollback();
          // Let the first rollback be sent before this one.
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      return (query as (...args: unknown[]) => unknown).call(dal, text, ...rest);
    }) as typeof dal.query;
    try {
      await explainDelete();
      await second;
    } finally {
      dal.query = query;
    }
    assert.equal(await pending(), before, 'neither analyzed delete survives');
  });
});

test('captured parameters keep values the driver serializes', async () => {
  class Status {
    #value: string;
    constructor(value: string) {
      this.#value = value;
    }
    toPostgres() {
      return this.#value;
    }
  }
  const query = Jobs().filterWhere({ status: new Status('pending') as never });
  const { text, params } = await query.toSQL();
  const direct = await dal.query(text, [...params]);
  assert.equal(direct.rows.length, (await query.run()).length);
  await query.explain();
});
