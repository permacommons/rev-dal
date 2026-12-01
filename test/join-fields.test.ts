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
 * getJoin({ relation: { fields } }) loads only the named target fields, plus
 * the key the relation joins on, as plain read-only rows (#53).
 */

const actorManifest = {
  tableName: 'jf_actors',
  hasRevisions: true as const,
  schema: {
    id: types.string(),
    displayName: types.string(),
    bio: types.string(),
    email: types.string().sensitive(),
  },
  camelToSnake: { displayName: 'display_name' },
} as const satisfies ModelManifest;

const noticeManifest = {
  tableName: 'jf_notices',
  hasRevisions: false as const,
  schema: {
    id: types.string(),
    actorId: types.string(),
    createdAt: types.date().notNull(),
  },
  camelToSnake: { actorId: 'actor_id', createdAt: 'created_at' },
  relations: [
    {
      name: 'actor',
      target: () => referenceModel(actorManifest),
      sourceKey: 'actorId',
      targetKey: 'id',
      cardinality: 'one',
    },
    {
      name: 'actorByEmail',
      target: () => referenceModel(actorManifest),
      sourceKey: 'actorId',
      targetKey: 'email',
      cardinality: 'one',
    },
    {
      name: 'replies',
      target: () => referenceModel(replyManifest),
      sourceKey: 'id',
      targetKey: 'noticeId',
      cardinality: 'many',
    },
  ],
} as const satisfies ModelManifest;

const replyManifest = {
  tableName: 'jf_replies',
  hasRevisions: false as const,
  schema: { id: types.string(), noticeId: types.string(), body: types.string() },
  camelToSnake: { noticeId: 'notice_id' },
} as const satisfies ModelManifest;

defineModel(actorManifest);
defineModel(noticeManifest);
defineModel(replyManifest);

let dal: DataAccessLayer;
let schemaName: string;
const statements: string[] = [];

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_jf_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.jf_actors (
      id TEXT PRIMARY KEY, display_name TEXT, bio TEXT, email TEXT,
      _rev_id TEXT, _rev_user TEXT, _rev_date TIMESTAMPTZ, _rev_tags TEXT[],
      _old_rev_of TEXT, _rev_deleted BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE ${schemaName}.jf_notices (
      id TEXT PRIMARY KEY, actor_id TEXT, created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE ${schemaName}.jf_replies (id TEXT PRIMARY KEY, notice_id TEXT, body TEXT);
    INSERT INTO ${schemaName}.jf_actors (id, display_name, bio, email) VALUES
      ('ann', 'Ann', 'long bio', 'ann@example.org');
    INSERT INTO ${schemaName}.jf_actors (id, display_name, _old_rev_of) VALUES
      ('ann-old', 'Old Ann', 'ann');
    INSERT INTO ${schemaName}.jf_notices VALUES
      ('n1', 'ann', '2026-01-01'), ('n2', 'nobody', '2026-01-02'), ('n3', 'ann', '2026-01-03');
    INSERT INTO ${schemaName}.jf_replies VALUES
      ('r1', 'n1', 'first'), ('r2', 'n1', 'second'), ('r3', 'n3', 'third');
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

const Notices = () => dal.getModel(noticeManifest);

test('fields load plain rows with the requested fields and the key', async () => {
  const before = statements.length;
  const notices = await Notices()
    .filterWhere({})
    .getJoin({ actor: { fields: ['displayName'] }, replies: { fields: ['body'] } })
    .orderBy('id');

  assert.deepEqual(notices[0].actor, { id: 'ann', displayName: 'Ann' });
  assert.ok(Object.isFrozen(notices[0].actor));
  assert.equal(notices[1].actor, null);
  assert.deepEqual(
    notices[0].replies
      .map(reply => ({ ...reply }))
      .sort((a, b) => a.body.localeCompare(String(b.body))),
    [
      { noticeId: 'n1', body: 'first' },
      { noticeId: 'n1', body: 'second' },
    ]
  );
  assert.deepEqual(notices[1].replies, []);

  const actorQuery = statements.slice(before).find(sql => sql.includes('jf_actors'));
  assert.ok(actorQuery);
  assert.doesNotMatch(actorQuery, /\bbio\b|\bemail\b/, 'only requested columns are selected');
  assert.match(actorQuery, /_old_rev_of IS NULL/, 'revision guards still apply');
});

test('fields compose with _apply filters and limits', async () => {
  const [notice] = await Notices()
    .filterWhere({ id: 'n1' })
    .getJoin({
      replies: {
        fields: ['body'],
        _apply: builder => builder.filterWhere({ body: 'second' }).limit(1),
      },
    });
  assert.deepEqual(
    notice.replies.map(reply => reply.body),
    ['second']
  );
});

test('inline and batch joins give an unmatched to-one relation the same null', async () => {
  const inline = await Notices().filterWhere({ id: 'n2' }).getJoin({ actor: true });
  const batch = await Notices().filterWhere({ id: 'n2' }).getJoin({ actor: {} });
  assert.equal(inline[0].actor, null);
  assert.equal(batch[0].actor, null);
});

test('feeds keep their cursors with projected relations', async () => {
  const page = await Notices()
    .filterWhere({})
    .getJoin({ actor: { fields: ['displayName'] } })
    .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 2 });
  assert.deepEqual(
    page.rows.map(row => [row.id, row.actor?.displayName ?? null]),
    [
      ['n3', 'Ann'],
      ['n2', null],
    ]
  );
  assert.ok(page.nextCursor);
});

test('invalid fields are rejected when getJoin() is called', () => {
  const query = () => Notices().filterWhere({ id: 'none' }) as any;
  const before = statements.length;
  assert.throws(() => query().getJoin({ actor: { fields: [] } }), /at least one field/);
  assert.throws(
    () => query().getJoin({ actor: { fields: ['display_name'] } }),
    /persisted or expression fields/
  );
  assert.throws(() => query().getJoin({ actor: { fields: ['email'] } }), /sensitive fields/);
  assert.equal(statements.length, before);
});

test('fields cannot be combined with without()', async () => {
  await assert.rejects(
    Notices()
      .filterWhere({})
      .getJoin({ actor: { fields: ['displayName'], _apply: builder => builder.without('bio') } })
      .run(),
    /cannot be combined with without/
  );
});

test('a later inline join on the relation keeps its projection', async () => {
  const [notice] = await Notices()
    .filterWhere({ id: 'n1' })
    .getJoin({ actor: { fields: ['displayName'] } })
    .orderBy('actor.displayName');
  assert.deepEqual({ ...(notice.actor as object) }, { id: 'ann', displayName: 'Ann' });
  assert.ok(Object.isFrozen(notice.actor));
});

test('fields are fixed when getJoin() is called and never return a sensitive key', async () => {
  const fields: string[] = ['displayName'];
  const query = Notices()
    .filterWhere({ id: 'n1' })
    .getJoin({ actor: { fields: fields as ['displayName'] } });
  fields.push('email');
  const [notice] = await query;
  assert.deepEqual({ ...(notice.actor as object) }, { id: 'ann', displayName: 'Ann' });

  assert.throws(
    () =>
      Notices()
        .filterWhere({})
        .getJoin({ actorByEmail: { fields: ['displayName'] } }),
    /joins on the sensitive field/
  );
});

test('a relation cannot be loaded both as instances and as projected rows', () => {
  assert.throws(
    () =>
      Notices()
        .filterWhere({})
        .getJoin({ actor: true })
        .getJoin({ actor: { fields: ['displayName'] } }),
    /already joined/
  );
});
