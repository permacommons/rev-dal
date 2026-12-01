import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import { referenceModel } from '../src/lib/model-handle.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import revision from '../src/lib/revision.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * A relation declared with `target()` takes its revision guards from the
 * target manifest when it omits `hasRevisions` (#51). Each case compares a
 * relation that defaults the flag with one that opts out or names only a
 * table, against the same rows: a current thread, an archived revision of it,
 * and a deleted thread.
 */

const userManifest = {
  tableName: 'rg_users',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    name: types.string().max(64),
  },
  relations: [
    {
      name: 'threads',
      target: () => referenceModel(threadManifest),
      sourceKey: 'id',
      targetKey: 'author_id',
      cardinality: 'many',
    },
    {
      name: 'allThreads',
      target: () => referenceModel(threadManifest),
      sourceKey: 'id',
      targetKey: 'author_id',
      cardinality: 'many',
      hasRevisions: false,
    },
  ],
} as const satisfies ModelManifest;

const threadManifest = {
  tableName: 'rg_threads',
  hasRevisions: true as const,
  schema: {
    id: types.string().uuid(4),
    authorId: types.string().uuid(4),
    category: types.string().max(64),
    ...revision.getSchema(),
  },
  camelToSnake: { authorId: 'author_id' },
} as const satisfies ModelManifest;

const commentManifest = {
  tableName: 'rg_comments',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    threadId: types.string().uuid(4),
    label: types.string().max(64),
  },
  camelToSnake: { threadId: 'thread_id' },
  relations: [
    {
      name: 'thread',
      target: () => referenceModel(threadManifest),
      sourceKey: 'threadId',
      targetKey: 'id',
      cardinality: 'one',
    },
    {
      name: 'threadViaHandle',
      target: () => Thread,
      sourceKey: 'threadId',
      targetKey: 'id',
      cardinality: 'one',
    },
    {
      name: 'anyThread',
      target: () => referenceModel(threadManifest),
      sourceKey: 'threadId',
      targetKey: 'id',
      cardinality: 'one',
      hasRevisions: false,
    },
    {
      name: 'threadByTable',
      targetTable: 'rg_threads',
      sourceKey: 'threadId',
      targetKey: 'id',
      cardinality: 'one',
    },
  ],
} as const satisfies ModelManifest;

defineModel(userManifest);
defineModel(commentManifest);
const Thread = defineModel(threadManifest);

let dal: DataAccessLayer;
let schemaName: string;

const userId = randomUUID();
const currentThread = randomUUID();
const archivedThread = randomUUID();
const deletedThread = randomUUID();
const commentOnCurrent = randomUUID();
const commentOnDeleted = randomUUID();

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_rg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`CREATE TABLE ${schemaName}.rg_users (id UUID PRIMARY KEY, name VARCHAR(64))`);
  await dal.query(`
    CREATE TABLE ${schemaName}.rg_threads (
      id UUID PRIMARY KEY,
      author_id UUID NOT NULL,
      category VARCHAR(64),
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
    CREATE TABLE ${schemaName}.rg_comments (
      id UUID PRIMARY KEY,
      thread_id UUID NOT NULL,
      label VARCHAR(64)
    )
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);

  await dal.query(`INSERT INTO ${schemaName}.rg_users (id, name) VALUES ($1, 'author')`, [userId]);
  const insertThread = `
    INSERT INTO ${schemaName}.rg_threads
      (id, author_id, category, _rev_user, _rev_date, _rev_id, _old_rev_of, _rev_deleted)
    VALUES ($1, $2, $3, $2, NOW(), gen_random_uuid(), $4, $5)
  `;
  await dal.query(insertThread, [currentThread, userId, 'current', null, false]);
  await dal.query(insertThread, [archivedThread, userId, 'archived', currentThread, false]);
  await dal.query(insertThread, [deletedThread, userId, 'deleted', null, true]);
  await dal.query(
    `INSERT INTO ${schemaName}.rg_comments (id, thread_id, label) VALUES ($1, $2, 'a'), ($3, $4, 'b')`,
    [commentOnCurrent, currentThread, commentOnDeleted, deletedThread]
  );
});

after(async () => {
  if (!dal) return;
  try {
    await dal.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    await dal.disconnect();
  }
});

const commentModel = () => dal.getModel(commentManifest);
const userModel = () => dal.getModel(userManifest);

const relatedCategories = async (
  relation: 'thread' | 'threadViaHandle' | 'anyThread' | 'threadByTable'
) =>
  commentModel()
    .filterWhere({})
    .orderBy('label')
    .selectRelated({ fields: ['label'], relations: { [relation]: { fields: ['category'] } } });

test('inline joins guard a revisioned target when the relation omits hasRevisions', async () => {
  assert.deepEqual(await relatedCategories('thread'), [
    { label: 'a', thread: { category: 'current' } },
    { label: 'b', thread: null },
  ]);
});

test('a defineModel() handle target defaults the guards too', async () => {
  assert.deepEqual(await relatedCategories('threadViaHandle'), [
    { label: 'a', threadViaHandle: { category: 'current' } },
    { label: 'b', threadViaHandle: null },
  ]);
});

test('hasRevisions: false opts out of the guards', async () => {
  assert.deepEqual(await relatedCategories('anyThread'), [
    { label: 'a', anyThread: { category: 'current' } },
    { label: 'b', anyThread: { category: 'deleted' } },
  ]);
});

test('a relation given only targetTable stays unguarded', async () => {
  assert.deepEqual(await relatedCategories('threadByTable'), [
    { label: 'a', threadByTable: { category: 'current' } },
    { label: 'b', threadByTable: { category: 'deleted' } },
  ]);
});

test('whereRelated(), orderBy() and distinctOn() on a relation path apply the guards', async () => {
  const Comments = commentModel();
  assert.deepEqual(
    (await Comments.filterWhere({}).whereRelated('thread', 'category', 'deleted').run()).length,
    0
  );
  assert.deepEqual(
    (await Comments.filterWhere({}).whereRelated('anyThread', 'category', 'deleted').run()).map(
      row => row.label
    ),
    ['b']
  );

  const latestPerCategory = await Comments.filterWhere({})
    .distinctOn('thread.category')
    .orderBy('thread.category')
    .orderBy('label', 'DESC')
    .selectRelated({ fields: ['label'], relations: { thread: { fields: ['category'] } } });
  assert.deepEqual(latestPerCategory, [
    { label: 'a', thread: { category: 'current' } },
    { label: 'b', thread: null },
  ]);
});

test('batch loads of a to-one relation apply the guards', async () => {
  const rows = await commentModel().filterWhere({}).orderBy('label').getJoin({ thread: {} });
  assert.deepEqual(
    rows.map(row => [row.label, (row.thread as { category?: string } | null)?.category ?? null]),
    [
      ['a', 'current'],
      ['b', null],
    ]
  );
});

test('batch loads of a to-many relation exclude archived and deleted revisions', async () => {
  const categories = (relation: 'threads' | 'allThreads') =>
    userModel()
      .filterWhere({})
      .getJoin({ [relation]: {} })
      .then(([user]) =>
        ((user[relation] ?? []) as Array<{ category: string }>).map(row => row.category).sort()
      );

  assert.deepEqual(await categories('threads'), ['current']);
  assert.deepEqual(await categories('allThreads'), ['archived', 'current', 'deleted']);

  const loaded = await userModel().loadManyRelated('threads', [userId]);
  assert.deepEqual(
    (loaded.get(userId) ?? []).map(row => (row as { category: string }).category),
    ['current']
  );
});

test('hasRevisions: true on a target without revisions throws at initialization', async () => {
  defineModel({
    tableName: 'rg_bad_relations',
    hasRevisions: false as const,
    schema: { id: types.string().uuid(4), userId: types.string().uuid(4) },
    relations: [
      {
        name: 'user',
        target: () => referenceModel(userManifest),
        sourceKey: 'userId',
        targetKey: 'id',
        cardinality: 'one',
        hasRevisions: true,
      },
    ],
  } as const satisfies ModelManifest);

  assert.throws(
    () => initializeManifestModels(dal),
    /Relation 'user' on 'rg_bad_relations' declares hasRevisions: true, but its target 'rg_users' has no revisions\./
  );
});
