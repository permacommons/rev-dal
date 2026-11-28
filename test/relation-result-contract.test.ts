import assert from 'node:assert/strict';
import test from 'node:test';
import types from '../src/lib/type.js';
import { createPostgresFixture } from './helpers/postgres-fixture.js';

for (const operation of [
  'inline',
  'inline multibyte',
  'batch',
  'window',
  'lateral',
  'loader',
  'through loader',
  'unregistered batch',
  'long through batch',
]) {
  test(`relation result metadata preserves persisted fields: ${operation}`, async () => {
    const relationName = 'longRelation'.repeat(8);
    const column = operation === 'inline multibyte' ? '項'.repeat(21) : 'p'.repeat(63);
    const fixture = await createPostgresFixture({
      schemaPrefix: 'rev_dal_relation_results',
      tableDefs: [
        {
          name: 'parents',
          create: table =>
            `CREATE TABLE ${table} (id text PRIMARY KEY, "child.id" text, __REV_DAL_R0 text)`,
        },
        {
          name: 'children',
          create: table =>
            `CREATE TABLE ${table} (id text PRIMARY KEY, parent_id text, ${column} text, _join_source_id text, _join_rank text, __source_id text, __REV_DAL_R0 text)`,
        },
        { name: 'links', create: table => `CREATE TABLE ${table} (parent_id text, child_id text)` },
      ],
      modelDefs: [
        {
          name: 'parents',
          hasRevisions: false,
          schema: {
            id: types.string(),
            rootPayload: types.string(),
            markerPayload: types.string(),
          },
          camelToSnake: { rootPayload: '"child.id"', markerPayload: '__REV_DAL_R0' },
        },
        {
          name: 'children',
          hasRevisions: false,
          schema: {
            id: types.string(),
            parentId: types.string(),
            payload: types.string(),
            source: types.string(),
            rank: types.string(),
            loaderSource: types.string(),
            markerPayload: types.string(),
          },
          camelToSnake: {
            parentId: 'parent_id',
            payload: column,
            source: '_join_source_id',
            rank: '_join_rank',
            loaderSource: '__source_id',
            markerPayload: '__REV_DAL_R0',
          },
        },
      ].filter(def => operation !== 'unregistered batch' || def.name !== 'children'),
    });
    try {
      const root = fixture.models.parents;
      root.defineRelation(relationName, {
        targetTable: 'children',
        sourceColumn: 'id',
        targetColumn: 'parent_id',
        cardinality: 'one',
      });
      root.defineRelation('child', {
        targetTable: 'children',
        sourceColumn: 'id',
        targetColumn: 'parent_id',
        cardinality: 'one',
      });
      root.defineRelation('many', {
        targetTable: 'children',
        sourceColumn: 'id',
        targetColumn: 'parent_id',
        cardinality: 'many',
      });
      root.defineRelation('through', {
        targetTable: 'children',
        cardinality: 'many',
        through: { table: 'links', sourceForeignKey: 'parent_id', targetForeignKey: 'child_id' },
      });
      await fixture.dal.query(
        `INSERT INTO ${root.tableName} VALUES ('parent', 'root payload', 'root marker')`
      );
      await fixture.dal.query(
        `INSERT INTO ${fixture.getTableName('children')} VALUES ('child', 'parent', 'payload', 'source payload', 'rank payload', 'loader payload', 'child marker')`
      );
      await fixture.dal.query(
        `INSERT INTO ${fixture.getTableName('links')} VALUES ('parent', 'child')`
      );
      root.defineRelation(`${relationName}Through`, {
        targetTable: 'children',
        cardinality: 'many',
        through: { table: 'links', sourceForeignKey: 'parent_id', targetForeignKey: 'child_id' },
      });
      const check = (child: any) => {
        assert.ok(child);
        assert.equal(child.id, 'child');
        assert.equal((child._data ?? child)[column], 'payload');
        assert.equal((child._data ?? child)._join_source_id, 'source payload');
        assert.equal((child._data ?? child)._join_rank, 'rank payload');
        assert.equal((child._data ?? child).__source_id, 'loader payload');
        if (operation.startsWith('inline')) {
          assert.equal(child.markerPayload, 'child marker');
          assert.equal(child.payload, 'payload');
          assert.equal(child.source, 'source payload');
        } else {
          assert.equal((child._data ?? child).__rev_dal_r0, 'child marker');
        }
      };
      if (operation === 'unregistered batch') {
        const [row] = await root.filterWhere({}).getJoin({
          many: { _apply: qb => qb.without(['__rev_dal_r1', '__source_id']) },
        });
        assert.equal(row.many.length, 1);
        assert.equal(row.many[0].id, 'child');
        assert.equal(row.many[0].__rev_dal_r0, 'child marker');
        assert.ok(!Object.hasOwn(row.many[0], '__source_id'));
        assert.ok(!Object.hasOwn(row.many[0], '__rev_dal_r1'));
      }
      if (operation === 'loader' || operation === 'through loader') {
        const grouped = await root.loadManyRelated(operation === 'loader' ? 'many' : 'through', [
          'parent',
        ]);
        assert.equal(grouped.get('parent')?.length, 1);
        check(grouped.get('parent')![0]);
      } else {
        const spec =
          operation === 'long through batch'
            ? { [`${relationName}Through`]: true }
            : operation.startsWith('inline')
              ? { [relationName]: true, child: {} }
              : {
                  many: {
                    _apply(qb) {
                      return operation === 'batch' || operation === 'unregistered batch'
                        ? qb
                        : qb
                            .orderBy('id')
                            .limit(1, { strategy: operation === 'lateral' ? 'lateral' : 'window' });
                    },
                  },
                };
        const rows = await root.filterWhere({}).getJoin(spec);
        assert.equal(rows[0]._data['child.id'], 'root payload');
        assert.equal(rows[0]._data.__rev_dal_r0, 'root marker');
        check(
          operation.startsWith('inline')
            ? rows[0][relationName]
            : operation === 'long through batch'
              ? rows[0][`${relationName}Through`][0]
              : rows[0].many[0]
        );
      }
    } finally {
      await fixture.cleanup();
    }
  });
}
