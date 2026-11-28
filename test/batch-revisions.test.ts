import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import type { JsonObject } from '../src/lib/model-types.js';
import type { JoinApplyBuilder } from '../src/lib/query-builder.js';
import revision from '../src/lib/revision.js';
import types from '../src/lib/type.js';
import { createPostgresFixture } from './helpers/postgres-fixture.js';

test('batch revision limits follow age filters and correlated exclusions for each author', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_batch_history',
    tableDefs: [
      { name: 'authors', create: table => `CREATE TABLE ${table} (id UUID PRIMARY KEY)` },
      {
        name: 'edits',
        create: table => `CREATE TABLE ${table} (
          id UUID PRIMARY KEY, edit_number int NOT NULL, kind text NOT NULL,
          restored_before timestamptz, _rev_user uuid NOT NULL, _rev_date timestamptz NOT NULL,
          _rev_id uuid NOT NULL, _old_rev_of uuid, _rev_deleted boolean, _rev_tags text[]
        )`,
        indexes: [
          table => `CREATE INDEX edits_author_date ON ${table} (_rev_user, _rev_date)`,
          table =>
            `CREATE INDEX edits_document_date ON ${table} ((COALESCE(_old_rev_of, id)), _rev_date)`,
        ],
      },
    ],
    modelDefs: [
      {
        name: 'authors',
        hasRevisions: false,
        schema: { id: types.string() },
        options: {
          relations: [
            {
              name: 'edits',
              targetTable: 'edits',
              sourceColumn: 'id',
              targetColumn: '_rev_user',
              cardinality: 'many',
              hasRevisions: true,
            },
          ],
        },
      },
      {
        name: 'edits',
        hasRevisions: true,
        schema: {
          id: types.string(),
          editNumber: types.number(),
          kind: types.string(),
          restoredBefore: types.date(),
          ...revision.getSchema(),
        },
        camelToSnake: { editNumber: 'edit_number', restoredBefore: 'restored_before' },
      },
    ],
  });
  try {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const Authors = fixture.models.authors;
    const Edits = fixture.models.edits;
    const start = "TIMESTAMPTZ '2024-01-01 00:00:00Z'";
    const revert = "revert 'review'";
    await fixture.dal.query(`INSERT INTO ${Authors.tableName} SELECT unnest($1::uuid[])`, [
      [a, b, c],
    ]);
    await fixture.dal.query(
      `INSERT INTO ${Edits.tableName}
       (id, edit_number, kind, _rev_user, _rev_date, _rev_id, _old_rev_of, _rev_deleted)
       SELECT CASE WHEN author = $1 AND n = 253 THEN md5(author::text || ':' || n)::uuid
                   ELSE gen_random_uuid() END,
              n, 'edit', author, ${start} + n * interval '1 second', gen_random_uuid(),
              CASE WHEN author = $1 AND n = 253 THEN NULL ELSE md5(author::text || ':' || n)::uuid END,
              author = $1 AND n = 251
       FROM unnest($2::uuid[]) AS author CROSS JOIN generate_series(1, 12000) AS n`,
      [a, [a, b]]
    );
    await fixture.dal.query(
      `INSERT INTO ${Edits.tableName}
       (id, edit_number, kind, restored_before, _rev_user, _rev_date, _rev_id,
        _old_rev_of, _rev_deleted)
       SELECT gen_random_uuid(), n, $1, ${start}, $2, ${start} + interval '1 day',
              gen_random_uuid(), md5($3::uuid::text || ':' || n)::uuid, false
       FROM generate_series(1, 250) AS n`,
      [revert, c, a]
    );
    await fixture.dal.query(
      `INSERT INTO ${Edits.tableName}
       (id, edit_number, kind, _rev_user, _rev_date, _rev_id, _rev_deleted)
       VALUES (gen_random_uuid(), 1, 'edit', $1, ${start} + interval '2 days', gen_random_uuid(), false)`,
      [c]
    );
    await fixture.dal.query(`ANALYZE ${Edits.tableName}`);

    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = fixture.dal.query.bind(fixture.dal);
    fixture.dal.query = (sql, params, client) => {
      calls.push({ sql, params });
      return query(sql, params, client);
    };
    const cutoff = new Date('2024-01-01T01:00:00Z');
    const authors = await Authors.filterWhere({}).getJoin({
      edits: {
        _apply(qb: JoinApplyBuilder) {
          const document = { coalesce: ['_oldRevOf', 'id'] } as const;
          return qb
            .includeStale()
            .filterWhere({ kind: 'edit' })
            .revisionData({ _revDate: qb.ops.lte(cutoff) })
            .whereExists(Edits, {
              not: true,
              includeStale: true,
              filterWhere: { kind: revert },
              correlate: [
                [document, '=', document],
                ['_revDate', '>', '_revDate'],
                ['restoredBefore', '<', '_revDate'],
              ],
            })
            .asc('_revDate')
            .limit(5, { strategy: 'lateral' });
        },
      },
    });
    const numbers = (author: string) =>
      (authors.find(row => row.id === author)?.edits as JsonObject[]).map(row => row.editNumber);
    assert.deepEqual(numbers(a), [252, 253, 254, 255, 256]);
    assert.deepEqual(numbers(b), [1, 2, 3, 4, 5]);
    assert.deepEqual(numbers(c), []);
    assert.equal(calls.length, 2);
    const [{ sql, params }] = calls.slice(1);
    assert.match(sql, /CROSS JOIN LATERAL/);
    assert.match(sql, /NOT EXISTS/);
    assert.ok(!sql.includes(revert));
    assert.ok(params?.includes(revert));
    assert.ok(params?.includes(cutoff));

    const plan = await query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
    const explain = plan.rows.map(row => row['QUERY PLAN']).join('\n');
    assert.match(explain, /Limit .*rows=\d+ loops=3/);
    assert.match(explain, /Index Scan using edits_author_date/);
    assert.match(explain, /Index Scan using edits_document_date/);
    if (process.env.REV_DAL_PRINT_BATCH_PLAN) process.stdout.write(`${explain}\n`);

    const recent = await Authors.filterWhere({ id: c })
      .whereExists(Edits, {
        correlate: [['_revUser', '=', 'id']],
        filterWhere: { kind: 'edit' },
      })
      .and({ id: c })
      .select('id')
      .first();
    assert.deepEqual(recent, { id: c });
  } finally {
    await fixture.cleanup();
  }
});
