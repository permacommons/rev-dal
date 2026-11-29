import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createFilterWhereStatics } from '../src/lib/filter-where.js';
import { referenceModel } from '../src/lib/model-handle.js';
import type { CompositeFeedCursor, DeleteOptions, JsonObject } from '../src/lib/model-types.js';
import types from '../src/lib/type.js';
import type { PostgresFixture } from './helpers/postgres-fixture.js';
import { createPostgresFixture } from './helpers/postgres-fixture.js';
import {
  countAllRevisions,
  createTestDocumentWithRevisions,
  getTestModelDefinitions,
  getTestTableDefinitions,
  getTestUserData,
  type RevisionModel,
} from './helpers/revision-helpers.js';

/**
 * Regression tests for query-safety fixes:
 * - LIMIT/OFFSET are validated and bound as parameters; sort direction is validated
 * - empty `whereIn` / `ops.containsAny` match no rows instead of dropping the filter
 * - deletes require a WHERE clause, and hard deletes on revisioned models require `purge`
 */

type Row = JsonObject & {
  id: string;
  label: string;
  tags: string[];
  delete(options?: DeleteOptions): Promise<boolean>;
};

type QueryChain = PromiseLike<Row[]> & {
  run(): Promise<Row[]>;
  count(): Promise<number>;
  limit(count: unknown): QueryChain;
  offset(count: unknown): QueryChain;
  sample(count: unknown): Promise<Row[]>;
  orderBy(field: string, direction?: unknown): QueryChain;
  whereIn(field: string, values: unknown, options?: { cast?: string }): QueryChain;
  or(literal: JsonObject): QueryChain;
  chronologicalFeed(options: JsonObject): Promise<unknown>;
  whereRelated(relation: string, field: string, value: unknown, operator?: string): QueryChain;
  delete(options?: DeleteOptions): Promise<number>;
  deleteById(id: string, options?: DeleteOptions): Promise<number>;
};

type LabelModel = {
  filterWhere(literal: JsonObject): QueryChain;
  ops: { containsAny(value: string[]): unknown; neq(value: unknown): unknown };
  delete(id: string, options?: DeleteOptions): Promise<boolean>;
  defineRelation(name: string, options: JsonObject): void;
};

type RevisionDoc = Awaited<ReturnType<typeof createTestDocumentWithRevisions>> & {
  delete(options?: JsonObject): Promise<boolean>;
};

type RevisionModelWithDeletes = RevisionModel & {
  filterWhere(literal: JsonObject): QueryChain;
  delete(id: string, options?: JsonObject): Promise<boolean>;
};

let fixture: PostgresFixture;
let Labels: LabelModel;
let Revisions: RevisionModelWithDeletes;
let MixedCase: { tableName: string; filterWhere(literal: JsonObject): any };
const testUser = getTestUserData();

const countRows = async (table: string) => {
  const result = await fixture.dal.query(
    `SELECT COUNT(*) AS count FROM ${fixture.getTableName(table)}`
  );
  return Number.parseInt(String(result.rows[0].count), 10);
};

const insertLabel = async (label: string, tags: string[]) => {
  const result = await fixture.dal.query(
    `INSERT INTO ${fixture.getTableName('labels')} (label, tags) VALUES ($1, $2) RETURNING id`,
    [label, tags]
  );
  return String(result.rows[0].id);
};

before(async () => {
  fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_query_safety',
    tableDefs: [
      ...getTestTableDefinitions(),
      {
        name: 'labels',
        create: (tableName: string) => `
          CREATE TABLE ${tableName} (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            label TEXT NOT NULL,
            tags TEXT[] NOT NULL DEFAULT '{}',
            created_at TIMESTAMPTZ, metadata JSONB, counter INTEGER NOT NULL DEFAULT 10
          )
        `,
      },
      {
        name: 'label_children',
        create: (tableName: string) => `
          CREATE TABLE ${tableName} (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            label_id UUID NOT NULL
          )
        `,
      },
      {
        name: 'ChangeLog',
        create: (tableName: string) => `CREATE TABLE ${tableName} (id TEXT PRIMARY KEY)`,
      },
      {
        name: 'claim_keys',
        create: (tableName: string) => `CREATE TABLE ${tableName} (id TEXT, label TEXT)`,
      },
    ],
    modelDefs: [
      ...getTestModelDefinitions(),
      {
        name: 'labels',
        hasRevisions: false,
        camelToSnake: { createdAt: 'created_at' },
        schema: {
          id: types.string().uuid(4),
          label: types.string(),
          tags: types.array(types.string()),
          createdAt: types.date(),
          metadata: types.object(),
          counter: types.number(),
        },
      },
      {
        name: 'label_children',
        hasRevisions: false,
        camelToSnake: { labelId: 'label_id' },
        schema: { id: types.string().uuid(4), labelId: types.string().uuid(4) },
      },
      { name: 'ChangeLog', hasRevisions: false, schema: { id: types.string() } },
      {
        name: 'claim_keys',
        hasRevisions: false,
        schema: { id: types.string(), label: types.string() },
      },
    ],
  });
  Labels = fixture.models.labels as unknown as LabelModel;
  Labels.defineRelation('children', {
    targetTable: 'label_children',
    sourceColumn: 'id',
    targetColumn: 'label_id',
    cardinality: 'many',
  });
  Revisions = fixture.models.revisions as unknown as RevisionModelWithDeletes;
  MixedCase = fixture.models.ChangeLog as unknown as typeof MixedCase;
});

beforeEach(async () => {
  await fixture.cleanupTables([
    'labels',
    'label_children',
    'revisions',
    'users',
    'ChangeLog',
    'claim_keys',
  ]);
});

after(async () => {
  if (fixture) {
    await fixture.cleanup();
  }
});

test('limit and offset reject values that are not non-negative integers', () => {
  const invalid = ['1; DROP TABLE labels', '10', -1, 1.5, Number.NaN, Infinity, undefined, {}];
  for (const value of invalid) {
    assert.throws(() => Labels.filterWhere({}).limit(value), TypeError, `limit(${String(value)})`);
    assert.throws(
      () => Labels.filterWhere({}).offset(value),
      TypeError,
      `offset(${String(value)})`
    );
  }
});

test('limit and offset accept zero and positive integers', async () => {
  await insertLabel('a', []);
  await insertLabel('b', []);
  await insertLabel('c', []);

  const rows = await Labels.filterWhere({}).orderBy('label').limit(2).offset(1).run();
  assert.deepStrictEqual(
    rows.map(row => row.label),
    ['b', 'c']
  );
  assert.strictEqual((await Labels.filterWhere({}).limit(0).run()).length, 0);
});

type BuilderInternals = {
  _builder: {
    _limit: unknown;
    _offset: unknown;
    _buildSelectQuery(): { sql: string; params: unknown[] };
  };
};

test('limit and offset are bound as parameters after the WHERE parameters', async () => {
  await insertLabel('a', []);
  await insertLabel('b', []);
  await insertLabel('c', []);

  const makeQuery = () =>
    Labels.filterWhere({ label: Labels.ops.neq('b') })
      .orderBy('label')
      .limit(1)
      .offset(1);

  const { sql, params } = (makeQuery() as unknown as BuilderInternals)._builder._buildSelectQuery();
  assert.match(sql, /LIMIT \$2 OFFSET \$3$/);
  assert.deepStrictEqual(params, ['b', 1, 1]);

  const rows = await makeQuery().run();
  assert.deepStrictEqual(
    rows.map(row => row.label),
    ['c']
  );
});

test('LIMIT/OFFSET values that bypass validation are never spliced into SQL', async () => {
  await insertLabel('a', []);

  // Simulate a caller writing the internal field directly, skipping limit().
  const builder = Labels.filterWhere({});
  const qb = (builder as unknown as BuilderInternals)._builder;
  qb._limit = '1; DROP TABLE labels';

  const { sql } = qb._buildSelectQuery();
  assert.ok(!sql.includes('DROP TABLE'), 'raw value must not appear in the SQL text');
  await assert.rejects(() => builder.run());
  assert.strictEqual(await countRows('labels'), 1);
});

test('sample rejects an invalid count', async () => {
  await assert.rejects(() => Labels.filterWhere({}).sample('1 OFFSET 0'), TypeError);
});

test('orderBy rejects directions other than ASC/DESC and normalizes case', async () => {
  for (const direction of ['ASC, (SELECT 1)', 'DESC; --', 'sideways', '', null]) {
    assert.throws(
      () => Labels.filterWhere({}).orderBy('label', direction),
      TypeError,
      `direction ${String(direction)}`
    );
  }

  await insertLabel('a', []);
  await insertLabel('b', []);
  const rows = await Labels.filterWhere({}).orderBy('label', 'desc').run();
  assert.deepStrictEqual(
    rows.map(row => row.label),
    ['b', 'a']
  );
});

test('chronologicalFeed rejects an invalid direction', async () => {
  await assert.rejects(
    () =>
      Revisions.filterWhere({}).chronologicalFeed({
        cursorField: '_revDate',
        direction: 'DESC, (SELECT 1)',
      }),
    TypeError
  );
});

test('correlated queries use the same default deleted-row visibility as direct queries', async () => {
  const table = fixture.getTableName('revisions');
  const outerId = '00000000-0000-4000-8000-000000000011';
  const innerId = '00000000-0000-4000-8000-000000000013';
  const userId = '00000000-0000-4000-8000-000000000014';
  await fixture.dal.query(
    `INSERT INTO ${table} (id, title, _rev_user, _rev_id, _rev_date, _old_rev_of, _rev_deleted)
     VALUES ($1, 'outer', $3, $4, now(), NULL, false), ($2, 'inner', $3, $5, now(), NULL, NULL)`,
    [
      outerId,
      innerId,
      userId,
      '00000000-0000-4000-8000-000000000015',
      '00000000-0000-4000-8000-000000000016',
    ]
  );

  const direct = await Revisions.filterWhere({ id: innerId }).run();
  assert.equal(direct.length, 0);
  const exists = await Revisions.filterWhere({ id: outerId })
    .whereExists(Revisions, {
      correlate: [['_revUser', '=', '_revUser']],
      filterWhere: { id: innerId },
    })
    .run();
  assert.equal(exists.length, 0);
  const notExists = await Revisions.filterWhere({ id: outerId })
    .whereExists(Revisions, {
      not: true,
      correlate: [['_revUser', '=', '_revUser']],
      filterWhere: { id: innerId },
    })
    .run();
  assert.equal(notExists.length, 1);
});

test('correlated deleted=false filters use equality when deleted rows are included', async () => {
  const outerId = '00000000-0000-4000-8000-000000000021';
  const innerId = '00000000-0000-4000-8000-000000000022';
  const userId = '00000000-0000-4000-8000-000000000023';
  await fixture.dal.query(
    `INSERT INTO ${Revisions.tableName} (id, title, _rev_user, _rev_id, _rev_date, _old_rev_of, _rev_deleted)
     VALUES ($1, 'outer', $3, $4, now(), NULL, false), ($2, 'inner', $3, $5, now(), NULL, NULL)`,
    [outerId, innerId, userId, randomUUID(), randomUUID()]
  );

  const matched = await Revisions.filterWhere({ id: outerId })
    .whereExists(Revisions, {
      includeDeleted: true,
      correlate: [['_revUser', '=', '_revUser']],
      filterWhere: { id: innerId, _revDeleted: false },
    })
    .run();
  assert.equal(matched.length, 0);

  const notMatched = await Revisions.filterWhere({ id: outerId })
    .whereExists(Revisions, {
      not: true,
      includeDeleted: true,
      correlate: [['_revUser', '=', '_revUser']],
      filterWhere: { id: innerId, _revDeleted: false },
    })
    .run();
  assert.equal(notMatched.length, 1);
});

test('whereExists uses the same configured mixed-case root table reference as FROM', async () => {
  await fixture.dal.query(`INSERT INTO ${MixedCase.tableName} (id) VALUES ('mixed')`);
  const rows = await MixedCase.filterWhere({ id: 'mixed' })
    .whereExists(MixedCase, { correlate: [['id', '=', 'id']] })
    .run();
  assert.equal(rows.length, 1);
});

test('revisionPerDocument selects earliest and latest revisions across full document history', async () => {
  const pages = fixture.models.revisions;
  const document = randomUUID();
  const other = randomUUID();
  const archived = randomUUID();
  const tied = randomUUID();
  await fixture.dal.query(
    `INSERT INTO ${pages.tableName} (id, title, _rev_user, _rev_date, _rev_id, _old_rev_of, _rev_deleted)
     VALUES ($1, 'current', $5, '2026-01-02', gen_random_uuid(), NULL, true),
            ($2, 'other', $5, '2026-01-01', gen_random_uuid(), NULL, false),
            ($3, 'original', $5, '2026-01-01', '00000000-0000-4000-8000-000000000001', $1, false),
            ($4, 'tied', $5, '2026-01-01', '00000000-0000-4000-8000-000000000002', $1, false)`,
    [document, other, archived, tied, testUser.id]
  );

  const query = pages.filterWhere({});
  assert.deepEqual(await query.select('id'), [{ id: other }]);
  assert.deepEqual(
    await query.revisionPerDocument({ documentIds: [document] }).select('id', '_oldRevOf', 'title'),
    [{ id: archived, _oldRevOf: document, title: 'original' }]
  );

  const latest = await pages
    .filterWhere({})
    .revisionPerDocument({ order: 'last' })
    .select('id', 'title');
  assert.deepEqual(
    new Map(latest.map(row => [row.id, row.title])),
    new Map([
      [document, 'current'],
      [other, 'other'],
    ])
  );
  assert.deepEqual(
    await pages
      .filterWhere({})
      .revisionData({ _revDeleted: false })
      .revisionPerDocument({ order: 'last', documentIds: [document] })
      .select('id'),
    [{ id: tied }]
  );
  assert.deepEqual(
    await pages.filterWhere({}).revisionPerDocument({ documentIds: [] }).select('id'),
    []
  );
  assert.throws(
    () => fixture.models.labels.filterWhere({}).revisionPerDocument(),
    /revisioned model/
  );
});

test('composite chronological feed traverses timestamp ties and microseconds in both directions', async () => {
  const table = fixture.getTableName('labels');
  await fixture.dal.query(`
    INSERT INTO ${table} (id, label, created_at) VALUES
      ('00000000-0000-4000-8000-000000000001', 'first',  '2026-01-01 00:00:00.123456Z'),
      ('00000000-0000-4000-8000-000000000002', 'second', '2026-01-01 00:00:00.123456Z'),
      ('00000000-0000-4000-8000-000000000003', 'third',  '2026-01-01 00:00:00.123457Z'),
      ('00000000-0000-4000-8000-000000000004', 'fourth', '2026-01-01 00:00:00.123458Z'),
      ('00000000-0000-4000-8000-000000000005', 'undated', NULL)
  `);
  for (const direction of ['ASC', 'DESC'] as const) {
    const query = fixture.models.labels.filterWhere({});
    const labels = [];
    let cursor: CompositeFeedCursor | undefined;
    for (let i = 0; i < 4; i++) {
      const page = await query.chronologicalFeed({
        cursorField: 'createdAt',
        tieBreaker: 'id',
        cursor,
        direction,
        limit: 1,
      });
      assert.equal(page.rows.length, 1);
      labels.push(page.rows[0].label);
      assert.equal(page.hasMore, i < 3);
      assert.equal(page.lastCursor?.tieBreaker, page.rows[0].id);
      if (page.hasMore) assert.deepEqual(page.lastCursor, page.nextCursor);
      cursor = page.nextCursor;
      if (i < 3) assert.match(cursor?.timestamp ?? '', /\.12345[678]/);
    }
    const expected = ['first', 'second', 'third', 'fourth'];
    assert.deepEqual(labels, direction === 'ASC' ? expected : expected.reverse());
    assert.equal(cursor, undefined);
  }
});

test('a composite feed can resume a partial final page without repeating its last row', async () => {
  const table = fixture.getTableName('labels');
  await fixture.dal.query(
    `INSERT INTO ${table} (label, created_at) VALUES ('original', '2026-01-01 00:00:00.123456Z')`
  );
  const read = (cursor?: CompositeFeedCursor) =>
    fixture.models.labels.filterWhere({}).chronologicalFeed({
      cursorField: 'createdAt',
      tieBreaker: 'id',
      direction: 'ASC',
      limit: 5,
      cursor,
    });

  const final = await read();
  assert.equal(final.hasMore, false);
  assert.equal(final.nextCursor, undefined);
  assert.match(final.lastCursor?.timestamp ?? '', /\.123456/);
  const empty = await read(final.lastCursor);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.lastCursor, undefined);

  await fixture.dal.query(
    `INSERT INTO ${table} (label, created_at) VALUES ('new', '2026-01-01 00:00:00.123457Z')`
  );
  const resumed = await read(final.lastCursor);
  assert.deepEqual(
    resumed.rows.map(row => row.label),
    ['new']
  );
});

test('composite feeds reject to-many joins that duplicate root rows', async () => {
  const id = await insertLabel('one root', []);
  await fixture.dal.query(
    `UPDATE ${fixture.getTableName('labels')} SET created_at = now() WHERE id = $1`,
    [id]
  );
  await fixture.dal.query(
    `INSERT INTO ${fixture.getTableName('label_children')} (label_id) VALUES ($1), ($1)`,
    [id]
  );
  const query = Labels.filterWhere({ id }).whereRelated('children', 'label_id', id);
  await assert.rejects(
    query.chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 1 }),
    /inline joins/
  );
});

test('whereIn with an empty array matches no rows', async () => {
  await insertLabel('a', []);
  await insertLabel('b', []);

  assert.strictEqual((await Labels.filterWhere({}).whereIn('id', []).run()).length, 0);
  assert.strictEqual(await Labels.filterWhere({}).whereIn('id', []).count(), 0);
  assert.strictEqual(
    (await Labels.filterWhere({}).whereIn('id', [], { cast: 'uuid[]' }).run()).length,
    0
  );
});

test('whereIn rejects a non-array value', () => {
  assert.throws(() => Labels.filterWhere({}).whereIn('id', undefined), TypeError);
  assert.throws(() => Labels.filterWhere({}).whereIn('id', 'abc'), TypeError);
});

test('whereIn with an empty array deletes nothing', async () => {
  await insertLabel('a', []);
  assert.strictEqual(await Labels.filterWhere({}).whereIn('id', []).delete(), 0);
  assert.strictEqual(await countRows('labels'), 1);
});

test('ops.containsAny with an empty array matches no rows', async () => {
  await insertLabel('a', ['x']);
  await insertLabel('b', ['y']);
  const { containsAny } = Labels.ops;

  const rows = await Labels.filterWhere({ tags: containsAny([]) }).run();
  assert.strictEqual(rows.length, 0);

  // Inside an OR group the empty overlap is simply false.
  const orRows = await Labels.filterWhere({})
    .or({ tags: containsAny([]), label: 'b' })
    .run();
  assert.deepStrictEqual(
    orRows.map(row => row.label),
    ['b']
  );

  const matching = await Labels.filterWhere({ tags: containsAny(['x']) }).run();
  assert.deepStrictEqual(
    matching.map(row => row.label),
    ['a']
  );
});

test('delete without any predicate is refused and removes nothing', async () => {
  await insertLabel('a', []);
  await insertLabel('b', []);

  await assert.rejects(() => Labels.filterWhere({}).delete(), /requires a WHERE clause/);
  assert.strictEqual(await countRows('labels'), 2);
});

test('delete with a predicate removes only matching rows on non-revisioned models', async () => {
  await insertLabel('a', []);
  await insertLabel('b', []);

  assert.strictEqual(await Labels.filterWhere({ label: 'a' }).delete(), 1);
  const remaining = await Labels.filterWhere({}).run();
  assert.deepStrictEqual(
    remaining.map(row => row.label),
    ['b']
  );
});

test('FilterWhereBuilder.deleteById honours the builder predicates', async () => {
  const id = await insertLabel('a', []);

  assert.strictEqual(await Labels.filterWhere({ label: 'not-a' }).deleteById(id), 0);
  assert.strictEqual(await countRows('labels'), 1);

  assert.strictEqual(await Labels.filterWhere({ label: 'a' }).deleteById(id), 1);
  assert.strictEqual(await countRows('labels'), 0);
});

test('Model.delete still hard-deletes by id on non-revisioned models', async () => {
  const id = await insertLabel('a', []);
  assert.strictEqual(await Labels.delete(id), true);
  assert.strictEqual(await countRows('labels'), 0);
});

test('instance, static and filtered deletes roll back with the supplied transaction', async () => {
  const instanceId = await insertLabel('instance', []);
  const staticId = await insertLabel('static', []);
  await insertLabel('filtered', []);
  const [instance] = await Labels.filterWhere({ id: instanceId }).run();
  const rollback = new Error('rollback deletes');

  await assert.rejects(
    fixture.dal.transaction(async transaction => {
      assert.strictEqual(await instance.delete({ transaction }), true);
      assert.strictEqual(await Labels.delete(staticId, { transaction }), true);
      assert.strictEqual(
        await Labels.filterWhere({ label: 'filtered' }).delete({ transaction }),
        1
      );
      const { rows } = await fixture.dal.query(
        `SELECT id FROM ${fixture.getTableName('labels')}`,
        [],
        transaction
      );
      assert.deepStrictEqual(rows, []);
      throw rollback;
    }),
    rollback
  );
  assert.strictEqual(await countRows('labels'), 3);
});

test('model reads and projections see uncommitted writes on the supplied transaction', async () => {
  const id = await insertLabel('before', []);
  const model = fixture.models.labels;
  const table = fixture.getTableName('labels');
  await fixture.dal.transaction(async transaction => {
    await transaction.query(`UPDATE ${table} SET label = $1 WHERE id = $2`, ['after', id]);
    assert.equal((await model.get(id)).label, 'before');
    assert.equal((await model.get(id, { transaction, forUpdate: true })).label, 'after');
    assert.equal((await model.getAll({ transaction }, id))[0].label, 'after');
    const query = model.filterWhere({ label: 'after' }).withTransaction(transaction);
    assert.equal(await query.count(), 1);
    assert.equal((await query)[0].id, id);
    assert.deepEqual(await query.select('label').first(), { label: 'after' });
  });
});

test('concurrent ordered claims skip held rows and return batches in selection order', async () => {
  const model = fixture.models.labels;
  const held = await insertLabel('01', ['pending']);
  const pending: string[] = [];
  for (const label of ['02', '03', '04', '05']) {
    pending.push(await insertLabel(label, ['pending']));
  }

  const due = () => model.filterWhere({ tags: ['pending'] }).orderBy('label');
  const claim = (direction: 'ASC' | 'DESC') =>
    model
      .filterWhere({ tags: ['pending'] })
      .orderBy('label', direction)
      .limit(2)
      .forUpdate({ skipLocked: true })
      .update({ label: 'processing', tags: ['claimed'] }, { returning: ['id', 'label'] });

  await fixture.dal.transaction(async blocker => {
    assert.equal((await due().withTransaction(blocker).limit(1).forUpdate().first())?.id, held);
    await fixture.dal.transaction(async reader => {
      await reader.query("SET LOCAL lock_timeout = '300ms'");
      const next = await due()
        .withTransaction(reader)
        .forUpdate({ skipLocked: true })
        .select('id')
        .first();
      assert.equal(next?.id, pending[0]);
    });

    const [asc, desc] = await Promise.all([claim('ASC'), claim('DESC')]);
    assert.equal(asc.rowCount, 2);
    assert.equal(desc.rowCount, 2);
    assert.deepEqual(
      asc.rows,
      pending.slice(0, 2).map(id => ({ id, label: 'processing' }))
    );
    assert.deepEqual(
      desc.rows,
      pending
        .slice(2)
        .reverse()
        .map(id => ({ id, label: 'processing' }))
    );
  });

  const remaining = await due()
    .limit(2)
    .update({ tags: ['claimed'] });
  assert.deepEqual(remaining, { rowCount: 1, rows: [] });
  assert.equal(await due().count(), 0);
});

test('a waiting ordered claim retains the selected rows and their order after a sort key changes', async () => {
  const model = fixture.models.labels;
  const first = await insertLabel('pending', []);
  const second = await insertLabel('pending', []);
  const third = await insertLabel('pending', []);
  await fixture.dal.query(`UPDATE ${model.tableName} SET counter = 20 WHERE id = $1`, [second]);
  await fixture.dal.query(`UPDATE ${model.tableName} SET counter = 25 WHERE id = $1`, [third]);
  await fixture.dal.transaction(async claimer => {
    await claimer.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await claimer.query("SET LOCAL statement_timeout = '5s'");
    const {
      rows: [{ pid }],
    } = await claimer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    let claim: Promise<unknown> | undefined;
    await fixture.dal.transaction(async blocker => {
      await blocker.query(`UPDATE ${model.tableName} SET counter = 30 WHERE id = $1`, [first]);
      claim = model
        .filterWhere({ label: 'pending' })
        .orderBy('counter')
        .orderBy('id')
        .limit(2)
        .update({ label: 'claimed' }, { transaction: claimer, returning: ['id', 'counter'] });
      // The claim may reject before the blocker commits if this test fails.
      void claim.catch(() => undefined);
      for (let attempt = 0; attempt < 100; attempt++) {
        const {
          rows: [{ waiting }],
        } = await blocker.query<{ waiting: boolean }>(
          'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting',
          [pid]
        );
        if (waiting) return;
        await delay(20);
      }
      assert.fail('The claim did not wait on the blocker');
    });
    assert.deepEqual(await claim, {
      rowCount: 2,
      rows: [
        { id: first, counter: 30 },
        { id: second, counter: 20 },
      ],
    });
  });
});

test('limited updates require a non-null, immediately enforced unique id', async () => {
  const model = fixture.models.claim_keys;
  const table = fixture.getTableName('claim_keys');
  await fixture.dal.query(`INSERT INTO ${table} (id, label) VALUES ('a', 'pending')`);
  const claim = () =>
    model.filterWhere({ label: 'pending' }).orderBy('id').limit(1).update({ label: 'claimed' });
  const rejectsKey = async (setup: string, teardown: string) => {
    await fixture.dal.query(setup);
    await assert.rejects(claim(), /require '.*\.id' to be NOT NULL with a single-column/);
    await fixture.dal.query(teardown);
  };

  await assert.rejects(claim(), /require '.*\.id' to be NOT NULL/);
  await rejectsKey(
    `ALTER TABLE ${table} ADD CONSTRAINT claim_keys_nullable UNIQUE (id)`,
    `ALTER TABLE ${table} DROP CONSTRAINT claim_keys_nullable`
  );
  await fixture.dal.query(`ALTER TABLE ${table} ALTER COLUMN id SET NOT NULL`);
  await rejectsKey(
    `ALTER TABLE ${table} ADD CONSTRAINT claim_keys_deferred UNIQUE (id) DEFERRABLE`,
    `ALTER TABLE ${table} DROP CONSTRAINT claim_keys_deferred`
  );
  await rejectsKey(
    `ALTER TABLE ${table} ADD CONSTRAINT claim_keys_composite UNIQUE (id, label)`,
    `ALTER TABLE ${table} DROP CONSTRAINT claim_keys_composite`
  );
  await rejectsKey(
    `CREATE UNIQUE INDEX claim_keys_partial ON ${table} (id) WHERE label IS NOT NULL`,
    `DROP INDEX ${fixture.getTableName('claim_keys_partial')}`
  );

  await fixture.dal.query(`ALTER TABLE ${table} ADD CONSTRAINT claim_keys_unique UNIQUE (id)`);
  assert.equal((await claim()).rowCount, 1);
});

test('a projected FOR UPDATE read holds its lock until commit', async () => {
  const id = await insertLabel('locked', []);
  const model = fixture.models.labels;
  const table = fixture.getTableName('labels');
  const update = `UPDATE ${table} SET label = $1 WHERE id = $2`;
  await assert.rejects(model.filterWhere({ id }).forUpdate().run(), /requires a transaction/);
  await fixture.dal.transaction(async transaction => {
    const row = await model
      .filterWhere({ id })
      .withTransaction(transaction)
      .forUpdate()
      .select('label')
      .first();
    assert.deepEqual(row, { label: 'locked' });
    await assert.rejects(
      fixture.dal.transaction(async competitor => {
        await competitor.query("SET LOCAL lock_timeout = '100ms'");
        await competitor.query(update, ['blocked', id]);
      }),
      { code: '55P03' }
    );
  });
  await fixture.dal.query(update, ['released', id]);
  assert.equal((await model.get(id)).label, 'released');
});

test('concurrent filtered updates claim a row once and return only selected fields', async () => {
  const model = fixture.models.labels;
  const id = await insertLabel('pending', []);
  const claim = (label: string) =>
    model.filterWhere({ id, label: 'pending' }).update({ label }, { returning: ['label'] });
  const results = await Promise.all([claim('first'), claim('second')]);
  const winner = results.findIndex(result => result.rowCount === 1);
  assert.notEqual(winner, -1);
  assert.deepEqual(results[winner], {
    rowCount: 1,
    rows: [{ label: ['first', 'second'][winner] }],
  });
  assert.deepEqual(results[1 - winner], { rowCount: 0, rows: [] });
});

test('filtered updates require a predicate and participate in rollback', async () => {
  const model = fixture.models.labels;
  const id = await insertLabel('pending', []);
  await assert.rejects(model.filterWhere({}).update({ label: 'unsafe' }), /explicit WHERE/);
  await assert.rejects(
    fixture.dal.transaction(async transaction => {
      assert.deepEqual(
        await model.filterWhere({ id }).update({ label: 'claimed' }, { transaction }),
        { rowCount: 1, rows: [] }
      );
      throw new Error('rollback claim');
    }),
    /rollback claim/
  );
  assert.equal((await model.get(id)).label, 'pending');
});

test('hard deletes on revisioned models are refused without purge', async () => {
  const doc = (await createTestDocumentWithRevisions(Revisions, testUser, 3)) as RevisionDoc;
  const docId = doc.id;
  const tableName = fixture.getTableName('revisions');
  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docId), 3);

  await assert.rejects(
    () => Revisions.filterWhere({ id: docId }).delete(),
    /revision tracking.*purge: true/s
  );
  await assert.rejects(() => Revisions.filterWhere({}).deleteById(docId), /purge: true/);
  await assert.rejects(() => Revisions.delete(docId), /purge: true/);
  await assert.rejects(() => doc.delete(), /purge: true/);

  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docId), 3);
});

test('purge removes revisioned documents together with their archived revisions', async () => {
  const tableName = fixture.getTableName('revisions');
  const docA = await createTestDocumentWithRevisions(Revisions, testUser, 3, 'A ');
  const docB = await createTestDocumentWithRevisions(Revisions, testUser, 2, 'B ');
  const docC = (await createTestDocumentWithRevisions(Revisions, testUser, 2, 'C ')) as RevisionDoc;
  const docD = await createTestDocumentWithRevisions(Revisions, testUser, 2, 'D ');

  assert.strictEqual(await Revisions.filterWhere({ id: docA.id }).delete({ purge: true }), 3);
  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docA.id), 0);

  assert.strictEqual(await Revisions.delete(docB.id, { purge: true }), true);
  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docB.id), 0);

  assert.strictEqual(await docC.delete({ purge: true }), true);
  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docC.id), 0);

  // Unrelated documents and their history are untouched.
  assert.strictEqual(await countAllRevisions(fixture.dal, tableName, docD.id), 2);
  assert.strictEqual(await countRows('revisions'), 2);
});

test('a correlated filtered update cannot shadow an unqualified outer table', async () => {
  const schema = { id: types.string(), label: types.string() };
  const outer = fixture.dal.createModel('_correlated_0', schema);
  Object.assign(
    outer,
    createFilterWhereStatics({ tableName: '_correlated_0', hasRevisions: false, schema })
  );
  const inner = fixture.dal.createModel('correlation_matches', { id: types.string() });
  await fixture.dal.transaction(async transaction => {
    await transaction.query('CREATE TEMP TABLE _correlated_0 (id text, label text) ON COMMIT DROP');
    await transaction.query('CREATE TEMP TABLE correlation_matches (id text) ON COMMIT DROP');
    await transaction.query("INSERT INTO _correlated_0 VALUES ('match', 'old'), ('other', 'old')");
    await transaction.query("INSERT INTO correlation_matches VALUES ('match')");
    const result = await outer
      .filterWhere({ label: 'old' })
      .whereExists(inner, { correlate: [['id', '=', 'id']] })
      .update({ label: 'new' }, { transaction, returning: ['id'] });
    assert.deepEqual(result, { rowCount: 1, rows: [{ id: 'match' }] });
  });
});

for (const path of ['filtered', 'by ID'] as const) {
  test(`a ${path} delete rejects a pool without deleting the row`, async () => {
    const model = fixture.models.labels;
    const id = await insertLabel('protected', []);
    const transaction = fixture.dal.pool as unknown as NonNullable<DeleteOptions['transaction']>;
    const deletion =
      path === 'filtered'
        ? model.filterWhere({ id }).delete({ transaction })
        : model.delete(id, { transaction });
    await assert.rejects(deletion, /checked-out PostgreSQL client/);
    assert.equal(await countRows('labels'), 1);
  });
}

for (const method of ['delete', 'deleteById'] as const) {
  test(`filtered ${method} rolls back on its bound transaction`, async () => {
    const model = fixture.models.labels;
    const id = await insertLabel('protected', []);
    const rollback = new Error('rollback bound delete');
    await assert.rejects(
      fixture.dal.transaction(async transaction => {
        const query = model.filterWhere({ id }).withTransaction(transaction);
        assert.equal(await (method === 'delete' ? query.delete() : query.deleteById(id)), 1);
        assert.equal(await model.filterWhere({ id }).withTransaction(transaction).count(), 0);
        throw rollback;
      }),
      rollback
    );
    assert.equal(await model.filterWhere({ id }).count(), 1);
  });
}

test('a correlated model handle resolves on the standalone query DAL', async () => {
  const id = await insertLabel('matched', []);
  const handle = referenceModel({
    tableName: 'labels',
    hasRevisions: false,
    schema: { id: types.string() },
  });
  assert.deepEqual(
    await fixture.models.labels
      .filterWhere({ id })
      .whereExists(handle, { correlate: [['id', '=', 'id']] })
      .select('id')
      .first(),
    { id }
  );
});

for (const field of ['tags', 'metadata'] as const) {
  test(`correlated ${field} literals compare for equality`, async () => {
    const same = await insertLabel('same', ['news']);
    await insertLabel('different', ['news', 'updates']);
    await fixture.dal.query(
      `UPDATE ${fixture.getTableName('labels')}
      SET metadata = CASE WHEN id = $1 THEN '{"news":true}'::jsonb
        ELSE '{"news":true,"updates":true}'::jsonb END`,
      [same]
    );
    const model = fixture.models.labels;
    const rows = await model
      .filterWhere({})
      .whereExists(model, {
        correlate: [['id', '=', 'id']],
        filterWhere: field === 'tags' ? { tags: ['news'] } : { metadata: { news: true } },
      })
      .select('id');
    assert.deepEqual(rows, [{ id: same }]);
  });
}

for (const method of ['increment', 'decrement'] as const) {
  test(`filtered ${method} rolls back on its bound transaction`, async () => {
    const model = fixture.models.labels;
    const id = await insertLabel('counter', []);
    const rollback = new Error('rollback bound counter update');
    await assert.rejects(
      fixture.dal.transaction(async transaction => {
        const query = model.filterWhere({ id }).withTransaction(transaction);
        const result = await query[method]('counter', { by: 2, returning: ['counter'] });
        assert.deepEqual(result, {
          rowCount: 1,
          rows: [{ counter: method === 'increment' ? 12 : 8 }],
        });
        throw rollback;
      }),
      rollback
    );
    assert.deepEqual(await model.filterWhere({ id }).select('counter').first(), { counter: 10 });
  });
}

test('locking reads require a live transaction at execution time', async () => {
  const id = await insertLabel('live transaction', []);
  const client = await fixture.dal.getConnection();
  try {
    const query = fixture.models.labels.filterWhere({ id }).withTransaction(client).forUpdate();
    await assert.rejects(query.run(), /active transaction/);
    await client.query('BEGIN');
    const projected = query.select('label');
    assert.deepEqual(await projected.first(), { label: 'live transaction' });
    await client.query('COMMIT');
    await assert.rejects(projected.first(), /active transaction/);
    await client.query('BEGIN');
    await client.query('ROLLBACK');
    await assert.rejects(query.run(), /active transaction/);
  } finally {
    client.release();
  }
});

test('composite cursors reject floating-point database tie-breakers even with a string model field', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_float_cursor',
    tableDefs: [
      {
        name: 'events',
        create: table =>
          `CREATE TABLE ${table} (id double precision PRIMARY KEY, created_at timestamptz)`,
      },
    ],
    modelDefs: [
      {
        name: 'events',
        hasRevisions: false,
        schema: { id: types.string(), createdAt: types.date() },
        camelToSnake: { createdAt: 'created_at' },
      },
    ],
  });
  try {
    await fixture.dal.query(
      `INSERT INTO ${fixture.models.events.tableName} VALUES (1.0000000000000002, '2026-01-01'), (1.0000000000000004, '2026-01-01')`
    );
    await fixture.dal.transaction(async transaction => {
      await transaction.query('SET LOCAL extra_float_digits = 0');
      await assert.rejects(
        fixture.models.events
          .filterWhere({})
          .withTransaction(transaction)
          .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 1 }),
        /tie-breaker.*database type/
      );
    });
  } finally {
    await fixture.cleanup();
  }
});

for (const storage of ['bigint', 'numeric']) {
  test(`composite cursors round-trip ${storage} boundaries beyond JavaScript precision`, async () => {
    const fixture = await createPostgresFixture({
      schemaPrefix: 'rev_dal_exact_cursor',
      tableDefs: [
        {
          name: 'events',
          create: table =>
            `CREATE TABLE ${table} (id ${storage} PRIMARY KEY, created_at timestamptz)`,
        },
      ],
      modelDefs: [
        {
          name: 'events',
          hasRevisions: false,
          schema: { id: types.string(), createdAt: types.date() },
          camelToSnake: { createdAt: 'created_at' },
        },
      ],
    });
    try {
      const values =
        storage === 'bigint'
          ? ['9007199254740992', '9007199254740993']
          : ['1.00000000000000000001', '1.00000000000000000002'];
      await fixture.dal.query(
        `INSERT INTO ${fixture.models.events.tableName} VALUES ($1, '2026-01-01'), ($2, '2026-01-01')`,
        values
      );
      for (const direction of ['ASC', 'DESC'] as const) {
        const query = fixture.models.events.filterWhere({});
        const first = await query.chronologicalFeed({
          cursorField: 'createdAt',
          tieBreaker: 'id',
          direction,
          limit: 1,
        });
        const second = await query.chronologicalFeed({
          cursorField: 'createdAt',
          tieBreaker: 'id',
          direction,
          limit: 1,
          cursor: first.nextCursor,
        });
        assert.deepEqual(
          [first.rows[0].id, second.rows[0].id],
          direction === 'ASC' ? values : [...values].reverse()
        );
        assert.equal(second.hasMore, false);
      }
    } finally {
      await fixture.cleanup();
    }
  });
}

test('composite feed metadata reserves folded PostgreSQL result names', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_feed_result_alias',
    tableDefs: [
      {
        name: 'events',
        create: table =>
          `CREATE TABLE ${table} (id text PRIMARY KEY, created_at timestamptz, __REV_DAL_FEED_TIMESTAMP text, __REV_DAL_FEED_TIE text, __REV_DAL_R0 text, __REV_DAL_R1 text)`,
      },
    ],
    modelDefs: [
      {
        name: 'events',
        hasRevisions: false,
        schema: {
          id: types.string(),
          createdAt: types.date(),
          timestampPayload: types.string(),
          tiePayload: types.string(),
          zeroPayload: types.string(),
          onePayload: types.string(),
        },
        camelToSnake: {
          createdAt: 'created_at',
          timestampPayload: '__REV_DAL_FEED_TIMESTAMP',
          tiePayload: '__REV_DAL_FEED_TIE',
          zeroPayload: '__REV_DAL_R0',
          onePayload: '__REV_DAL_R1',
        },
      },
    ],
  });
  try {
    const model = fixture.models.events;
    await fixture.dal.query(
      `INSERT INTO ${model.tableName} VALUES ('a', '2026-01-01', 'timestamp', 'tie', 'zero', 'one'), ('b', '2026-01-01', 'timestamp', 'tie', 'zero', 'one')`
    );
    const page = await model.filterWhere({}).chronologicalFeed({
      cursorField: 'createdAt',
      tieBreaker: 'id',
      direction: 'ASC',
      limit: 1,
    });
    assert.equal(page.hasMore, true);
    for (const [column, value] of [
      ['__rev_dal_feed_timestamp', 'timestamp'],
      ['__rev_dal_feed_tie', 'tie'],
      ['__rev_dal_r0', 'zero'],
      ['__rev_dal_r1', 'one'],
    ])
      assert.equal(page.rows[0]._data[column], value);
    const next = await model.filterWhere({}).chronologicalFeed({
      cursorField: 'createdAt',
      tieBreaker: 'id',
      direction: 'ASC',
      limit: 1,
      cursor: page.nextCursor,
    });
    assert.equal(next.rows[0].id, 'b');
    assert.equal(next.hasMore, false);
  } finally {
    await fixture.cleanup();
  }
});

test('membership cast validation applies to root, correlated and batch filters', async () => {
  const labels = fixture.models.labels;
  const children = fixture.models.label_children;
  const id = await insertLabel('active', []);
  await fixture.dal.query(`INSERT INTO ${children.tableName} (label_id) VALUES ($1)`, [id]);

  const queries = [
    (cast: string) => labels.filterWhere({}).whereIn('id', [id], { cast }),
    (cast: string) => labels.filterWhere({ id: labels.ops.in([id], { cast }) }),
    (cast: string) =>
      labels.filterWhere({}).whereExists(children, {
        correlate: [['labelId', '=', 'id']],
        filterWhere: { labelId: children.ops.notIn([randomUUID()], { cast }) },
      }),
    (cast: string) =>
      labels.filterWhere({}).getJoin({
        children: {
          _apply(qb) {
            return qb.filterWhere({ labelId: qb.ops.in([id], { cast }) });
          },
        },
      }),
  ];
  for (const query of queries) {
    await assert.rejects(
      async () => query('uuid[] /* unexpected comment */').run(),
      /Invalid PostgreSQL parameter cast/
    );
    const rows = await query('pg_catalog."uuid"[]').run();
    assert.deepEqual(
      rows.map(row => row.id),
      [id]
    );
  }
  const [row] = await queries[3]('uuid[]').run();
  assert.equal(row.children.length, 1);
  assert.equal(
    (
      await labels.filterWhere({
        label: labels.ops.in(['active'], { cast: 'character varying(12)[]' }),
      })
    ).length,
    1
  );
});
