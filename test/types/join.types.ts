import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

// getJoin() types the relations it loads (#52), including projected fields (#53).

const Actor = referenceModel({
  tableName: 'actors',
  hasRevisions: true,
  schema: {
    id: types.string().uuid(4),
    displayName: types.string().required(),
    email: types.string().sensitive(),
  },
} as const satisfies ModelManifest);

const Reply = referenceModel({
  tableName: 'replies',
  hasRevisions: false,
  schema: { id: types.string().uuid(4), noticeId: types.string().required(), body: types.string() },
} as const satisfies ModelManifest);

const Notice = referenceModel({
  tableName: 'notices',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    actorId: types.string(),
    createdAt: types.date().notNull(),
  },
  relations: [
    { name: 'actor', target: () => Actor, sourceKey: 'actorId', cardinality: 'one' },
    { name: 'replies', target: () => Reply, targetKey: 'noticeId', cardinality: 'many' },
    { name: 'legacy', targetTable: 'legacy_rows', sourceKey: 'id', cardinality: 'one' },
  ],
} as const satisfies ModelManifest);

type ActorInstance = Awaited<ReturnType<typeof Actor.get>>;
type ReplyInstance = Awaited<ReturnType<typeof Reply.get>>;

declare const inline: Awaited<ReturnType<ReturnType<typeof Notice.filterWhere>['run']>>;
const joined = Notice.filterWhere({}).getJoin({ actor: true, replies: {} }).run();
type Joined = Awaited<typeof joined>[number];
type _actor = Expect<Equal<Joined['actor'], ActorInstance | null>>;
type _replies = Expect<Equal<Joined['replies'], ReplyInstance[]>>;
// Instance fields are unchanged.
type _id = Expect<Equal<Joined['id'], string>>;

const batch = Notice.filterWhere({}).getJoin({ actor: {} }).first();
type _batch = Expect<Equal<NonNullable<Awaited<typeof batch>>['actor'], ActorInstance | null>>;

// Projected relations are read-only rows of the fields and the join key.
const projected = Notice.filterWhere({})
  .getJoin({ actor: { fields: ['displayName'] }, replies: { fields: ['body'] } })
  .run();
type Projected = Awaited<typeof projected>[number];
type _projectedActor = Expect<
  Equal<Projected['actor'], Readonly<{ id: string; displayName: string }> | null>
>;
type _projectedReplies = Expect<
  Equal<Projected['replies'], Readonly<{ noticeId: string; body: string | null | undefined }>[]>
>;

// Feeds carry the joined types into their rows.
const page = Notice.filterWhere({})
  .getJoin({ actor: { fields: ['displayName'] } })
  .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 10 });
type FeedRow = Awaited<typeof page>['rows'][number];
type _feed = Expect<Equal<FeedRow['actor'], Readonly<{ id: string; displayName: string }> | null>>;

// Joins accumulate, and _apply keeps its typed builder.
const chained = Notice.filterWhere({})
  .getJoin({ actor: true })
  .getJoin({ replies: { _apply: builder => builder.filterWhere({ body: 'x' }).limit(1) } })
  .run();
type Chained = Awaited<typeof chained>[number];
type _chained = Expect<
  Equal<[Chained['actor'], Chained['replies']], [ActorInstance | null, ReplyInstance[]]>
>;

// @ts-expect-error Unknown target fields are rejected
Notice.filterWhere({}).getJoin({ actor: { fields: ['display_name'] } });
// @ts-expect-error Unknown relations are rejected
Notice.filterWhere({}).getJoin({ actors: true });
Notice.filterWhere({}).getJoin({
  // @ts-expect-error _apply filters are checked against the target
  replies: { _apply: builder => builder.filterWhere({ text: 'x' }) },
});
// Relations without a typed target keep their current type.
const legacy = Notice.filterWhere({}).getJoin({ legacy: true }).run();
type _legacy = Expect<
  Equal<Awaited<typeof legacy>[number]['legacy'], (typeof inline)[number]['legacy']>
>;

// A relation joined by a non-literal switch may be absent.
declare const includeActor: boolean;
const maybe = Notice.filterWhere({}).getJoin({ actor: includeActor }).run();
type _maybe = Expect<
  Equal<Awaited<typeof maybe>[number]['actor'], ActorInstance | null | undefined>
>;
