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
 * Expression fields (#64): named SQL expressions declared in a manifest and
 * evaluated by PostgreSQL wherever a query names them.
 */

const authorManifest = {
  tableName: 'ex_authors',
  hasRevisions: true as const,
  schema: {
    id: types.string(),
    username: types.string(),
    email: types.string().sensitive(),
    properties: types.object(),
  },
  expressions: {
    usernameLength: types.expression<number>(({ sql, col }) => sql`length(${col('username')})`),
    wikidataId: types.expression<string | null>(
      ({ sql, col }) => sql`${col('properties')}->>'wikidata'`
    ),
    emailDomain: types.expression<string>(
      ({ sql, col }) => sql`split_part(${col('email')}, '@', 2)`
    ),
  },
} as const satisfies ModelManifest;

const postManifest = {
  tableName: 'ex_posts',
  hasRevisions: false as const,
  schema: { id: types.string(), authorId: types.string(), title: types.string() },
  camelToSnake: { authorId: 'author_id' },
  relations: [
    {
      name: 'author',
      target: () => referenceModel(authorManifest),
      sourceKey: 'authorId',
      cardinality: 'one',
    },
  ],
  expressions: {
    titleWords: types.expression<number>(
      ({ sql, col }) => sql`array_length(regexp_split_to_array(${col('title')}, '\\s+'), 1)`
    ),
  },
} as const satisfies ModelManifest;

defineModel(authorManifest);
defineModel(postManifest);

let dal: DataAccessLayer;
let schemaName: string;

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_ex_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.ex_authors (
      id TEXT PRIMARY KEY, username TEXT, email TEXT, properties JSONB,
      _rev_id TEXT, _rev_user TEXT, _rev_date TIMESTAMPTZ, _rev_tags TEXT[],
      _old_rev_of TEXT, _rev_deleted BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE ${schemaName}.ex_posts (id TEXT PRIMARY KEY, author_id TEXT, title TEXT);
    INSERT INTO ${schemaName}.ex_authors (id, username, email, properties) VALUES
      ('a', 'ann', 'ann@example.org', '{"wikidata": "Q1"}'),
      ('b', 'bartholomew', 'bart@example.com', '{}'),
      ('c', 'cy', 'cy@example.org', '{"wikidata": "Q3"}');
    INSERT INTO ${schemaName}.ex_authors (id, username, properties, _old_rev_of) VALUES
      ('a-old', 'annabel', '{"wikidata": "Q9"}', 'a');
    INSERT INTO ${schemaName}.ex_posts VALUES
      ('p1', 'a', 'one two three'), ('p2', 'b', 'four'), ('p3', 'c', 'five six');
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

const Authors = () => dal.getModel(authorManifest);
const Posts = () => dal.getModel(postManifest);
const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map(row => row.id);

test('expressions filter, order and project with revision guards applied', async () => {
  const { gt, in: inOp } = Authors().ops;
  assert.deepEqual(
    ids(
      await Authors()
        .filterWhere({ usernameLength: gt(2) })
        .orderBy('id')
    ),
    ['a', 'b']
  );
  assert.deepEqual(ids(await Authors().filterWhere({ wikidataId: null })), ['b']);
  assert.deepEqual(
    ids(await Authors().filterWhere({ wikidataId: inOp(['Q1', 'Q9']) })),
    ['a'],
    'archived revisions stay excluded'
  );
  assert.deepEqual(
    ids(await Authors().filterWhere({}).orderBy('usernameLength', 'DESC').orderBy('id')),
    ['b', 'a', 'c']
  );
  assert.deepEqual(
    await Authors().filterWhere({}).orderBy('id').select('id', 'usernameLength', 'wikidataId'),
    [
      { id: 'a', usernameLength: 3, wikidataId: 'Q1' },
      { id: 'b', usernameLength: 11, wikidataId: null },
      { id: 'c', usernameLength: 2, wikidataId: 'Q3' },
    ]
  );
});

test('expressions group, aggregate and select distinct rows', async () => {
  const counts = await Authors().filterWhere({}).groupBy('wikidataId').aggregateGrouped('COUNT');
  assert.equal(counts.get('Q1'), 1);
  assert.equal(await Authors().filterWhere({}).average('usernameLength'), 16 / 3);
  const longest = await Authors()
    .filterWhere({})
    .includeSensitive(['emailDomain'])
    .groupBy('emailDomain')
    .aggregateGrouped('MAX', { aggregateField: 'usernameLength' });
  assert.equal(longest.get('example.org'), 3);
  assert.deepEqual(
    await Authors()
      .filterWhere({})
      .includeSensitive(['emailDomain'])
      .distinctOn('emailDomain')
      .orderBy('emailDomain')
      .orderBy('id')
      .select('emailDomain'),
    [{ emailDomain: 'example.com' }, { emailDomain: 'example.org' }]
  );
});

test('expressions work through relations', async () => {
  assert.deepEqual(
    ids(
      await Posts().filterWhere({}).whereRelated('author', 'usernameLength', 2, '>').orderBy('id')
    ),
    ['p1', 'p2']
  );
  assert.deepEqual(ids(await Posts().filterWhere({}).orderBy('author.usernameLength')), [
    'p3',
    'p1',
    'p2',
  ]);
  assert.deepEqual(
    await Posts()
      .filterWhere({})
      .orderBy('id')
      .selectRelated({
        fields: ['id', 'titleWords'],
        relations: { author: { fields: ['wikidataId'] } },
      }),
    [
      { id: 'p1', titleWords: 3, author: { wikidataId: 'Q1' } },
      { id: 'p2', titleWords: 1, author: { wikidataId: null } },
      { id: 'p3', titleWords: 2, author: { wikidataId: 'Q3' } },
    ]
  );
  const [post] = await Posts()
    .filterWhere({ id: 'p1' })
    .getJoin({ author: { fields: ['usernameLength'] } });
  assert.deepEqual(
    { ...(post as unknown as { author: object }).author },
    { id: 'a', usernameLength: 3 }
  );
});

test('expressions are not loaded by default and are read-only', async () => {
  const author = await Authors().get('a');
  assert.equal((author as unknown as Record<string, unknown>).usernameLength, undefined);
  await assert.rejects(
    Posts()
      .filterWhere({ id: 'p1' })
      .update({ titleWords: 4 } as never),
    /persisted model field/
  );
  await assert.rejects(
    Posts()
      .filterWhere({ id: 'p1' })
      .increment('titleWords' as never),
    /persisted model field/
  );
  await assert.rejects(
    Posts().create({ id: 'p9', authorId: 'a', title: 'x', titleWords: 4 } as never),
    /titleWords/
  );
  const created = await dal.query(`SELECT 1 FROM ${schemaName}.ex_posts WHERE id = 'p9'`);
  assert.equal(created.rowCount, 0);
});

test('sensitive expressions require includeSensitive', () => {
  assert.throws(
    () => Authors().filterWhere({}).select('emailDomain'),
    /requires includeSensitive\('emailDomain'\)/
  );
  assert.throws(
    () =>
      Posts()
        .filterWhere({})
        .selectRelated({ fields: ['id'], relations: { author: { fields: ['emailDomain'] } } }),
    /includeSensitive/
  );
  assert.throws(
    () =>
      Posts()
        .filterWhere({})
        .getJoin({ author: { fields: ['emailDomain'] } }),
    /sensitive/
  );
  // A string is not a list: 'emailDomain' must not authorize 'email'.
  assert.throws(
    () =>
      Posts()
        .filterWhere({})
        .selectRelated({
          fields: ['id'],
          relations: { author: { fields: ['email'], includeSensitive: 'emailDomain' as never } },
        }),
    /includeSensitive must be an array of field names/
  );
});

test('the statement shows each expression qualified by its table', async () => {
  const { text } = await Posts().filterWhere({}).orderBy('author.usernameLength').toSQL();
  assert.match(text, /ORDER BY \(length\([^)]*\."username"\)\) ASC/);
});

test('declarations are checked when the model initializes', () => {
  const declare = (expressions: Record<string, unknown>) => () => {
    const model = dal.getModel(postManifest) as unknown as {
      defineExpression(name: string, declaration: unknown): void;
    };
    for (const [name, declaration] of Object.entries(expressions)) {
      model.defineExpression(name, declaration);
    }
  };
  assert.throws(
    declare({ x: types.expression(({ sql, col }) => sql`length(${col('missing')})`) }),
    /references 'missing', which is not a persisted field/
  );
  assert.throws(
    declare({ x: types.expression(({ sql }) => sql`title = $1`) }),
    /cannot contain parameter placeholders/
  );
  assert.throws(
    declare({ x: types.expression(({ sql }) => sql`length(${'title' as never})`) }),
    /may only interpolate col\(\) references/
  );
  assert.throws(
    declare({ title: types.expression(({ sql, col }) => sql`${col('id')}`) }),
    /clashes with a field or relation/
  );
  // Sensitivity is derived from col(), so columns named directly are rejected.
  assert.throws(
    declare({ x: types.expression(({ sql }) => sql`upper(title)`) }),
    /references 'title' directly; use col\('title'\)/
  );
  assert.throws(
    declare({ x: types.expression(({ sql }) => sql`upper(ex_posts."author_id")`) }),
    /references 'author_id' directly/
  );
  // Names inside string literals and function names are not column references.
  declare({
    labeled: types.expression(({ sql, col }) => sql`${col('id')} || ' title' || upper('x')`),
  })();
});

test('aggregates return sensitive values only with includeSensitive', async () => {
  await assert.rejects(
    Authors().filterWhere({}).groupBy('emailDomain').aggregateGrouped('COUNT'),
    /requires includeSensitive\('emailDomain'\)/
  );
  await assert.rejects(
    Authors().filterWhere({}).groupBy('email').aggregateGrouped('COUNT'),
    /requires includeSensitive\('email'\)/
  );
  await assert.rejects(
    Authors().filterWhere({}).groupBy('id').aggregateGrouped('MAX', { aggregateField: 'email' }),
    /requires includeSensitive\('email'\)/
  );
  const counts = await Authors()
    .filterWhere({})
    .includeSensitive(['email'])
    .groupBy('email')
    .aggregateGrouped('COUNT');
  assert.equal(counts.get('ann@example.org'), 1);
  // Filtering and ordering by a sensitive field remain allowed.
  assert.equal(await Authors().filterWhere({ emailDomain: 'example.com' }).count(), 1);
});
