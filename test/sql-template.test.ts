import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import { type DalDebugLogger, setDebugLogger } from '../src/lib/runtime.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * The typed SQL path (#65): `dal.sql` binds every interpolated value as a
 * parameter and renders only rev-dal's own table, column and guard fragments.
 */

const userManifest = {
  tableName: 'sq_users',
  hasRevisions: true as const,
  schema: {
    id: types.string(),
    username: types.string(),
    password: types.string().sensitive(),
  },
  expressions: {
    usernameLength: types.expression<number>(({ sql, col }) => sql`length(${col('username')})`),
  },
} as const satisfies ModelManifest;

const postManifest = {
  tableName: 'sq_posts',
  hasRevisions: false as const,
  schema: { id: types.string(), authorId: types.string(), title: types.string() },
  camelToSnake: { authorId: 'author_id' },
} as const satisfies ModelManifest;

defineModel(userManifest);
defineModel(postManifest);

let dal: DataAccessLayer;
let schemaName: string;

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_sq_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.sq_users (
      id TEXT PRIMARY KEY, username TEXT, password TEXT,
      _rev_id TEXT, _rev_user TEXT, _rev_date TIMESTAMPTZ, _rev_tags TEXT[],
      _old_rev_of TEXT, _rev_deleted BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE ${schemaName}.sq_posts (id TEXT PRIMARY KEY, author_id TEXT, title TEXT);
    INSERT INTO ${schemaName}.sq_users (id, username, password) VALUES
      ('ann', 'ann', 'secret'), ('bob', 'bob', 'secret');
    INSERT INTO ${schemaName}.sq_users (id, username, _old_rev_of) VALUES ('ann-old', 'annabel', 'ann');
    INSERT INTO ${schemaName}.sq_users (id, username, _rev_deleted) VALUES ('gone', 'gone', true);
    INSERT INTO ${schemaName}.sq_posts VALUES ('p1', 'ann', 'one'), ('p2', 'ann', 'two'), ('p3', 'bob', 'three');
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);
});

afterEach(() => setDebugLogger({ db: () => undefined, error: () => undefined }));

after(async () => {
  if (!dal) return;
  try {
    await dal.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    await dal.disconnect();
  }
});

test('queries combine models with bound values and revision guards', async () => {
  const u = dal.sql.table(userManifest, 'u');
  const p = dal.sql.table(postManifest, 'p');
  const preferred = 'bob';
  const rows = await dal.sql<{ id: string; posts: number }>`
    SELECT ${u.col('id')} AS id, COUNT(${p.col('id')})::int AS posts
    FROM ${u} LEFT JOIN ${p} ON ${p.col('authorId')} = ${u.col('id')}
    WHERE ${u.current()}
    GROUP BY 1
    ORDER BY ${u.col('username')} = ${preferred} DESC, 1`;
  assert.deepEqual(rows, [
    { id: 'bob', posts: 1 },
    { id: 'ann', posts: 2 },
  ]);
});

test('interpolated values never become SQL text', async () => {
  const u = dal.sql.table(userManifest, 'u');
  const injected = "x' OR '1'='1";
  const query = dal.sql`SELECT ${u.col('id')} FROM ${u} WHERE ${u.col('username')} = ${injected}`;
  const { text, params } = query.toSQL();
  assert.equal(text, `SELECT u."id" FROM ${schemaName}.sq_users u WHERE u."username" = $1`);
  assert.deepEqual(params, [injected]);
  assert.deepEqual(await query, []);
});

test('expression fields, columns for createFromRow and first()', async () => {
  const u = dal.sql.table(userManifest, 'u');
  const row = await dal.sql<{ id: string; len: number }>`
    SELECT ${u.col('id')} AS id, ${u.col('usernameLength')} AS len
    FROM ${u} WHERE ${u.current()} ORDER BY 1`.first();
  assert.deepEqual(row, { id: 'ann', len: 3 });

  const [full] = await dal.sql`SELECT ${u.columns()} FROM ${u} WHERE ${u.col('id')} = ${'ann'}`;
  assert.equal(Object.hasOwn(full, 'password'), false, 'columns() omits sensitive fields');
  const instance = dal.getModel(userManifest).createFromRow(full);
  assert.equal(instance.username, 'ann');
});

test('queries run in transactions and log under their label', async () => {
  const lines: string[] = [];
  setDebugLogger({ db: message => lines.push(String(message)), error: () => undefined });
  const p = dal.sql.table(postManifest, 'p');
  await dal
    .transaction(async client => {
      await dal.sql`DELETE FROM ${p} WHERE ${p.col('id')} = ${'p3'}`.withTransaction(client).run();
      const [{ count }] = await dal.sql<{ count: number }>`
        SELECT COUNT(*)::int AS count FROM ${p}`.withTransaction(client);
      assert.equal(count, 2);
      throw new Error('roll back');
    })
    .catch(() => undefined);
  const [{ count }] = await dal.sql<{ count: number }>`SELECT COUNT(*)::int AS count FROM ${p}`
    .label('posts.count')
    .run();
  assert.equal(count, 3);
  assert.ok(lines.some(line => /^\[sql\.posts\.count #[0-9a-z]+\] Query executed/.test(line)));
});

test('misuse is rejected before anything is sent', () => {
  const u = dal.sql.table(userManifest, 'u');
  const p = dal.sql.table(postManifest, 'p');
  assert.throws(() => u.col('user_name' as never), /not a persisted or expression field/);
  assert.throws(() => p.current(), /has no revisions/);
  assert.throws(() => dal.sql.table(userManifest, 'u; DROP TABLE x'), /identifier alias/);
  assert.throws(() => dal.sql`SELECT 1`.label('bad label'), /label\(\) requires/);
});
