import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import { referenceModel } from '../src/lib/model-handle.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * Relation aggregates (#54): expression fields computing COUNT, MIN, MAX, SUM
 * or AVG over each row's related rows, with the target's revision guards.
 */

const threadManifest = {
  tableName: 'ag_threads',
  hasRevisions: false as const,
  schema: { id: types.string(), title: types.string(), forumId: types.string() },
  camelToSnake: { forumId: 'forum_id' },
  relations: [
    {
      name: 'comments',
      target: () => referenceModel(commentManifest),
      sourceKey: 'id',
      targetKey: 'threadId',
      cardinality: 'many',
    },
    {
      name: 'tags',
      target: () => referenceModel(tagManifest),
      through: {
        table: 'ag_thread_tags',
        sourceForeignKey: 'thread_id',
        targetForeignKey: 'tag_id',
      },
      cardinality: 'many',
    },
  ],
  expressions: {
    commentCount: types.count('comments'),
    lastCommentAt: types.max('comments', 'createdAt'),
    firstCommentAt: types.min('comments', 'createdAt'),
    totalScore: types.sum('comments', 'score'),
    averageScore: types.avg('comments', 'score'),
    tagCount: types.count('tags'),
  },
} as const satisfies ModelManifest;

const commentManifest = {
  tableName: 'ag_comments',
  hasRevisions: true as const,
  schema: {
    id: types.string(),
    threadId: types.string(),
    score: types.number(),
    createdAt: types.date(),
  },
  camelToSnake: { threadId: 'thread_id', createdAt: 'created_at' },
} as const satisfies ModelManifest;

const tagManifest = {
  tableName: 'ag_tags',
  hasRevisions: false as const,
  schema: { id: types.string(), label: types.string() },
} as const satisfies ModelManifest;

// Aggregates over another aggregate nest correlated subqueries.
const forumManifest = {
  tableName: 'ag_forums',
  hasRevisions: false as const,
  schema: { id: types.string() },
  relations: [
    {
      name: 'threads',
      target: () => referenceModel(threadManifest),
      targetKey: 'forumId',
      cardinality: 'many',
    },
  ],
  expressions: { totalComments: types.sum('threads', 'commentCount') },
} as const satisfies ModelManifest;

defineModel(threadManifest);
defineModel(forumManifest);
defineModel(commentManifest);
defineModel(tagManifest);

let dal: DataAccessLayer;
let schemaName: string;

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_ag_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.ag_threads (id TEXT PRIMARY KEY, title TEXT, forum_id TEXT);
    CREATE TABLE ${schemaName}.ag_forums (id TEXT PRIMARY KEY);
    INSERT INTO ${schemaName}.ag_forums VALUES ('f1'), ('f2');
    CREATE TABLE ${schemaName}.ag_comments (
      id TEXT PRIMARY KEY, thread_id TEXT, score INTEGER, created_at TIMESTAMPTZ,
      _rev_id TEXT, _rev_user TEXT, _rev_date TIMESTAMPTZ, _rev_tags TEXT[],
      _old_rev_of TEXT, _rev_deleted BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE ${schemaName}.ag_tags (id TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE ${schemaName}.ag_thread_tags (thread_id TEXT, tag_id TEXT);
    INSERT INTO ${schemaName}.ag_threads VALUES ('t1', 'busy', 'f1'), ('t2', 'quiet', 'f1'), ('t3', 'empty', 'f2');
    INSERT INTO ${schemaName}.ag_comments (id, thread_id, score, created_at) VALUES
      ('c1', 't1', 2, '2026-01-01T00:00:00Z'), ('c2', 't1', 4, '2026-01-05T00:00:00Z'), ('c3', 't2', 3, '2026-01-03T00:00:00Z');
    -- Archived and deleted revisions are excluded from the aggregates.
    INSERT INTO ${schemaName}.ag_comments (id, thread_id, score, created_at, _old_rev_of) VALUES
      ('c2-old', 't1', 100, '2026-02-01T00:00:00Z', 'c2');
    INSERT INTO ${schemaName}.ag_comments (id, thread_id, score, created_at, _rev_deleted) VALUES
      ('c4', 't2', 100, '2026-02-02', true);
    INSERT INTO ${schemaName}.ag_tags VALUES ('x', 'x'), ('y', 'y');
    INSERT INTO ${schemaName}.ag_thread_tags VALUES ('t1', 'x'), ('t1', 'y'), ('t2', 'x');
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);
});

after(async () => {
  if (!dal) return;
  try {
    await dal.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    await dal.disconnect();
  }
});

const Threads = () => dal.getModel(threadManifest);

test('aggregates project per parent with revision guards applied', async () => {
  const rows = await Threads()
    .filterWhere({})
    .orderBy('id')
    .select(
      'id',
      'commentCount',
      'lastCommentAt',
      'firstCommentAt',
      'totalScore',
      'averageScore',
      'tagCount'
    );
  assert.deepEqual(
    rows.map(row => ({
      ...row,
      lastCommentAt: row.lastCommentAt?.toISOString().slice(0, 10) ?? null,
      firstCommentAt: row.firstCommentAt?.toISOString().slice(0, 10) ?? null,
    })),
    [
      {
        id: 't1',
        commentCount: 2,
        lastCommentAt: '2026-01-05',
        firstCommentAt: '2026-01-01',
        totalScore: 6,
        averageScore: 3,
        tagCount: 2,
      },
      {
        id: 't2',
        commentCount: 1,
        lastCommentAt: '2026-01-03',
        firstCommentAt: '2026-01-03',
        totalScore: 3,
        averageScore: 3,
        tagCount: 1,
      },
      {
        id: 't3',
        commentCount: 0,
        lastCommentAt: null,
        firstCommentAt: null,
        totalScore: null,
        averageScore: null,
        tagCount: 0,
      },
    ]
  );
});

test('aggregates order, filter and paginate parents', async () => {
  const { gt } = Threads().ops;
  assert.deepEqual(
    (
      await Threads()
        .filterWhere({ commentCount: gt(0) })
        .orderBy('lastCommentAt', 'DESC')
        .limit(1)
        .select('id')
    ).map(row => row.id),
    ['t1']
  );
  const ordered = await Threads().filterWhere({}).orderBy('commentCount').orderBy('id');
  assert.deepEqual(
    ordered.map(thread => thread.id),
    ['t3', 't2', 't1']
  );
});

test('aggregate declarations are checked', async () => {
  const model = dal.getModel(threadManifest) as unknown as {
    defineExpression(name: string, declaration: unknown): void;
  };
  assert.throws(
    () => model.defineExpression('x', types.count('missing')),
    /not a declared relation/
  );
  model.defineExpression('badField', types.max('comments', 'nope'));
  assert.throws(
    () =>
      Threads()
        .filterWhere({})
        .select('badField' as never),
    /not a persisted or expression field/
  );
});

test('an aggregate over an aggregate correlates each level with its own parent', async () => {
  const forums = await dal
    .getModel(forumManifest)
    .filterWhere({})
    .orderBy('id')
    .select('id', 'totalComments');
  assert.deepEqual(forums, [
    { id: 'f1', totalComments: 3 },
    { id: 'f2', totalComments: 0 },
  ]);
});
