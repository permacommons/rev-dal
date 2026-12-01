import { defineModel, type ManifestModel } from '../../src/lib/create-model.js';
import { referenceModel } from '../../src/lib/model-handle.js';
import type { InferInstance, ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect, IsAssignable } from './type-helpers.js';

const thingManifest = {
  tableName: 'things',
  hasRevisions: true as const,
  schema: {
    id: types.string().required(),
    name: types.string().required(),
  },
  relations: [
    {
      name: 'reviews',
      target: referenceReview,
      sourceKey: 'id',
      targetKey: 'thing_id',
      cardinality: 'many' as const,
    },
  ],
} as const satisfies ModelManifest;

type ThingInstanceBase = InferInstance<typeof thingManifest>;

export type ThingInstance = ThingInstanceBase & {
  reviews: ReviewInstance[];
};

export function referenceThing() {
  return referenceModel(thingManifest);
}

const reviewManifest = {
  tableName: 'reviews',
  hasRevisions: true as const,
  schema: {
    id: types.string().required(),
    thing_id: types.string().required(),
  },
  relations: [
    {
      name: 'thing',
      target: referenceThing,
      sourceKey: 'thing_id',
      cardinality: 'one' as const,
    },
  ],
} as const satisfies ModelManifest;

type ReviewInstanceBase = InferInstance<typeof reviewManifest>;

export type ReviewInstance = ReviewInstanceBase & {
  thing: ThingInstance | undefined;
};

export function referenceReview() {
  return referenceModel(reviewManifest);
}

type _thingReviews = Expect<Equal<ThingInstance['reviews'], ReviewInstance[]>>;

type _reviewThing = Expect<Equal<ReviewInstance['thing'], ThingInstance | undefined>>;

export type _ThingHasId = Expect<Equal<IsAssignable<string, ThingInstance['id']>, true>>;

export type _ReviewHasId = Expect<Equal<IsAssignable<string, ReviewInstance['id']>, true>>;

export type _ReviewHasThingId = Expect<
  Equal<IsAssignable<string, ReviewInstance['thing_id']>, true>
>;

// Two manifests whose typed relations target each other, with model types
// declared through ManifestModel, as an application's manifest files do.

const threadManifest = {
  tableName: 'threads',
  hasRevisions: true as const,
  schema: { id: types.string(), title: types.string() },
  relations: [
    {
      name: 'comments',
      target: referenceComment,
      sourceKey: 'id',
      targetKey: 'threadId',
      cardinality: 'many',
    },
  ] as const,
  expressions: {
    commentCount: types.count('comments'),
    latestCommentAt: types.max('comments', 'createdAt'),
  },
} as const satisfies ModelManifest;

type ThreadModel = ManifestModel<typeof threadManifest>;
function referenceThread(): ThreadModel {
  return referenceModel(threadManifest) as ThreadModel;
}

const commentManifest = {
  tableName: 'comments',
  hasRevisions: true as const,
  schema: { id: types.string(), threadId: types.string(), createdAt: types.date() },
  relations: [
    { name: 'thread', target: referenceThread, sourceKey: 'threadId', cardinality: 'one' },
  ] as const,
} as const satisfies ModelManifest;

type CommentModel = ManifestModel<typeof commentManifest>;
function referenceComment(): CommentModel {
  return referenceModel(commentManifest) as CommentModel;
}

const Thread = defineModel(threadManifest);
const Comment = defineModel(commentManifest);

const threads = await Thread.filterWhere({})
  .getJoin({ comments: true })
  .select('id', 'commentCount', 'latestCommentAt');
type _count = Expect<Equal<(typeof threads)[number]['commentCount'], number>>;
type _latest = Expect<Equal<(typeof threads)[number]['latestCommentAt'], Date | null>>;

const comments = await Comment.filterWhere({})
  .whereRelated('thread', 'title', 'x')
  .getJoin({ thread: true });
type _thread = Expect<
  Equal<NonNullable<(typeof comments)[number]['thread']>['title'], string | null | undefined>
>;
// @ts-expect-error Field names of the related model are checked
Comment.filterWhere({}).whereRelated('thread', 'missing', 'x');
