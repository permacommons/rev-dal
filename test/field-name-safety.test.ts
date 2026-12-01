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
 * Builder methods accept model field names only (#60). Column names,
 * qualified references and expressions are rejected before any SQL is built,
 * as are unknown relations and unsupported whereRelated() operators.
 */

const authorManifest = {
  tableName: 'fn_authors',
  hasRevisions: false as const,
  schema: {
    id: types.string(),
    displayName: types.string(),
    karma: types.number().integer(),
  },
  camelToSnake: { displayName: 'display_name' },
} as const satisfies ModelManifest;

const tagManifest = {
  tableName: 'fn_tags',
  hasRevisions: false as const,
  schema: { id: types.string(), label: types.string() },
} as const satisfies ModelManifest;

const postManifest = {
  tableName: 'fn_posts',
  hasRevisions: false as const,
  schema: {
    id: types.string(),
    authorId: types.string(),
    score: types.number().integer(),
    urls: types.array(types.string()),
    createdAt: types.date(),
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
    {
      name: 'tags',
      target: () => referenceModel(tagManifest),
      sourceKey: 'id',
      targetKey: 'id',
      through: { table: 'fn_post_tags', sourceForeignKey: 'post_id', targetForeignKey: 'tag_id' },
      cardinality: 'many',
    },
    // No model is registered for this table.
    { name: 'legacy', targetTable: 'fn_legacy', targetKey: 'post_id', cardinality: 'many' },
  ],
} as const satisfies ModelManifest;

// The table has an id column, but the manifest does not declare it.
const noteManifest = {
  tableName: 'fn_notes',
  hasRevisions: false as const,
  schema: { body: types.string() },
} as const satisfies ModelManifest;

defineModel(noteManifest);
defineModel(authorManifest);
defineModel(tagManifest);
defineModel(postManifest);

let dal: DataAccessLayer;
let schemaName: string;
const statements: string[] = [];

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_fn_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.fn_authors (id TEXT PRIMARY KEY, display_name TEXT, karma INTEGER);
    CREATE TABLE ${schemaName}.fn_tags (id TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE ${schemaName}.fn_notes (id TEXT PRIMARY KEY, body TEXT);
    INSERT INTO ${schemaName}.fn_notes VALUES ('n1', 'hello');
    CREATE TABLE ${schemaName}.fn_posts (
      id TEXT PRIMARY KEY, author_id TEXT, score INTEGER, urls TEXT[], created_at TIMESTAMPTZ
    );
    CREATE TABLE ${schemaName}.fn_post_tags (post_id TEXT, tag_id TEXT, tagged_at TIMESTAMPTZ);
    CREATE TABLE ${schemaName}.fn_legacy (post_id TEXT, note TEXT);
    INSERT INTO ${schemaName}.fn_legacy VALUES ('p2', 'kept');
    INSERT INTO ${schemaName}.fn_authors VALUES ('ann', 'Ann', 5), ('bob', NULL, 1);
    INSERT INTO ${schemaName}.fn_tags VALUES ('t1', 'news'), ('t2', 'help');
    INSERT INTO ${schemaName}.fn_posts VALUES
      ('p1', 'ann', 3, '{a}', '2026-01-01'), ('p2', 'bob', 7, '{b}', '2026-01-02');
    INSERT INTO ${schemaName}.fn_post_tags VALUES
      ('p1', 't1', '2026-02-02'), ('p2', 't1', '2026-02-01'), ('p2', 't2', '2026-02-03');
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);
  const query = dal.query.bind(dal);
  dal.query = ((text: string, ...rest: unknown[]) => {
    statements.push(text);
    return (query as (...args: unknown[]) => unknown)(text, ...rest);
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

// Untyped access, as from JavaScript or with dynamic field names.
const Posts = () => dal.getModel(postManifest) as any;
const injected = '1=1) OR (true';

const rejected: Array<[string, () => unknown, RegExp]> = [
  ['filterWhere key', () => Posts().filterWhere({ [injected]: 1 }), /filterWhere\(\)/],
  ['and() key', () => Posts().filterWhere({}).and({ 'lower(id)': 'x' }), /filterWhere\(\)/],
  ['mapped column', () => Posts().filterWhere({ author_id: 'ann' }), /filterWhere\(\)/],
  ['orderBy expression', () => Posts().filterWhere({}).orderBy('(SELECT 1)'), /orderBy\(\)/],
  ['orderBy column', () => Posts().filterWhere({}).orderBy('created_at'), /orderBy\(\)/],
  [
    'orderBy qualified column',
    () => Posts().filterWhere({}).orderBy(`${schemaName}.fn_posts.score`),
    /orderBy\(\)/,
  ],
  ['orderBy to-many path', () => Posts().filterWhere({}).orderBy('tags.label'), /orderBy\(\)/],
  ['static orderBy', () => Posts().orderBy('(SELECT 1)'), /orderBy\(\)/],
  ['groupBy expression', () => Posts().filterWhere({}).groupBy('lower(id)'), /groupBy\(\)/],
  ['whereIn expression', () => Posts().filterWhere({}).whereIn('lower(id)', ['p1']), /whereIn/],
  ['contains', () => Posts().orderBy('id').contains(injected, 'a'), /contains\(\)/],
  ['legacy whereIn', () => Posts().orderBy('id').whereIn(injected, ['p1']), /whereIn\(\)/],
  [
    'legacy containsJsonb',
    () => Posts().orderBy('id').containsJsonb(injected, {}),
    /containsJsonb\(\)/,
  ],
  ['legacy hasFields', () => Posts().orderBy('id').hasFields(injected, 'k'), /hasFields\(\)/],
  [
    'whereRelated field',
    () => Posts().filterWhere({}).whereRelated('author', 'display_name', 'Ann'),
    /whereRelated\(\) requires a persisted field/,
  ],
  [
    'whereRelated operator',
    () => Posts().filterWhere({}).whereRelated('author', 'karma', 1, '= 1 OR true OR 1 ='),
    /does not support the operator/,
  ],
  [
    'whereRelated IS with a value other than null or a boolean',
    () => Posts().filterWhere({}).whereRelated('author', 'karma', 3, 'IS'),
    /IS and IS NOT compare with null or a boolean/,
  ],
  [
    'whereRelated unknown relation',
    () => Posts().filterWhere({}).whereRelated('editor', 'id', 'ann'),
    /requires a declared relation/,
  ],
  [
    'orderByRelation unknown relation',
    () => Posts().filterWhere({}).orderByRelation('editor', 'id'),
    /requires a declared relation/,
  ],
  [
    'orderByRelation target column',
    () => Posts().filterWhere({}).orderByRelation('author', 'display_name'),
    /orderByRelation\(\) requires a persisted field/,
  ],
  [
    'orderByRelation junction expression',
    () => Posts().filterWhere({}).orderByRelation('tags', 'x; DROP TABLE fn_posts'),
    /requires a junction column name/,
  ],
];

for (const [name, build, message] of rejected) {
  test(`rejects ${name} without sending SQL`, () => {
    const before = statements.length;
    assert.throws(build, { name: 'TypeError', message });
    assert.equal(statements.length, before);
  });
}

test('aggregate fields must be model fields', async () => {
  const before = statements.length;
  await assert.rejects(Posts().filterWhere({}).average('score + 1'), /average\(\)/);
  await assert.rejects(
    Posts()
      .filterWhere({})
      .groupBy('authorId')
      .aggregateGrouped('SUM', { aggregateField: '(SELECT 1)' }),
    /aggregateGrouped\(\)/
  );
  await assert.rejects(Posts().filterWhere({ id: 'p1' }).increment('score + 1'), /increment\(\)/);
  await assert.rejects(
    Posts().filterWhere({}).groupBy('authorId').aggregateGrouped('COUNT(*) FROM fn_posts; --'),
    /aggregateGrouped\(\) supports COUNT, AVG, SUM, MIN and MAX/
  );
  assert.equal(statements.length, before);
});

test('field names, relation paths and listed operators still work', async () => {
  const ids = (rows: Array<{ id: string }>) => rows.map(row => row.id);

  assert.deepEqual(ids(await Posts().filterWhere({}).orderBy('createdAt', 'DESC')), ['p2', 'p1']);
  assert.deepEqual(ids(await Posts().filterWhere({}).orderBy('author.karma')), ['p2', 'p1']);
  assert.deepEqual(ids(await Posts().orderBy('score', 'DESC')), ['p2', 'p1']);
  assert.deepEqual(ids(await Posts().filterWhere({}).whereRelated('author', 'karma', 3, '>')), [
    'p1',
  ]);
  assert.deepEqual(ids(await Posts().filterWhere({}).whereRelated('author', 'displayName', null)), [
    'p2',
  ]);
  assert.deepEqual(
    ids(await Posts().filterWhere({}).whereRelated('author', 'displayName', 'a%', ' ilike ')),
    ['p1']
  );
  assert.deepEqual(ids(await Posts().filterWhere({}).whereRelated('tags', 'label', 'help')), [
    'p2',
  ]);

  // Through relations order by a junction column, given as a field-style name.
  const byTagging = await Posts()
    .filterWhere({})
    .whereRelated('tags', 'label', 'news')
    .orderByRelation('tags', 'taggedAt', 'DESC');
  assert.deepEqual(ids(byTagging), ['p1', 'p2']);

  const counts = await Posts()
    .filterWhere({})
    .groupBy('authorId')
    .aggregateGrouped('SUM', { aggregateField: 'score' });
  assert.deepEqual(Object.fromEntries(counts), { ann: 3, bob: 7 });
  assert.equal(await Posts().filterWhere({}).average('score'), 5);
  assert.deepEqual(ids(await Posts().filterWhere({}).whereIn('id', ['p1'])), ['p1']);
  assert.deepEqual(ids(await Posts().orderBy('id').contains('urls', 'b')), ['p2']);
  assert.deepEqual(ids(await Posts().filterWhere({ authorId: 'ann', score: undefined })), ['p1']);
});

test('relations without a registered model filter by plain column names', async () => {
  assert.equal(await Posts().filterWhere({}).whereRelated('legacy', 'note', 'kept').count(), 1);
  assert.throws(
    () => Posts().filterWhere({}).whereRelated('legacy', injected, 1),
    /requires a column name/
  );
});

test('get() and getAll() look up ids the manifest does not declare', async () => {
  const Notes = dal.getModel(noteManifest);
  assert.equal((await Notes.get('n1')).body, 'hello');
  assert.equal((await Notes.getAll('n1')).length, 1);
});

test('aggregates keep the joins that relation filters add', async () => {
  const filtered = () => Posts().filterWhere({}).whereRelated('author', 'karma', 3, '>');
  assert.equal(await filtered().average('score'), 3);
  const grouped = await filtered()
    .groupBy('authorId')
    .aggregateGrouped('SUM', { aggregateField: 'score' });
  assert.deepEqual(Object.fromEntries(grouped), { ann: 3 });
});
