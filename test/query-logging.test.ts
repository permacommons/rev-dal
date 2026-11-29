import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, afterEach, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import { referenceModel } from '../src/lib/model-handle.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import { type DalDebugLogger, setDebugLogger } from '../src/lib/runtime.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * Query logging (#57, #58): the verbose `sql` channel receives each
 * successful statement in full, and every statement a builder call sends is
 * prefixed with that call's label and ID.
 */

const actorManifest = {
  tableName: 'ql_actors',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    displayName: types.string().max(64),
  },
  camelToSnake: { displayName: 'display_name' },
} as const satisfies ModelManifest;

const noticeManifest = {
  tableName: 'ql_notices',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    actorId: types.string().uuid(4),
    attempts: types.number().integer(),
    createdAt: types.date(),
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
  ],
} as const satisfies ModelManifest;

defineModel(actorManifest);
defineModel(noticeManifest);

const silentLogger: DalDebugLogger = { db: () => undefined, error: () => undefined };

let dal: DataAccessLayer;
let schemaName: string;
const actorId = randomUUID();
const secret = 'hunter2-secret-value';

type Lines = { db: string[]; sql: string[]; error: string[] };

/** Install a logger that records each channel's messages. */
function record(options: { sql?: boolean | 'disabled' } = { sql: true }): Lines {
  const lines: Lines = { db: [], sql: [], error: [] };
  const logger: DalDebugLogger = {
    db: (message: unknown) => lines.db.push(String(message)),
    error: (message: unknown) => lines.error.push(String(message)),
  };
  if (options.sql) {
    const sql = (message: unknown) => lines.sql.push(String(message));
    logger.sql = options.sql === 'disabled' ? Object.assign(sql, { enabled: false }) : sql;
  }
  setDebugLogger(logger);
  return lines;
}

const prefixOf = (line: string) => /^\[([^\]]+)\] /.exec(line)?.[1];

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_ql_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(
    `CREATE TABLE ${schemaName}.ql_actors (id UUID PRIMARY KEY, display_name VARCHAR(64))`
  );
  await dal.query(`
    CREATE TABLE ${schemaName}.ql_notices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_id UUID NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  dal.schemaNamespace = `${schemaName}.`;
  initializeManifestModels(dal);
  await dal.query(`INSERT INTO ${schemaName}.ql_actors (id, display_name) VALUES ($1, 'actor')`, [
    actorId,
  ]);
  await dal.query(
    `INSERT INTO ${schemaName}.ql_notices (actor_id, created_at)
     SELECT $1, NOW() - n * INTERVAL '1 minute' FROM generate_series(1, 3) AS n`,
    [actorId]
  );
});

afterEach(() => setDebugLogger(silentLogger));

after(async () => {
  setDebugLogger(silentLogger);
  if (!dal) return;
  try {
    await dal.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  } finally {
    await dal.disconnect();
  }
});

const Notices = () => dal.getModel(noticeManifest);

test('the sql channel logs full statement text and parameter types, never values', async () => {
  const lines = record();
  await Notices()
    .filterWhere({ actorId })
    .getJoin({ actor: true })
    .orderBy('createdAt', 'DESC')
    .run();
  await dal.query('SELECT $1::text AS value', [secret]);

  assert.equal(lines.sql.length, 2);
  const [builderLine, directLine] = lines.sql;
  assert.match(builderLine, /with params 1 \(string\):\n/);
  assert.match(builderLine, /LEFT JOIN .*ql_actors.* ORDER BY .*created_at.* DESC$/s);
  assert.match(lines.db[0], /\.\.\.$/, 'the db channel keeps the short line');
  assert.ok(lines.db[0].length < builderLine.length);
  assert.match(directLine, /with params 1 \(string\):\nSELECT \$1::text AS value$/);
  assert.ok(!lines.sql.join('\n').includes(secret), 'parameter values must not be logged');
});

test('the sql channel is skipped when absent or disabled', async () => {
  const disabled = record({ sql: 'disabled' });
  await Notices().filterWhere({}).count();
  assert.deepEqual(disabled.sql, []);
  assert.equal(disabled.db.length, 1);

  const absent = record({ sql: false });
  await Notices().filterWhere({}).count();
  assert.equal(absent.db.length, 1);
});

test('every statement of a builder call carries its label and ID', async () => {
  const lines = record();
  await Notices()
    .filterWhere({ actorId })
    .getJoin({ actor: {} })
    .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 2 });

  // Tie-breaker type check, page query, and batch load of actors.
  assert.equal(lines.db.length, 3);
  const prefixes = new Set(lines.db.map(prefixOf));
  assert.equal(prefixes.size, 1);
  const [prefix] = prefixes;
  assert.match(String(prefix), /^ql_notices\.chronologicalFeed #[0-9a-z]+$/);
  assert.deepEqual(new Set(lines.sql.map(prefixOf)), prefixes);
});

test('concurrent calls get distinct IDs, and direct dal.query() calls are unlabeled', async () => {
  const lines = record({ sql: false });
  await Promise.all([
    Notices().filterWhere({}).getJoin({ actor: {} }).run(),
    Notices().filterWhere({}).getJoin({ actor: {} }).run(),
    dal.query('SELECT 1'),
  ]);

  const labeled = lines.db.filter(line => prefixOf(line));
  assert.equal(labeled.length, 4);
  const counts = new Map<string, number>();
  for (const line of labeled) {
    const prefix = String(prefixOf(line));
    assert.match(prefix, /^ql_notices\.run #/);
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  assert.deepEqual([...counts.values()], [2, 2]);
  assert.deepEqual(
    lines.db
      .filter(line => !prefixOf(line) && line.startsWith('Query'))
      .map(line => line.replace(/ in \d+ms/, '')),
    ['Query executed: SELECT 1...']
  );
});

test('labels name the method the caller used', async () => {
  const lines = record({ sql: false });
  await Notices().filterWhere({}).select('id').first();
  await Notices()
    .filterWhere({})
    .selectRelated({ fields: ['id'], relations: { actor: { fields: ['displayName'] } } });
  await Notices().filterWhere({ actorId }).decrement('attempts');
  await Notices().filterWhere({ actorId }).update({ attempts: 0 });
  await Notices().filterWhere({}).deleteById(randomUUID());
  await Notices().filterWhere({});

  assert.deepEqual(
    lines.db.map(line => String(prefixOf(line)).replace(/ #.*/, '')),
    [
      'ql_notices.select',
      'ql_notices.selectRelated',
      'ql_notices.decrement',
      'ql_notices.update',
      'ql_notices.deleteById',
      'ql_notices.run',
    ]
  );
});

test('error lines carry the label and ID of the failing call', async () => {
  const lines = record();
  await dal.query(`ALTER TABLE ${schemaName}.ql_notices RENAME COLUMN attempts TO tries`);
  try {
    await assert.rejects(Notices().filterWhere({}).average('attempts'));
  } finally {
    await dal.query(`ALTER TABLE ${schemaName}.ql_notices RENAME COLUMN tries TO attempts`);
  }

  const failing = lines.error.filter(line => line.includes('Query'));
  assert.equal(failing.length, 3);
  const prefixes = new Set(failing.map(prefixOf));
  assert.equal(prefixes.size, 1);
  assert.match(String([...prefixes][0]), /^ql_notices\.average #/);
});
