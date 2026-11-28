import assert from 'node:assert/strict';
import test from 'node:test';
import types from '../src/lib/type.js';
import { createPostgresFixture } from './helpers/postgres-fixture.js';

for (const mapping of ['code_value', 'LegacyCode', '"QuotedCode"', '"code.value"', 'ÄCode']) {
  for (const operation of [
    'read',
    'projection',
    'related projection',
    'inline hydration',
    'save',
    'batch',
    'correlated literals',
    'correlated fields',
    'filtered update',
    'counter',
  ]) {
    test(`column contracts: ${mapping}, ${operation}`, async () => {
      const fixture = await createPostgresFixture({
        schemaPrefix: 'rev_dal_column_contract',
        tableDefs: [
          {
            name: 'parents',
            create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, ${mapping} text)`,
          },
          {
            name: 'children',
            create: table =>
              `CREATE TABLE ${table} (id text PRIMARY KEY, parent_id text, ${mapping} text, LegacyCount integer)`,
          },
        ],
        modelDefs: [
          {
            name: 'parents',
            hasRevisions: false,
            schema: { id: types.string(), code: types.string() },
            camelToSnake: { code: mapping },
            options: {
              relations: [
                {
                  name: 'children',
                  targetTable: 'children',
                  sourceColumn: 'id',
                  targetColumn: 'parent_id',
                  cardinality: 'many',
                },
              ],
            },
          },
          {
            name: 'children',
            hasRevisions: false,
            schema: {
              id: types.string(),
              parentId: types.string(),
              code: types.string().default('default code'),
              count: types.number(),
            },
            camelToSnake: { parentId: 'parent_id', code: mapping, count: 'LegacyCount' },
          },
        ],
      });
      try {
        const parent = fixture.models.parents;
        const child = fixture.models.children;
        await fixture.dal.query(`INSERT INTO ${parent.tableName} VALUES ('p', 'keep')`);
        await fixture.dal.query(
          `INSERT INTO ${child.tableName} VALUES ('keep', 'p', 'keep', 1), ('drop', 'p', 'drop', 1)`
        );
        if (operation === 'read') {
          assert.deepEqual(
            (await child.filterWhere({ code: 'keep' })).map(row => row.id),
            ['keep']
          );
        } else if (operation === 'projection') {
          assert.deepEqual(await child.filterWhere({ code: 'keep' }).select('code'), [
            { code: 'keep' },
          ]);
        } else if (operation === 'related projection' || operation === 'inline hydration') {
          parent.defineRelation('selected', {
            targetTable: 'children',
            sourceKey: 'code',
            targetColumn: 'id',
            cardinality: 'one',
          });
          if (operation === 'inline hydration') {
            const rows = await parent.filterWhere({}).getJoin({ selected: true });
            assert.equal(rows[0].selected.code, 'keep');
            assert.equal(rows[0].selected.getValue('code'), 'keep');
            return;
          }
          assert.deepEqual(
            await parent
              .filterWhere({})
              .selectRelated({ fields: ['code'], relations: { selected: { fields: ['code'] } } }),
            [{ code: 'keep', selected: { code: 'keep' } }]
          );
        } else if (operation === 'save') {
          const row = new child({ id: 'saved', parentId: 'p', code: 'initial', count: 1 });
          await row.save();
          row.setValue('code', 'saved');
          await row.save();
          assert.deepEqual(await child.filterWhere({ id: 'saved' }).select('code'), [
            { code: 'saved' },
          ]);
        } else if (operation === 'batch') {
          for (const operator of [false, true]) {
            const rows = await parent.filterWhere({}).getJoin({
              children: {
                _apply(qb) {
                  return qb.filterWhere({ code: operator ? qb.ops.neq('drop') : 'keep' });
                },
              },
            });
            assert.deepEqual(
              rows[0].children.map(row => row.id),
              ['keep']
            );
          }
        } else if (operation === 'correlated literals') {
          for (const operator of [false, true]) {
            assert.deepEqual(
              await parent
                .filterWhere({})
                .whereExists(child, {
                  correlate: [['parentId', '=', 'id']],
                  filterWhere: { code: operator ? child.ops.neq('drop') : 'keep' },
                })
                .select('id'),
              [{ id: 'p' }]
            );
          }
        } else if (operation === 'correlated fields') {
          assert.deepEqual(
            await parent
              .filterWhere({})
              .whereExists(child, {
                correlate: [
                  ['parentId', '=', 'id'],
                  ['code', '=', 'code'],
                ],
              })
              .select('id'),
            [{ id: 'p' }]
          );
        } else if (operation === 'filtered update') {
          assert.deepEqual(
            await child
              .filterWhere({ id: 'keep' })
              .update({ code: 'changed' }, { returning: ['code'] }),
            { rowCount: 1, rows: [{ code: 'changed' }] }
          );
          assert.deepEqual(await child.filterWhere({ id: 'keep' }).select('code'), [
            { code: 'changed' },
          ]);
        } else {
          await child.filterWhere({ id: 'keep' }).increment('count');
          assert.deepEqual(await child.filterWhere({ id: 'keep' }).select('count'), [{ count: 2 }]);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }
}

for (const mapping of ['code_value', 'LegacyCode']) {
  test(`conflict writes preserve exact mapped identifiers: ${mapping}`, async () => {
    const fixture = await createPostgresFixture({
      schemaPrefix: 'rev_dal_exact_column',
      tableDefs: [
        {
          name: 'records',
          create: table => `CREATE TABLE ${table} (id text PRIMARY KEY, "${mapping}" text)`,
        },
      ],
      modelDefs: [
        {
          name: 'records',
          hasRevisions: false,
          schema: { id: types.string(), code: types.string() },
          camelToSnake: { code: mapping },
        },
      ],
    });
    try {
      const model = fixture.models.records;
      await model.insertIfAbsent({ id: 'r', code: 'initial' }, { conflictFields: ['id'] });
      await model.upsert(
        { id: 'r', code: 'updated' },
        { conflictFields: ['id'], updateFields: ['code'] }
      );
      assert.deepEqual(
        (await fixture.dal.query(`SELECT "${mapping}" AS code FROM ${model.tableName}`)).rows,
        [{ code: 'updated' }]
      );
    } finally {
      await fixture.cleanup();
    }
  });
}

test('batch field resolution preserves unmapped persisted columns', async () => {
  const fixture = await createPostgresFixture({
    schemaPrefix: 'rev_dal_batch_unmapped',
    tableDefs: [
      { name: 'parents', create: table => `CREATE TABLE ${table} (id text PRIMARY KEY)` },
      {
        name: 'children',
        create: table => `CREATE TABLE ${table} (
          id text PRIMARY KEY, parent_id text, legacyCode text, legacy_code text
        )`,
      },
    ],
    modelDefs: [
      { name: 'parents', hasRevisions: false, schema: { id: types.string() } },
      {
        name: 'children',
        hasRevisions: false,
        schema: { id: types.string(), legacyCode: types.string() },
      },
    ],
  });
  try {
    const parent = fixture.models.parents;
    parent.defineRelation('children', {
      targetTable: 'children',
      targetColumn: 'parent_id',
      cardinality: 'many',
    });
    await fixture.dal.query(`INSERT INTO ${parent.tableName} VALUES ('parent')`);
    await fixture.dal.query(`INSERT INTO ${fixture.models.children.tableName} VALUES
      ('keep', 'parent', 'a', 'z'),
      ('drop', 'parent', 'z', 'a')`);

    const load = async (apply: unknown) => {
      const [row] = await parent.filterWhere({}).getJoin({ children: { _apply: apply } });
      return row.children;
    };
    for (const operator of [false, true]) {
      const rows = await load((qb: any) =>
        qb.filterWhere({ legacyCode: operator ? qb.ops.neq('z') : 'a' })
      );
      assert.deepEqual(
        rows.map(row => row.id),
        ['keep']
      );
    }
    const ordered = await load((qb: any) => qb.asc('legacyCode').without('legacyCode'));
    assert.deepEqual(
      ordered.map(row => row.id),
      ['keep', 'drop']
    );
    assert.ok(ordered.every(row => !Object.hasOwn(row._data, 'legacycode')));
    const fallback = await load((qb: any) => qb.filterWhere({ parentId: 'parent' }));
    assert.equal(fallback.length, 2);
  } finally {
    await fixture.cleanup();
  }
});
