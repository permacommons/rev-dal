import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

// Expression fields are typed by declaration wherever queries accept fields (#64).

const Author = referenceModel({
  tableName: 'authors',
  hasRevisions: true,
  schema: {
    id: types.string().uuid(4),
    username: types.string().required(),
    properties: types.object(),
  },
  expressions: {
    usernameLength: types.expression<number>(({ sql, col }) => sql`length(${col('username')})`),
    wikidataId: types.expression<string | null>(
      ({ sql, col }) => sql`${col('properties')}->>'wikidata'`
    ),
  },
} as const satisfies ModelManifest);

const Post = referenceModel({
  tableName: 'posts',
  hasRevisions: false,
  schema: { id: types.string().uuid(4), authorId: types.string(), title: types.string() },
  relations: [{ name: 'author', target: () => Author, sourceKey: 'authorId', cardinality: 'one' }],
  expressions: {
    titleWords: types.expression<number>(({ sql, col }) => sql`length(${col('title')})`),
  },
} as const satisfies ModelManifest);

// Filters and operators.
Author.filterWhere({ usernameLength: Author.ops.gt(3), wikidataId: null });
Author.filterWhere({})
  .and({ wikidataId: 'Q1' })
  .or({ wikidataId: Author.ops.in(['Q1', 'Q2']) });
// @ts-expect-error Values must match the declared type
Author.filterWhere({ usernameLength: 'long' });

// Ordering, grouping and aggregates.
Author.filterWhere({}).orderBy('usernameLength').distinctOn('wikidataId');
Author.filterWhere({}).groupBy('wikidataId').aggregateGrouped('AVG', {
  aggregateField: 'usernameLength',
});
Author.filterWhere({}).average('usernameLength');
Post.filterWhere({}).orderBy('author.usernameLength').whereRelated('author', 'usernameLength', 3);
Post.filterWhere({}).getJoin({ author: { fields: ['wikidataId'] } });
// @ts-expect-error AVG requires a numeric field
Author.filterWhere({}).groupBy('id').aggregateGrouped('AVG', { aggregateField: 'wikidataId' });

// Projections use the declared types.
const rows = Author.filterWhere({}).select('id', 'usernameLength', 'wikidataId');
type _rows = Expect<
  Equal<
    Awaited<typeof rows>[number],
    { readonly id: string; readonly usernameLength: number; readonly wikidataId: string | null }
  >
>;
const related = Post.filterWhere({}).selectRelated({
  fields: ['titleWords'],
  relations: { author: { fields: ['usernameLength'] } },
});
type _related = Expect<
  Equal<
    Awaited<typeof related>[number],
    {
      readonly titleWords: number;
      readonly author: Readonly<{ usernameLength: number }> | null;
    }
  >
>;

// Instances do not carry expression fields, and writes reject them.
declare const author: Awaited<ReturnType<typeof Author.get>>;
// Expression fields are only loaded when a query names them, so instances do
// not declare them (the instance index signature makes the name `unknown`).
type _notOnInstance = Expect<Equal<typeof author.usernameLength, unknown>>;
// @ts-expect-error Expression fields are read-only
Post.create({ title: 'x', titleWords: 1 });
// @ts-expect-error Expression fields are read-only in filtered updates
Post.filterWhere({ id: 'x' }).update({ titleWords: 1 });
// @ts-expect-error Expression fields cannot be returned from updates
Post.filterWhere({ id: 'x' }).update({ title: 'y' }, { returning: ['titleWords'] });

// Relation aggregates (#54) are typed from the relation's target.
const Comment = referenceModel({
  tableName: 'comments',
  hasRevisions: true,
  schema: {
    id: types.string().uuid(4),
    threadId: types.string(),
    score: types.number(),
    createdAt: types.date().notNull(),
  },
} as const satisfies ModelManifest);

const Thread = referenceModel({
  tableName: 'threads',
  hasRevisions: false,
  schema: { id: types.string().uuid(4), title: types.string() },
  relations: [
    { name: 'comments', target: () => Comment, targetKey: 'threadId', cardinality: 'many' },
  ],
  expressions: {
    commentCount: types.count('comments'),
    lastCommentAt: types.max('comments', 'createdAt'),
    totalScore: types.sum('comments', 'score'),
  },
} as const satisfies ModelManifest);

const threads = Thread.filterWhere({ commentCount: Thread.ops.gt(0) })
  .orderBy('lastCommentAt', 'DESC')
  .select('id', 'commentCount', 'lastCommentAt', 'totalScore');
type _threads = Expect<
  Equal<
    Awaited<typeof threads>[number],
    {
      readonly id: string;
      readonly commentCount: number;
      readonly lastCommentAt: Date | null;
      readonly totalScore: number | null;
    }
  >
>;

const unknownRelation = {
  tableName: 'threads',
  hasRevisions: false,
  schema: { id: types.string().uuid(4) },
  relations: [
    { name: 'comments', target: () => Comment, targetKey: 'threadId', cardinality: 'many' },
  ],
  expressions: { count: types.count('replies') },
} as const satisfies ModelManifest;
// @ts-expect-error Aggregates require a declared to-many relation
referenceModel(unknownRelation);

const unknownField = {
  ...unknownRelation,
  expressions: { latest: types.max('comments', 'created_at') },
} as const satisfies ModelManifest;
// @ts-expect-error Aggregated fields must exist on the target
referenceModel(unknownField);

// Batch filters and correlations compare columns, so they take persisted fields only.
Post.filterWhere({}).getJoin({
  // @ts-expect-error _apply filters do not accept expression fields
  author: { _apply: builder => builder.filterWhere({ usernameLength: 3 }) },
});
Post.filterWhere({}).getJoin({ author: { fields: ['usernameLength'] } });
Author.filterWhere({}).whereExists(Post, {
  // @ts-expect-error Correlations do not accept expression fields
  correlate: [['authorId', '=', 'usernameLength']],
});
Author.filterWhere({}).whereExists(Post, { correlate: [['authorId', '=', 'id']] });

const nonNumericSum = {
  ...unknownRelation,
  expressions: { total: types.sum('comments', 'createdAt') },
} as const satisfies ModelManifest;
// @ts-expect-error SUM and AVG require a numeric field
referenceModel(nonNumericSum);
