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
 * A relation's targetKey names a field of a typed target (#63) and resolves
 * through the target's column mapping, like sourceKey on the source.
 */

const threadManifest = {
  tableName: 'rk_threads',
  hasRevisions: false as const,
  schema: { id: types.string(), title: types.string() },
  relations: [
    // Declared before the comment model registers.
    {
      name: 'comments',
      target: () => referenceModel(commentManifest),
      sourceKey: 'id',
      targetKey: 'threadId',
      cardinality: 'many',
    },
  ],
} as const satisfies ModelManifest;

const commentManifest = {
  tableName: 'rk_comments',
  hasRevisions: false as const,
  schema: { id: types.string(), threadId: types.string(), body: types.string() },
  camelToSnake: { threadId: 'thread_id' },
} as const satisfies ModelManifest;

// The target maps its id field to another column, and the relation omits targetKey.
const ownerManifest = {
  tableName: 'rk_owners',
  hasRevisions: false as const,
  schema: { id: types.string(), name: types.string() },
  camelToSnake: { id: 'owner_pk' },
} as const satisfies ModelManifest;

const petManifest = {
  tableName: 'rk_pets',
  hasRevisions: false as const,
  schema: { id: types.string(), ownerId: types.string() },
  camelToSnake: { ownerId: 'owner_id' },
  relations: [
    {
      name: 'owner',
      target: () => referenceModel(ownerManifest),
      sourceKey: 'ownerId',
      cardinality: 'one',
    },
  ],
} as const satisfies ModelManifest;

defineModel(ownerManifest);
defineModel(petManifest);
defineModel(threadManifest);
defineModel(commentManifest);

let dal: DataAccessLayer;
let schemaName: string;

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_rk_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.rk_threads (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE ${schemaName}.rk_owners (owner_pk TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE ${schemaName}.rk_pets (id TEXT PRIMARY KEY, owner_id TEXT);
    INSERT INTO ${schemaName}.rk_owners VALUES ('o1', 'Olu');
    INSERT INTO ${schemaName}.rk_pets VALUES ('p1', 'o1');
    CREATE TABLE ${schemaName}.rk_comments (id TEXT PRIMARY KEY, thread_id TEXT, body TEXT);
    INSERT INTO ${schemaName}.rk_threads VALUES ('t1', 'first'), ('t2', 'second');
    INSERT INTO ${schemaName}.rk_comments VALUES ('c1', 't1', 'hello'), ('c2', 't1', 'again');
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

test('a target key naming a mapped field joins on its column', async () => {
  const Threads = dal.getModel(threadManifest);

  const threads = await Threads.filterWhere({}).getJoin({ comments: true }).orderBy('id');
  const comments = (thread: (typeof threads)[number]) =>
    ((thread as unknown as { comments: Array<{ id: string }> }).comments ?? [])
      .map(comment => comment.id)
      .sort();
  assert.deepEqual(threads.map(comments), [['c1', 'c2'], []]);

  const withHello = await Threads.filterWhere({}).whereRelated('comments', 'body', 'hello');
  assert.deepEqual(
    withHello.map(thread => thread.id),
    ['t1']
  );
});

test('an omitted target key is the target id field, resolved through its mapping', async () => {
  const [pet] = await dal.getModel(petManifest).filterWhere({}).getJoin({ owner: {} });
  assert.equal((pet as unknown as { owner: { name: string } }).owner.name, 'Olu');
});
