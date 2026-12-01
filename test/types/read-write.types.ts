import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

// Reads type `id` and notNull() fields as present; writes keep them optional (#61).

const Author = referenceModel({
  tableName: 'authors',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    joinedAt: types.date().notNull(),
  },
} as const satisfies ModelManifest);

const Job = referenceModel({
  tableName: 'jobs',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    authorId: types.string(),
    title: types.string().required(),
    availableAt: types
      .date()
      .notNull()
      .default(() => new Date()),
    createdAt: types.date().notNull(),
    attempts: types.number().integer().notNull().default(0),
    note: types.string().default(''),
    finishedAt: types.date(),
  },
  relations: [{ name: 'author', target: () => Author, sourceKey: 'authorId', cardinality: 'one' }],
} as const satisfies ModelManifest);

// Model instances.
declare const job: Awaited<ReturnType<typeof Job.get>>;
type _id = Expect<Equal<typeof job.id, string>>;
type _title = Expect<Equal<typeof job.title, string>>;
type _availableAt = Expect<Equal<typeof job.availableAt, Date>>;
type _createdAt = Expect<Equal<typeof job.createdAt, Date>>;
type _attempts = Expect<Equal<typeof job.attempts, number>>;
// A default alone does not prevent nulls.
type _note = Expect<Equal<typeof job.note, string | null | undefined>>;
type _finishedAt = Expect<Equal<typeof job.finishedAt, Date | null | undefined>>;
// @ts-expect-error Not-null fields cannot be set to null
job.createdAt = null;
job.finishedAt = null;

// Projections, relation projections, and returning rows.
const rows = Job.filterWhere({}).select('id', 'createdAt', 'note');
type Row = Awaited<typeof rows>[number];
type _row = Expect<
  Equal<
    Row,
    { readonly id: string; readonly createdAt: Date; readonly note: string | null | undefined }
  >
>;
const related = Job.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { author: { fields: ['id', 'joinedAt'] } },
});
type Related = NonNullable<Awaited<typeof related>[number]['author']>;
type _related = Expect<Equal<Related, { readonly id: string; readonly joinedAt: Date }>>;
const updated = Job.filterWhere({ id: 'job' }).update(
  { attempts: 1 },
  { returning: ['availableAt'] }
);
type _returning = Expect<
  Equal<Awaited<typeof updated>['rows'][number], { readonly availableAt: Date }>
>;

// Writes: not-null fields may be omitted, but are never null.
Job.create({ title: 'Send digest' });
Job.create({ title: 'Send digest', note: null, finishedAt: null });
// @ts-expect-error Not-null fields reject null on create
Job.create({ title: 'Send digest', availableAt: null });
// @ts-expect-error Not-null fields reject null in filtered updates
Job.filterWhere({ id: 'job' }).update({ attempts: null });
// @ts-expect-error The primary key is never null
Job.create({ id: null, title: 'Send digest' });
new Job({ title: 'Draft' });
