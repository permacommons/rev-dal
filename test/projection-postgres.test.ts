import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import types from '../src/lib/type.js';
import { createPostgresFixture } from './helpers/postgres-fixture.js';

test('to-one projections retain root order, pagination, left joins and field opt-ins', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection_relations',
    tableDefs: [
      {
        name: 'actors',
        create: table => `CREATE TABLE ${table} (
          id TEXT PRIMARY KEY, display_name TEXT, secret TEXT, biography TEXT, rank integer
        )`,
      },
      {
        name: 'notifications',
        create: table => `CREATE TABLE ${table} (
          id TEXT PRIMARY KEY, actor_id TEXT, editor_id TEXT, body TEXT
        )`,
      },
      {
        name: 'notification_roles',
        create: table => `CREATE TABLE ${table} (
          notification_id TEXT PRIMARY KEY, actor_id TEXT, editor_id TEXT, rank integer
        )`,
      },
    ],
    modelDefs: [
      {
        name: 'actors',
        hasRevisions: false,
        schema: {
          id: types.string(),
          displayName: types.string(),
          secret: types.string().sensitive(),
          biography: types.string(),
          rank: types.number(),
        },
        camelToSnake: { displayName: 'display_name' },
      },
      {
        name: 'notifications',
        hasRevisions: false,
        schema: {
          id: types.string(),
          actorId: types.string(),
          editorId: types.string(),
          body: types.string(),
        },
        camelToSnake: { actorId: 'actor_id', editorId: 'editor_id' },
        options: {
          relations: [
            {
              name: 'actor',
              targetTable: 'actors',
              sourceKey: 'actorId',
              targetColumn: 'id',
            },
            {
              name: 'editor',
              targetTable: 'actors',
              sourceColumn: 'editor_id',
              targetColumn: 'id',
              cardinality: 'one',
            },
            ...['actor', 'editor'].map(role => ({
              name: `${role}Through`,
              cardinality: 'one',
              targetTable: 'actors',
              through: {
                table: 'notification_roles',
                sourceForeignKey: 'notification_id',
                targetForeignKey: `${role}_id`,
              },
            })),
          ],
        },
      },
    ],
  });
  try {
    const Notification = fixture.models.notifications;
    const Actors = fixture.models.actors.tableName;
    await fixture.dal.query(`INSERT INTO ${Actors} VALUES
      ('a', 'Ada', 'private', 'long biography', 20), ('b', NULL, 'hidden', 'other biography', 10)`);
    await fixture.dal.query(`INSERT INTO ${Notification.tableName} VALUES
      ('1', 'a', 'b', 'body'), ('2', 'b', 'a', 'body'), ('3', NULL, 'b', 'body')`);

    await fixture.dal.query(`INSERT INTO ${fixture.getTableName('notification_roles')} VALUES
      ('1', 'a', 'b', 10), ('2', 'b', 'a', 20)`);

    const calls: string[] = [];
    const originalQuery = fixture.dal.query.bind(fixture.dal);
    fixture.dal.query = (sql, params, client) => {
      calls.push(sql);
      return originalQuery(sql, params, client);
    };
    const query = Notification.filterWhere({}).orderBy('id').offset(1).limit(2);
    const projected = query.selectRelated({
      fields: ['id'],
      relations: { actor: { fields: ['displayName'] }, editor: { fields: ['displayName'] } },
    });
    assert.deepEqual(await projected, [
      { id: '2', actor: { displayName: null }, editor: { displayName: 'Ada' } },
      { id: '3', actor: null, editor: { displayName: null } },
    ]);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0], /biography|body|secret|\.\*/);
    assert.throws(
      () => query.selectRelated({ fields: ['id'], relations: { actor: { fields: ['secret'] } } }),
      /includeSensitive/
    );
    const secret = await query
      .selectRelated({
        fields: ['id'],
        relations: { actor: { fields: ['secret'], includeSensitive: ['secret'] } },
      })
      .first();
    assert.deepEqual(secret, { id: '2', actor: { secret: 'hidden' } });
    const through = await query.selectRelated({
      fields: ['id'],
      relations: {
        actorThrough: { fields: ['displayName'] },
        editorThrough: { fields: ['displayName'] },
      },
    });
    assert.deepEqual(through, [
      { id: '2', actorThrough: { displayName: null }, editorThrough: { displayName: 'Ada' } },
      { id: '3', actorThrough: null, editorThrough: null },
    ]);
    const optional = await Notification.filterWhere({ id: '1' }).selectRelated({
      fields: ['id'],
      relations: { actor: undefined },
    });
    assert.deepEqual(optional, [{ id: '1' }]);
    for (const enabled of [false, true]) {
      assert.deepEqual(
        await Notification.filterWhere({ id: '1' }).selectRelated({
          fields: ['id'],
          relations: { actor: enabled ? { fields: ['displayName'] } : undefined },
        }),
        [enabled ? { id: '1', actor: { displayName: 'Ada' } } : { id: '1' }]
      );
    }
    const byJunction = await Notification.filterWhere({})
      .orderByRelation('actorThrough', 'rank')
      .run();
    const byTarget = await Notification.filterWhere({}).orderBy('actorThrough.rank').run();
    const byExplicitTarget = await Notification.filterWhere({})
      .orderByRelation('actorThrough', 'rank', 'ASC', { source: 'target' })
      .run();
    assert.deepEqual(
      byJunction.map(row => row.id),
      ['1', '2', '3']
    );
    assert.deepEqual(
      byTarget.map(row => row.id),
      ['2', '1', '3']
    );
    assert.deepEqual(
      byExplicitTarget.map(row => row.id),
      ['2', '1', '3']
    );
  } finally {
    await fixture.cleanup();
  }
});

test('DISTINCT ON selects one projected row per joined group with deterministic ties', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_distinct_on',
    tableDefs: [
      {
        name: 'threads',
        create: table =>
          `CREATE TABLE ${table} (id text PRIMARY KEY, "category.key" text NOT NULL, parent_id text)`,
      },
      {
        name: 'comments',
        create: table => `CREATE TABLE ${table} (
          id text PRIMARY KEY, thread_id text NOT NULL, other_thread_id text NOT NULL,
          created_at timestamptz NOT NULL
        )`,
      },
    ],
    modelDefs: [
      {
        name: 'threads',
        hasRevisions: false,
        schema: { id: types.string(), categoryId: types.string(), parentId: types.string() },
        camelToSnake: { categoryId: '"category.key"', parentId: 'parent_id' },
        options: {
          relations: [
            { name: 'parent', targetTable: 'threads', sourceKey: 'parentId', cardinality: 'one' },
            { name: 'threads', targetTable: 'threads', sourceKey: 'parentId', cardinality: 'one' },
          ],
        },
      },
      {
        name: 'comments',
        hasRevisions: false,
        schema: {
          id: types.string(),
          threadId: types.string(),
          otherThreadId: types.string(),
          createdAt: types.date(),
        },
        camelToSnake: {
          threadId: 'thread_id',
          otherThreadId: 'other_thread_id',
          createdAt: 'created_at',
        },
        options: {
          relations: [
            { name: 'thread', targetTable: 'threads', sourceKey: 'threadId', cardinality: 'one' },
            {
              name: 'otherThread',
              targetTable: 'threads',
              sourceKey: 'otherThreadId',
              cardinality: 'one',
            },
          ],
        },
      },
    ],
  });
  try {
    const { threads, comments } = fixture.models;
    await fixture.dal.query(
      `INSERT INTO ${threads.tableName} VALUES ('a', 'news', 'c'), ('b', 'news', 'c'), ('c', 'support', NULL)`
    );
    await fixture.dal.query(`INSERT INTO ${comments.tableName} VALUES
      ('1', 'a', 'c', '2026-01-01'), ('2', 'a', 'c', '2026-01-02'),
      ('3', 'b', 'a', '2026-01-02'), ('4', 'c', 'b', '2026-01-01')`);

    assert.deepEqual(
      await threads.filterWhere({}).distinctOn('id').orderBy('id', 'DESC').select('id'),
      [{ id: 'c' }, { id: 'b' }, { id: 'a' }]
    );
    // A dotted name always names a relation, even one named after the root table.
    assert.throws(
      () => threads.filterWhere({}).orderBy('threads.id').select('id'),
      /cannot be combined with getJoin/
    );
    for (const field of ['"threads"."id"', `${threads.tableName}.id`, 'thread_id', 'id DESC']) {
      assert.throws(
        () => threads.filterWhere({}).orderBy(field),
        /orderBy\(\) requires a persisted (model field|field on a to-one relation)/
      );
    }
    assert.deepEqual(
      await comments
        .filterWhere({})
        .distinctOn('thread.id')
        .orderByRelation('thread', 'id')
        .orderBy('id', 'DESC')
        .select('id'),
      [{ id: '2' }, { id: '3' }, { id: '4' }]
    );

    const latest = comments
      .filterWhere({})
      .orderByRelation('thread', 'categoryId')
      .distinctOn('thread.categoryId')
      .orderBy('createdAt', 'DESC')
      .orderBy('id', 'DESC');
    assert.deepEqual(await latest.select('id'), [{ id: '3' }, { id: '4' }]);
    assert.deepEqual(
      await latest.selectRelated({
        fields: ['id'],
        relations: { thread: { fields: ['categoryId'] } },
      }),
      [
        { id: '3', thread: { categoryId: 'news' } },
        { id: '4', thread: { categoryId: 'support' } },
      ]
    );

    for (const filterFirst of [true, false]) {
      const query = threads.filterWhere({}).getJoin({ threads: true });
      if (filterFirst) query.whereRelated('threads', 'categoryId', 'support');
      query.distinctOn('threads.categoryId').orderByRelation('threads', 'categoryId');
      if (!filterFirst) query.whereRelated('threads', 'categoryId', 'support');
      assert.deepEqual(
        await query.orderBy('id').selectRelated({
          fields: ['id'],
          relations: { threads: { fields: ['categoryId'] } },
        }),
        [{ id: 'a', threads: { categoryId: 'support' } }]
      );
    }
    assert.deepEqual(
      await comments
        .filterWhere({})
        .getJoin({ thread: true })
        .distinctOn('thread.categoryId', 'otherThread.categoryId')
        .getJoin({ otherThread: true })
        .orderBy('thread.categoryId')
        .orderBy('otherThread.categoryId')
        .orderBy('id', 'DESC')
        .selectRelated({
          fields: ['id'],
          relations: {
            thread: { fields: ['categoryId'] },
            otherThread: { fields: ['categoryId'] },
          },
        }),
      [
        { id: '3', thread: { categoryId: 'news' }, otherThread: { categoryId: 'news' } },
        { id: '2', thread: { categoryId: 'news' }, otherThread: { categoryId: 'support' } },
        { id: '4', thread: { categoryId: 'support' }, otherThread: { categoryId: 'news' } },
      ]
    );

    assert.throws(
      () =>
        threads
          .filterWhere({})
          .getJoin({ parent: { _apply: builder => builder.filterWhere({ id: 'c' }) } })
          .distinctOn('parent.categoryId')
          .orderBy('parent.categoryId')
          .select('id'),
      /cannot be combined with getJoin/
    );

    const byThread = await comments
      .filterWhere({})
      .distinctOn('threadId')
      .orderBy('threadId')
      .orderBy('createdAt', 'DESC')
      .select('id');
    assert.deepEqual(byThread, [{ id: '2' }, { id: '3' }, { id: '4' }]);
    assert.throws(
      () => comments.filterWhere({}).distinctOn('threadId').orderBy('createdAt').select('id'),
      /ORDER BY must begin/
    );
    assert.throws(
      () => comments.filterWhere({}).distinctOn('threadId').select('id'),
      /ORDER BY must begin/
    );
    assert.throws(
      () =>
        comments
          .filterWhere({})
          .distinctOn('threadId')
          .orderBy('threadId')
          .forUpdate()
          .select('id'),
      /row locks/
    );
    await assert.rejects(
      comments.filterWhere({ threadId: 'a' }).distinctOn('threadId').update({ threadId: 'b' }),
      /cannot be combined with DISTINCT ON/
    );
  } finally {
    await fixture.cleanup();
  }
});

test('projection reads mapped revision metadata and JSON from PostgreSQL without bodies', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection',
    tableDefs: [
      {
        name: 'pages',
        create: table => `CREATE TABLE ${table} (
        id UUID PRIMARY KEY, body TEXT, body_edit_counts JSONB, secret TEXT,
        _rev_id UUID, _rev_date TIMESTAMPTZ, _old_rev_of UUID, _rev_deleted BOOLEAN
      )`,
      },
    ],
    modelDefs: [
      {
        name: 'pages',
        hasRevisions: true,
        schema: {
          id: types.string(),
          body: types.string(),
          bodyEditCounts: types.object(),
          secret: types.string().sensitive(),
        },
        camelToSnake: { bodyEditCounts: 'body_edit_counts' },
      },
    ],
  });
  try {
    const Page = fixture.models.pages!;
    const pageId = randomUUID();
    const oldId = randomUUID();
    const currentRev = randomUUID();
    const oldRev = randomUUID();
    const otherRev = randomUUID();
    const date = new Date('2026-01-01T00:00:00Z');
    await fixture.dal.query(
      `INSERT INTO ${Page.tableName}
      (id, body, body_edit_counts, secret, _rev_id, _rev_date, _old_rev_of, _rev_deleted)
      VALUES ($1, 'large current body', '{"en":3}', 'private', $2, $3, NULL, false),
             ($4, 'large old body', '{"en":1}', 'private', $5, $3, $1, false),
             ($6, 'unrelated body', '{"en":9}', 'private', $7, $3, NULL, false)`,
      [pageId, currentRev, date, oldId, oldRev, randomUUID(), otherRev]
    );

    const calls: string[] = [];
    const originalQuery = fixture.dal.query.bind(fixture.dal);
    fixture.dal.query = ((sql: string, ...args: unknown[]) => {
      calls.push(sql);
      return originalQuery(sql, ...(args as [unknown[]]));
    }) as typeof fixture.dal.query;

    const current = await Page.filterWhere({ id: pageId }).select('_revID', '_revDate').first();
    assert.deepEqual(current, { _revID: currentRev, _revDate: date });
    const rows = await Page.filterWhere({})
      .getAllRevisions(pageId)
      .revisionData({ _revID: Page.ops.in([currentRev, oldRev, otherRev]) })
      .select('_revID', 'bodyEditCounts');
    assert.deepEqual(
      new Map(rows.map(row => [row._revID, row.bodyEditCounts])),
      new Map([
        [currentRev, { en: 3 }],
        [oldRev, { en: 1 }],
      ])
    );
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => Object.isFrozen(row) && !('save' in row) && !('body' in row)));
    assert.ok(calls.every(sql => !/\."?body"?[, ]/.test(sql)));
    assert.throws(() => Page.filterWhere({}).select('secret'), /includeSensitive/);
    const secret = await Page.filterWhere({ id: pageId })
      .includeSensitive('secret')
      .select('secret')
      .first();
    assert.deepEqual(secret, { secret: 'private' });
  } finally {
    await fixture.cleanup();
  }
});

test('projections resolve mixed-case table references the same way as ordinary reads', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection_identifier',
    tableDefs: [
      { name: 'MixedActor', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      {
        name: 'MixedRoot',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, actor_id text)`,
      },
    ],
    modelDefs: [
      { name: 'MixedActor', hasRevisions: false, schema: { id: types.string() } },
      {
        name: 'MixedRoot',
        hasRevisions: false,
        schema: { id: types.string(), actor_id: types.string() },
        options: {
          relations: [
            {
              name: 'actor',
              targetTable: 'MixedActor',
              sourceColumn: 'actor_id',
              cardinality: 'one',
            },
          ],
        },
      },
    ],
  });
  try {
    const root = fixture.models.MixedRoot;
    await fixture.dal.query(`INSERT INTO ${fixture.models.MixedActor.tableName} VALUES ('actor')`);
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('root', 'actor')`);
    assert.equal((await root.filterWhere({}).first())?.id, 'root');
    assert.deepEqual(await root.filterWhere({ id: 'root' }).select('id').first(), { id: 'root' });
    assert.deepEqual(
      await root
        .filterWhere({})
        .selectRelated({
          fields: ['id'],
          relations: { actor: { fields: ['id'] } },
        })
        .first(),
      { id: 'root', actor: { id: 'actor' } }
    );
  } finally {
    await fixture.cleanup();
  }
});

test('a to-one projection distinguishes a null-key match from an absent row', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection_presence',
    tableDefs: [
      {
        name: 'roots',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, lookup text)`,
      },
      { name: 'targets', create: table => `CREATE TABLE ${table} (lookup text, label text)` },
    ],
    modelDefs: [
      {
        name: 'targets',
        hasRevisions: false,
        schema: { lookup: types.string(), label: types.string() },
      },
      {
        name: 'roots',
        hasRevisions: false,
        schema: { id: types.string(), lookup: types.string() },
      },
    ],
  });
  try {
    const root = fixture.models.roots;
    const target = fixture.models.targets;
    const defineRelation = root.defineRelation as (name: string, options: object) => void;
    defineRelation.call(root, 'target', {
      targetTable: 'targets',
      cardinality: 'one',
      sourceColumn: 'lookup',
      targetColumn: 'lookup',
      condition: `${root.tableName}.lookup IS NOT DISTINCT FROM ${target.tableName}.lookup`,
    });
    await fixture.dal.query(`INSERT INTO ${target.tableName} VALUES (NULL, NULL)`);
    await fixture.dal.query(
      `INSERT INTO ${root.tableName} VALUES ('matched', NULL), ('missing', 'no')`
    );
    const rows = await root
      .filterWhere({})
      .orderBy('id')
      .selectRelated({
        fields: ['id'],
        relations: { target: { fields: ['label'] } },
      });
    assert.deepEqual(rows, [
      { id: 'matched', target: { label: null } },
      { id: 'missing', target: null },
    ]);
  } finally {
    await fixture.cleanup();
  }
});

test('to-one projections detect matches from views without system columns', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection_view_presence',
    tableDefs: [
      {
        name: 'roots',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, lookup text)`,
      },
      { name: 'target_rows', create: table => `CREATE TABLE ${table} (lookup text, label text)` },
      {
        name: 'targets',
        create: (_table, schema) => `CREATE VIEW ${schema}.targets AS
          SELECT lookup, label FROM ${schema}.target_rows`,
      },
    ],
    modelDefs: [
      {
        name: 'targets',
        hasRevisions: false,
        schema: { lookup: types.string(), label: types.string() },
      },
      {
        name: 'roots',
        hasRevisions: false,
        schema: { id: types.string(), lookup: types.string() },
      },
    ],
  });
  try {
    const root = fixture.models.roots;
    const target = fixture.models.targets;
    const defineRelation = root.defineRelation as (name: string, options: object) => void;
    defineRelation.call(root, 'target', {
      targetTable: 'targets',
      cardinality: 'one',
      sourceColumn: 'lookup',
      targetColumn: 'lookup',
      condition: `${root.tableName}.lookup IS NOT DISTINCT FROM ${target.tableName}.lookup`,
    });
    await fixture.dal.query(
      `INSERT INTO ${fixture.getTableName('target_rows')} VALUES (NULL, NULL)`
    );
    await fixture.dal.query(
      `INSERT INTO ${root.tableName} VALUES ('matched', NULL), ('missing', 'no')`
    );
    assert.deepEqual(
      await root
        .filterWhere({})
        .orderBy('id')
        .selectRelated({
          fields: ['id'],
          relations: { target: { fields: ['label'] } },
        }),
      [
        { id: 'matched', target: { label: null } },
        { id: 'missing', target: null },
      ]
    );
    const joined = await root.filterWhere({}).orderBy('id').getJoin({ target: true });
    assert.deepEqual(
      joined.map(row =>
        row.target ? { lookup: row.target.lookup, label: row.target.label } : null
      ),
      [{ lookup: null, label: null }, null]
    );
  } finally {
    await fixture.cleanup();
  }
});

test('through projections distinguish visible and deleted targets per junction row', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_projection_through_presence',
    tableDefs: [
      {
        name: 'roots',
        create: table =>
          `CREATE TABLE ${table} (id text PRIMARY KEY, created_at timestamptz DEFAULT now())`,
      },
      {
        name: 'targets',
        create: table => `CREATE TABLE ${table} (
          id text PRIMARY KEY, label text, _old_rev_of text, _rev_deleted boolean
        )`,
      },
      {
        name: 'root_targets',
        create: table => `CREATE TABLE ${table} (root_id text, target_id text)`,
      },
    ],
    modelDefs: [
      {
        name: 'targets',
        hasRevisions: false,
        schema: { id: types.string(), label: types.string() },
      },
      {
        name: 'roots',
        hasRevisions: false,
        schema: { id: types.string(), createdAt: types.date() },
        camelToSnake: { createdAt: 'created_at' },
        options: {
          relations: [
            {
              name: 'target',
              targetTable: 'targets',
              sourceColumn: 'id',
              targetColumn: 'id',
              cardinality: 'one',
              hasRevisions: true,
              through: {
                table: 'root_targets',
                sourceForeignKey: 'root_id',
                targetForeignKey: 'target_id',
              },
            },
          ],
        },
      },
    ],
  });
  try {
    const root = fixture.models.roots;
    await fixture.dal.query(`INSERT INTO ${root.tableName} (id) VALUES ('root')`);
    await fixture.dal.query(
      `INSERT INTO ${fixture.models.targets.tableName} VALUES
        ('visible', 'Visible', NULL, false), ('deleted', 'Deleted', NULL, true)`
    );
    await fixture.dal.query(
      `INSERT INTO ${fixture.getTableName('root_targets')} VALUES ('root', 'visible'), ('root', 'deleted')`
    );

    await assert.rejects(
      root
        .filterWhere({})
        .getJoin({ target: true })
        .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 1 }),
      /inline.*join/
    );

    const projection = await root.filterWhere({}).selectRelated({
      fields: ['id'],
      relations: { target: { fields: ['label'] } },
    });
    assert.deepEqual(
      projection
        .map(row => row.target)
        .sort((left, right) => String(left?.label ?? '').localeCompare(String(right?.label ?? ''))),
      [null, { label: 'Visible' }]
    );

    const joined = await root.filterWhere({}).getJoin({ target: true });
    assert.deepEqual(
      joined
        .map(row => (row.target ? row.target.label : null))
        .sort((left, right) => String(left ?? '').localeCompare(String(right ?? ''))),
      [null, 'Visible']
    );
  } finally {
    await fixture.cleanup();
  }
});

test('unqualified joins keep overlapping root and target names distinct', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_overlap',
    tableDefs: [
      { name: 'users', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, label text)` },
      {
        name: 'audit_users',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, user_id text)`,
      },
    ],
    modelDefs: [
      { name: 'users', hasRevisions: false, schema: { id: types.string(), label: types.string() } },
      {
        name: 'audit_users',
        hasRevisions: false,
        schema: { id: types.string(), userId: types.string() },
        camelToSnake: { userId: 'user_id' },
        options: {
          relations: [
            {
              name: 'user',
              targetTable: 'users',
              sourceColumn: 'user_id',
              targetColumn: 'id',
              cardinality: 'one',
            },
          ],
        },
      },
    ],
  });
  try {
    await fixture.dal.query(`INSERT INTO ${fixture.models.users.tableName} VALUES ('u', 'User')`);
    await fixture.dal.query(
      `INSERT INTO ${fixture.models.audit_users.tableName} VALUES ('a', 'u'), ('b', NULL)`
    );
    for (const name of ['users', 'audit_users']) {
      Object.defineProperty(fixture.models[name], 'tableName', { get: () => name });
    }
    fixture.dal.schemaNamespace = '';
    await fixture.dal.transaction(async transaction => {
      await transaction.query(`SET LOCAL search_path TO ${fixture.schemaName}`);
      const root = fixture.models.audit_users;
      const rows = await root
        .filterWhere({})
        .withTransaction(transaction)
        .orderBy('id')
        .getJoin({ user: true });
      assert.deepEqual(
        rows.map(row => (row.user ? row.user.label : null)),
        ['User', null]
      );
      assert.deepEqual(
        await root
          .filterWhere({})
          .withTransaction(transaction)
          .orderBy('id')
          .selectRelated({ fields: ['id'], relations: { user: { fields: ['label'] } } }),
        [
          { id: 'a', user: { label: 'User' } },
          { id: 'b', user: null },
        ]
      );
    });
  } finally {
    await fixture.cleanup();
  }
});

test('locking a quoted table name containing dots holds its row lock', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_quoted_lock',
    tableDefs: [
      {
        name: '"event.log"',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, label text)`,
      },
    ],
    modelDefs: [
      {
        name: '"event.log"',
        hasRevisions: false,
        schema: { id: types.string(), label: types.string() },
      },
    ],
  });
  try {
    const model = fixture.models['"event.log"'];
    await fixture.dal.query(`INSERT INTO ${model.tableName} VALUES ('a', 'Before')`);
    await fixture.dal.transaction(async transaction => {
      assert.deepEqual(
        await model
          .filterWhere({ id: 'a' })
          .withTransaction(transaction)
          .forUpdate()
          .select('label')
          .first(),
        { label: 'Before' }
      );
      await assert.rejects(
        fixture.dal.transaction(async competitor => {
          await competitor.query("SET LOCAL lock_timeout = '100ms'");
          await competitor.query(`UPDATE ${model.tableName} SET label = 'After' WHERE id = 'a'`);
        }),
        { code: '55P03' }
      );
    });
    await fixture.dal.query(`UPDATE ${model.tableName} SET label = 'After' WHERE id = 'a'`);
    assert.deepEqual(await model.filterWhere({ id: 'a' }).select('label').first(), {
      label: 'After',
    });
  } finally {
    await fixture.cleanup();
  }
});

for (const scenario of ['columns', 'aliases']) {
  test(`inline joins preserve configured references: ${scenario}`, async () => {
    const fixture = await createPostgresFixture({
      schemaPrefix: 'rev_dal_marker_collision',
      tableDefs: [
        {
          name: 'roots',
          create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, target_id text)`,
        },
        {
          name: 'targets',
          create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, label text)`,
        },
        {
          name: '__rev_dal_marker',
          create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, label text)`,
        },
      ],
      modelDefs: [
        {
          name: 'targets',
          hasRevisions: false,
          schema: { id: types.string(), label: types.string() },
        },
        {
          name: '__rev_dal_marker',
          hasRevisions: false,
          schema: { id: types.string(), label: types.string() },
        },
        {
          name: 'roots',
          hasRevisions: false,
          schema: { id: types.string(), targetId: types.string() },
          camelToSnake: { targetId: 'target_id' },
        },
      ],
    });
    try {
      await fixture.dal.query(`INSERT INTO ${fixture.models.roots.tableName} VALUES ('r', 't')`);
      await fixture.dal.query(
        `INSERT INTO ${fixture.models.targets.tableName} VALUES ('t', 'Target')`
      );
      await fixture.dal.query(
        `INSERT INTO ${fixture.models.__rev_dal_marker.tableName} VALUES ('t', 'Later')`
      );
      for (const name of ['roots', 'targets', '__rev_dal_marker']) {
        Object.defineProperty(fixture.models[name], 'tableName', { get: () => name });
      }
      fixture.dal.schemaNamespace = '';
      const root = fixture.models.roots;
      root.defineRelation('upper', {
        targetTable: 'targets',
        sourceColumn: 'target_id',
        targetColumn: 'ID',
        cardinality: 'one',
      });
      root.defineRelation('custom', {
        targetTable: 'targets',
        sourceColumn: 'target_id',
        targetColumn: 'id',
        cardinality: 'one',
        condition: 'roots.target_id IS NOT DISTINCT FROM targets.id',
      });
      root.defineRelation('later', {
        targetTable: '__rev_dal_marker',
        sourceColumn: 'target_id',
        targetColumn: 'id',
        cardinality: 'one',
      });
      await fixture.dal.transaction(async transaction => {
        await transaction.query(`SET LOCAL search_path TO ${fixture.schemaName}`);
        if (scenario === 'columns') {
          const upper = await root
            .filterWhere({})
            .withTransaction(transaction)
            .getJoin({ upper: true });
          assert.equal(upper[0].upper.label, 'Target');
          assert.deepEqual(
            await root
              .filterWhere({})
              .withTransaction(transaction)
              .selectRelated({ fields: ['id'], relations: { upper: { fields: ['label'] } } }),
            [{ id: 'r', upper: { label: 'Target' } }]
          );
        } else {
          const sequential = await root
            .filterWhere({})
            .withTransaction(transaction)
            .getJoin({ custom: true })
            .getJoin({ later: true });
          assert.equal(sequential[0].custom.label, 'Target');
          assert.equal(sequential[0].later.label, 'Later');
        }
      });
    } finally {
      await fixture.cleanup();
    }
  });
}

test('custom join markers do not shadow unqualified present columns', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_marker_column',
    tableDefs: [
      {
        name: 'roots',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, present boolean)`,
      },
      { name: 'targets', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
    ],
    modelDefs: [
      {
        name: 'roots',
        hasRevisions: false,
        schema: { id: types.string(), present: types.boolean() },
      },
      { name: 'targets', hasRevisions: false, schema: { id: types.string() } },
    ],
  });
  try {
    const root = fixture.models.roots;
    root.defineRelation('target', {
      targetTable: 'targets',
      cardinality: 'one',
      condition: `${root.tableName}.id = ${fixture.models.targets.tableName}.id AND present`,
    });
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('r', true)`);
    await fixture.dal.query(`INSERT INTO ${fixture.models.targets.tableName} VALUES ('r')`);
    assert.equal((await root.filterWhere({}).getJoin({ target: true }))[0].target.id, 'r');
    assert.deepEqual(
      await root
        .filterWhere({})
        .selectRelated({ fields: ['id'], relations: { target: { fields: ['id'] } } }),
      [{ id: 'r', target: { id: 'r' } }]
    );
  } finally {
    await fixture.cleanup();
  }
});

test('locking roots with same-named joined tables in another schema locks only roots', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_lock_schema',
    tableDefs: [
      { name: 'items', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      { name: 'other', create: (_table, schema) => `CREATE SCHEMA ${schema}_other` },
      {
        name: 'other_items',
        create: (_table, schema) => `CREATE TABLE ${schema}_other.items (id text PRIMARY KEY)`,
      },
    ],
    modelDefs: [{ name: 'items', hasRevisions: false, schema: { id: types.string() } }],
  });
  try {
    const root = fixture.models.items;
    root.defineRelation('other', {
      targetTable: `${fixture.schemaName}_other.items`,
      cardinality: 'one',
    });
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('r')`);
    await fixture.dal.query(`INSERT INTO ${fixture.schemaName}_other.items VALUES ('r')`);
    // Register a model for safe inline hydration without creating another table.
    const { initializeModel } = await import('../src/lib/model-initializer.js');
    initializeModel({
      dal: fixture.dal,
      baseTable: `${fixture.schemaName}_other.items`,
      schema: { id: types.string() },
      withRevision: false,
    });
    await fixture.dal.transaction(async transaction => {
      const query = root.filterWhere({ id: 'r' }).withTransaction(transaction).forUpdate();
      const row = await query
        .selectRelated({ fields: ['id'], relations: { other: { fields: ['id'] } } })
        .first();
      assert.equal(row?.id, 'r');
      assert.equal(
        (
          await root
            .filterWhere({ id: 'r' })
            .withTransaction(transaction)
            .forUpdate()
            .getJoin({ other: true })
        )[0].id,
        'r'
      );
      await fixture.dal.transaction(async competitor => {
        await competitor.query("SET LOCAL lock_timeout = '100ms'");
        await competitor.query(`UPDATE ${fixture.schemaName}_other.items SET id = id`);
      });
      await assert.rejects(
        fixture.dal.transaction(async competitor => {
          await competitor.query("SET LOCAL lock_timeout = '100ms'");
          await competitor.query(`UPDATE ${root.tableName} SET id = id`);
        }),
        { code: '55P03' }
      );
    });
  } finally {
    await fixture.dal.query(`DROP SCHEMA ${fixture.schemaName}_other CASCADE`);
    await fixture.cleanup();
  }
});

for (const scenario of ['quoted references', 'shared junction and target', 'mixed qualification']) {
  test(`to-one projections alias repeated tables: ${scenario}`, async () => {
    const fixture = await createPostgresFixture({
      schemaPrefix: 'rev_dal_projection_repeated',
      tableDefs: [
        {
          name: 'roots',
          create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, item_id text)`,
        },
        {
          name: 'items',
          create: table =>
            `CREATE TABLE ${table} (id text PRIMARY KEY, label text, root_id text, target_id text)`,
        },
      ],
      modelDefs: [
        {
          name: 'roots',
          hasRevisions: false,
          schema: { id: types.string(), itemId: types.string() },
          camelToSnake: { itemId: 'item_id' },
        },
        {
          name: 'items',
          hasRevisions: false,
          schema: { id: types.string(), label: types.string() },
        },
      ],
    });
    try {
      const root = fixture.models.roots;
      await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('r', 'target')`);
      await fixture.dal.query(
        `INSERT INTO ${fixture.models.items.tableName} VALUES ('target', 'Target', NULL, NULL), ('link', NULL, 'r', 'target')`
      );
      root.defineRelation('item', {
        targetTable: 'items',
        sourceColumn: 'item_id',
        cardinality: 'one',
      });
      root.defineRelation('quotedItem', {
        targetTable: `${fixture.schemaName}."items"`,
        targetModelKey: 'items',
        sourceColumn: 'item_id',
        cardinality: 'one',
      });
      root.defineRelation('throughItem', {
        targetTable: 'items',
        cardinality: 'one',
        through: { table: 'items', sourceForeignKey: 'root_id', targetForeignKey: 'target_id' },
      });
      const relations =
        scenario !== 'shared junction and target'
          ? { item: { fields: ['label'] }, quotedItem: { fields: ['label'] } }
          : { throughItem: { fields: ['label'] } };
      if (scenario === 'mixed qualification') fixture.dal.schemaNamespace = '';
      const rows = await fixture.dal.transaction(async transaction => {
        await transaction.query(`SET LOCAL search_path TO ${fixture.schemaName}`);
        return root
          .filterWhere({})
          .withTransaction(transaction)
          .selectRelated({ fields: ['id'], relations });
      });
      assert.deepEqual(rows, [
        scenario !== 'shared junction and target'
          ? { id: 'r', item: { label: 'Target' }, quotedItem: { label: 'Target' } }
          : { id: 'r', throughItem: { label: 'Target' } },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });
}

test('join markers leave later custom table and column references available', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_later_marker',
    tableDefs: [
      { name: 'roots', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      { name: 'early', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      {
        name: '__rev_dal_marker',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, __rev_dal_present boolean)`,
      },
    ],
    modelDefs: ['roots', 'early', '__rev_dal_marker'].map(name => ({
      name,
      hasRevisions: false,
      schema: { id: types.string() },
    })),
  });
  try {
    const root = fixture.models.roots;
    root.defineRelation('early', {
      targetTable: 'early',
      cardinality: 'one',
      condition: `${root.tableName}.id = ${fixture.models.early.tableName}.id AND true`,
    });
    root.defineRelation('late', {
      targetTable: '__rev_dal_marker',
      cardinality: 'one',
      condition: `${root.tableName}.id = ${fixture.models.__rev_dal_marker.tableName}.id AND __rev_dal_present`,
    });
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('r'), ('excluded')`);
    await fixture.dal.query(`INSERT INTO ${fixture.models.early.tableName} VALUES ('r')`);
    await fixture.dal.query(
      `INSERT INTO ${fixture.models.__rev_dal_marker.tableName} VALUES ('r', true), ('excluded', false)`
    );
    const rows = await root
      .filterWhere({ id: 'r' })
      .getJoin({ early: true })
      .getJoin({ late: true });
    const excluded = await root
      .filterWhere({ id: 'excluded' })
      .getJoin({ early: true })
      .getJoin({ late: true });
    assert.equal(excluded[0].late, null);
    const ordered = await root
      .filterWhere({ id: 'r' })
      .getJoin({ early: true })
      .orderByRelation('late', 'id');
    assert.equal(ordered[0].late.id, 'r');
    assert.equal(rows[0].early.id, 'r');
    assert.equal(rows[0].late.id, 'r');
    assert.deepEqual(
      await root.filterWhere({ id: 'r' }).selectRelated({
        fields: ['id'],
        relations: { early: { fields: ['id'] }, late: { fields: ['id'] } },
      }),
      [{ id: 'r', early: { id: 'r' }, late: { id: 'r' } }]
    );
  } finally {
    await fixture.cleanup();
  }
});

for (const condition of ['equality', 'custom']) {
  for (const qualification of ['plain', 'quoted']) {
    test(`projection mapping compatibility: ${condition}, ${qualification}`, async () => {
      const fixture = await createPostgresFixture({
        schemaPrefix: 'rev_dal_projection_mapping',
        tableDefs: [
          {
            name: 'MixedRoots',
            create: table =>
              `CREATE TABLE ${table} (id text PRIMARY KEY, LegacyCode text, target_id text)`,
          },
          {
            name: 'MixedTargets',
            create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, LegacyCode text)`,
          },
        ],
        modelDefs: [
          {
            name: 'MixedRoots',
            hasRevisions: false,
            schema: { id: types.string(), code: types.string(), targetId: types.string() },
            camelToSnake: { code: 'LegacyCode', targetId: 'target_id' },
          },
          {
            name: 'MixedTargets',
            hasRevisions: false,
            schema: { id: types.string(), code: types.string() },
            camelToSnake: { code: 'LegacyCode' },
          },
        ],
      });
      try {
        const root = fixture.models.MixedRoots;
        const targetTable =
          qualification === 'plain'
            ? fixture.models.MixedTargets.tableName
            : `${fixture.schemaName}."mixedtargets"`;
        const relation = {
          targetTable,
          targetModelKey: 'MixedTargets',
          sourceColumn: 'target_id',
          targetColumn: 'id',
          cardinality: 'one',
          ...(condition === 'custom'
            ? { condition: `${root.tableName}.target_id IS NOT DISTINCT FROM ${targetTable}.id` }
            : {}),
        };
        root.defineRelation('target', relation);
        root.defineRelation('again', relation);
        await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('r', 'Root', 't')`);
        await fixture.dal.query(
          `INSERT INTO ${fixture.models.MixedTargets.tableName} VALUES ('t', 'Target')`
        );
        assert.equal((await root.filterWhere({}).first())?._data.legacycode, 'Root');
        for (const compact of [false, true]) {
          assert.deepEqual(await root.filterWhere({}).select(...(compact ? ['id'] : ['code'])), [
            compact ? { id: 'r' } : { code: 'Root' },
          ]);
          assert.deepEqual(
            await root.filterWhere({}).selectRelated({
              fields: compact ? ['id'] : ['code'],
              relations: { target: { fields: ['code'] } },
            }),
            [
              compact
                ? { id: 'r', target: { code: 'Target' } }
                : { code: 'Root', target: { code: 'Target' } },
            ]
          );
        }
        if (condition === 'equality') {
          assert.deepEqual(
            await root.filterWhere({}).selectRelated({
              fields: ['code'],
              relations: { target: { fields: ['code'] }, again: { fields: ['code'] } },
            }),
            [{ code: 'Root', target: { code: 'Target' }, again: { code: 'Target' } }]
          );
        } else {
          assert.throws(
            () =>
              root.filterWhere({}).selectRelated({
                fields: ['code'],
                relations: { target: { fields: ['code'] }, again: { fields: ['code'] } },
              }),
            /custom join condition/
          );
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }
}

for (const property of ['field'.repeat(20), '項目'.repeat(20)]) {
  for (const operation of ['select', 'selectRelated', 'update']) {
    test(`long public property names survive SQL aliases: ${operation}, ${property.length}`, async () => {
      const fixture = await createPostgresFixture({
        schemaPrefix: 'rev_dal_result_alias',
        tableDefs: [
          {
            name: 'records',
            create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, value text, second text)`,
          },
        ],
        modelDefs: [
          {
            name: 'records',
            hasRevisions: false,
            schema: {
              id: types.string(),
              [property]: types.string(),
              [`${property}other`]: types.string(),
            },
            camelToSnake: { [property]: 'value', [`${property}other`]: 'second' },
          },
        ],
      });
      try {
        const model = fixture.models.records;
        await fixture.dal.query(`INSERT INTO ${model.tableName} VALUES ('r', 'first', 'second')`);
        const expected = { [property]: 'first', [`${property}other`]: 'second' };
        if (operation === 'select')
          assert.deepEqual(await model.filterWhere({}).select(property, `${property}other`), [
            expected,
          ]);
        else if (operation === 'selectRelated')
          assert.deepEqual(
            await model
              .filterWhere({})
              .selectRelated({ fields: [property, `${property}other`], relations: {} }),
            [expected]
          );
        else
          assert.deepEqual(
            await model
              .filterWhere({ id: 'r' })
              .update({ [property]: 'changed' }, { returning: [property, `${property}other`] }),
            { rowCount: 1, rows: [{ ...expected, [property]: 'changed' }] }
          );
      } finally {
        await fixture.cleanup();
      }
    });
  }
}

test('custom join revision guards apply to every OR branch', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_custom_join_guards',
    tableDefs: [
      { name: 'roots', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      {
        name: 'targets',
        create: table => `CREATE TABLE ${table} (
          id text PRIMARY KEY, root_id text, _old_rev_of text, _rev_deleted boolean
        )`,
      },
    ],
    modelDefs: ['roots', 'targets'].map(name => ({
      name,
      hasRevisions: false,
      schema: { id: types.string() },
    })),
  });
  try {
    const root = fixture.models.roots;
    const target = fixture.models.targets;
    root.defineRelation('target', {
      targetTable: 'targets',
      cardinality: 'one',
      hasRevisions: true,
      condition: `${root.tableName}.id = ${target.tableName}.root_id OR ${root.tableName}.id = ${target.tableName}.id`,
    });
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('visible'), ('hidden')`);
    await fixture.dal.query(`INSERT INTO ${target.tableName} VALUES
      ('archived', 'visible', 'visible', false),
      ('deleted', 'hidden', NULL, true),
      ('visible', NULL, NULL, false)`);
    const query = () => root.filterWhere({}).orderBy('id');
    const projected = await query().selectRelated({
      fields: ['id'],
      relations: { target: { fields: ['id'] } },
    });
    assert.deepEqual(projected, [
      { id: 'hidden', target: null },
      { id: 'visible', target: { id: 'visible' } },
    ]);
    const joined = await query().getJoin({ target: true });
    assert.deepEqual(
      joined.map(row => [row.id, row.target?.id]),
      [
        ['hidden', undefined],
        ['visible', 'visible'],
      ]
    );
  } finally {
    await fixture.cleanup();
  }
});

test('projections sort by a quoted root column even when its name collides', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_quoted_sort',
    tableDefs: ['roots', 'targets'].map(name => ({
      name,
      create: table =>
        `CREATE TABLE ${table} (id text PRIMARY KEY, "__rev_dal_r0" int, "sort.by" int)`,
    })),
    modelDefs: ['roots', 'targets'].map(name => ({
      name,
      hasRevisions: false,
      schema: { id: types.string(), sortKey: types.number(), dottedSort: types.number() },
      camelToSnake: { sortKey: '"__rev_dal_r0"', dottedSort: '"sort.by"' },
    })),
  });
  try {
    const root = fixture.models.roots;
    const target = fixture.models.targets;
    root.defineRelation('target', { targetTable: 'targets', cardinality: 'one' });
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('a', 2, 2), ('b', 1, 1)`);
    await fixture.dal.query(`INSERT INTO ${target.tableName} VALUES ('a', 1, 1), ('b', 2, 2)`);
    const sorted = () => root.filterWhere({}).orderBy('sortKey');
    assert.deepEqual(await sorted().select('id'), [{ id: 'b' }, { id: 'a' }]);
    assert.deepEqual(
      await sorted().selectRelated({
        fields: [],
        relations: { target: { fields: ['id'] } },
      }),
      [{ target: { id: 'b' } }, { target: { id: 'a' } }]
    );
    assert.deepEqual(
      await root
        .filterWhere({})
        .orderBy('dottedSort')
        .selectRelated({
          fields: ['id', 'sortKey'],
          relations: { target: { fields: ['sortKey'] } },
        }),
      [
        { id: 'b', sortKey: 1, target: { sortKey: 2 } },
        { id: 'a', sortKey: 2, target: { sortKey: 1 } },
      ]
    );
  } finally {
    await fixture.cleanup();
  }
});

test('to-one projections infer cardinality from relation values and the mapped source', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_implicit_to_one',
    tableDefs: [
      {
        name: 'roots',
        create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, actor_id text)`,
      },
      { name: 'actors', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
    ],
    modelDefs: [
      {
        name: 'roots',
        hasRevisions: false,
        schema: { id: types.string(), actorId: types.string() },
        camelToSnake: { actorId: 'actor_id' },
      },
      { name: 'actors', hasRevisions: false, schema: { id: types.string() } },
    ],
  });
  try {
    const root = fixture.models.roots;
    await fixture.dal.query(`INSERT INTO ${root.tableName} VALUES ('root', 'actor')`);
    await fixture.dal.query(
      `INSERT INTO ${fixture.models.actors.tableName} VALUES ('actor'), ('root')`
    );
    for (const options of [
      {},
      { through: undefined },
      { cardinality: undefined },
      { sourceColumn: undefined },
      { sourceColumn: 'actorId', sourceKey: 'id' },
    ]) {
      root.defineRelation('actor', { targetTable: 'actors', sourceKey: 'actorId', ...options });
      assert.deepEqual(
        await root.filterWhere({}).selectRelated({
          fields: ['id'],
          relations: { actor: { fields: ['id'] } },
        }),
        [{ id: 'root', actor: { id: 'actor' } }]
      );
    }
    for (const config of [
      {},
      { sourceColumn: 'id', sourceKey: 'actorId' },
      { sourceKey: 'actorId', cardinality: 'many' },
      {
        sourceKey: 'actorId',
        through: { table: 'links', sourceForeignKey: 'root_id', targetForeignKey: 'actor_id' },
      },
    ]) {
      root.defineRelation('many', { targetTable: 'actors', ...config });
      assert.throws(
        () =>
          root
            .filterWhere({})
            .selectRelated({ fields: ['id'], relations: { many: { fields: ['id'] } } }),
        /requires a declared to-one relation/
      );
    }
    root.defineRelation('actor', {
      targetTable: 'actors',
      sourceColumn: 'id',
      sourceKey: 'actorId',
      cardinality: 'one',
    });
    assert.deepEqual(
      await root.filterWhere({}).selectRelated({
        fields: ['id'],
        relations: { actor: { fields: ['id'] } },
      }),
      [{ id: 'root', actor: { id: 'root' } }]
    );
  } finally {
    await fixture.cleanup();
  }
});
