import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import type { JsonObject, SqlStatement } from '../../src/lib/model-types.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

const Job = referenceModel({
  tableName: 'jobs',
  hasRevisions: false,
  schema: {
    id: types.string().required(),
    status: types.string(),
    attempts: types.number(),
    availableAt: types.date(),
  },
} as const satisfies ModelManifest);

const plain = Job.filterWhere({ status: 'pending' }).toSQL();
type _plain = Expect<Equal<Awaited<typeof plain>, SqlStatement>>;

// The callback receives the query with its full typed surface.
Job.filterWhere({ status: 'pending' }).toSQL(query =>
  query.update({ status: 'processing' }, { returning: ['id'] })
);
Job.filterWhere({}).toSQL(query => query.select('id', 'status').first());
Job.filterWhere({}).toSQL(query => query.chronologicalFeed({ cursorField: 'availableAt' }));

Job.filterWhere({}).toSQL(query =>
  // @ts-expect-error Unknown fields are rejected inside the callback too
  query.select('unknown')
);

declare const statement: SqlStatement;
// @ts-expect-error The returned statement is read-only
statement.text = 'SELECT 1';
// @ts-expect-error The returned parameters are read-only
statement.params.push(1);

const textPlan = Job.filterWhere({}).explain();
type _textPlan = Expect<Equal<Awaited<typeof textPlan>, string>>;
const jsonPlan = Job.filterWhere({}).explain({ format: 'json', analyze: true });
type _jsonPlan = Expect<Equal<Awaited<typeof jsonPlan>, JsonObject[]>>;
const countPlan = Job.filterWhere({}).explain(query => query.count(), { format: 'json' });
type _countPlan = Expect<Equal<Awaited<typeof countPlan>, JsonObject[]>>;
// @ts-expect-error Only text and JSON plans are supported
Job.filterWhere({}).explain({ format: 'yaml' });
// @ts-expect-error The callback must return the terminal call's promise
Job.filterWhere({}).toSQL(query => {
  query.run();
});
Job.filterWhere({}).toSQL(query => query.select('id'));
