import type DataAccessLayer from '../../src/lib/data-access-layer.js';
import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import type { SqlStatement } from '../../src/lib/model-types.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

// dal.sql types column references from models and asserts row types (#65).

const userManifest = {
  tableName: 'users',
  hasRevisions: true,
  schema: { id: types.string().uuid(4), username: types.string() },
  expressions: {
    usernameLength: types.expression<number>(({ sql, col }) => sql`length(${col('username')})`),
  },
} as const satisfies ModelManifest;
const User = referenceModel(userManifest);

declare const dal: DataAccessLayer;
const u = dal.sql.table(User, 'u');
const m = dal.sql.table(userManifest, 'm');
u.col('username');
u.col('usernameLength');
m.col('_revDate');
// @ts-expect-error Column names are not field names
u.col('user_name');
dal.sql.table('legacy_table', 'l').col('anything');

const query = dal.sql<{ id: string; len: number }>`SELECT ${u.col('id')} AS id FROM ${u}`;
type _rows = Expect<Equal<Awaited<typeof query>, { id: string; len: number }[]>>;
type _first = Expect<
  Equal<Awaited<ReturnType<typeof query.first>>, { id: string; len: number } | null>
>;
type _statement = Expect<Equal<ReturnType<typeof query.toSQL>, SqlStatement>>;
const untyped = dal.sql`SELECT 1`;
type _untyped = Expect<
  Equal<Awaited<typeof untyped>[number], import('../../src/lib/model-types.js').JsonObject>
>;
