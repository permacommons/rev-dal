import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { defineModel, initializeManifestModels } from '../src/lib/create-model.js';
import DataAccessLayer from '../src/lib/data-access-layer.js';
import { ValidationError } from '../src/lib/errors.js';
import type { ModelManifest } from '../src/lib/model-manifest.js';
import types from '../src/lib/type.js';
import { resolveTestConfig } from './helpers/postgres-fixture.js';

/**
 * Fields declared with notNull() (#61) may be omitted on create, so a
 * default() or a database default fills them, but they never accept null.
 */

const jobManifest = {
  tableName: 'nn_jobs',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    title: types.string().required(),
    availableAt: types
      .date()
      .notNull()
      .default(() => new Date('2026-01-01T00:00:00Z')),
    createdAt: types.date().notNull(),
    note: types.string(),
  },
  camelToSnake: { availableAt: 'available_at', createdAt: 'created_at' },
} as const satisfies ModelManifest;

defineModel(jobManifest);

let dal: DataAccessLayer;
let schemaName: string;

before(async () => {
  dal = new DataAccessLayer(resolveTestConfig());
  await dal.connect();
  schemaName = `rev_dal_nn_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await dal.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  await dal.query(`CREATE SCHEMA ${schemaName}`);
  await dal.query(`
    CREATE TABLE ${schemaName}.nn_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title TEXT NOT NULL,
      available_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      note TEXT
    )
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

const Jobs = () => dal.getModel(jobManifest);

test('omitted not-null fields are filled by defaults and returned on create', async () => {
  const job = await Jobs().create({ title: 'digest' });
  assert.match(job.id, /^[0-9a-f-]{36}$/);
  assert.equal(job.availableAt.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.ok(job.createdAt instanceof Date);
  assert.equal(job.note, null);
});

test('not-null fields reject null on create and save', async () => {
  await assert.rejects(
    Jobs().create({ title: 'digest', createdAt: null as never }),
    (error: unknown) =>
      error instanceof ValidationError && /createdAt cannot be null/.test(error.message)
  );

  const job = await Jobs().create({ title: 'digest' });
  (job as { availableAt: Date | null }).availableAt = null;
  await assert.rejects(job.save(), /availableAt cannot be null/);

  job.note = null;
  (job as { availableAt: Date | null }).availableAt = new Date();
  await job.save();
  assert.equal((await Jobs().get(job.id)).note, null);
});
