import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import type { ModelConstructor } from '../../src/lib/model-types.js';
import types from '../../src/lib/type.js';

// Field-name parameters of the builder are checked against the manifest (#60).

const Thread = referenceModel({
  tableName: 'threads',
  hasRevisions: true,
  schema: {
    id: types.string().required(),
    category: types.string().required(),
    attachedType: types.string(),
    replyCount: types.number().integer(),
  },
  camelToSnake: { attachedType: 'attached_type', replyCount: 'reply_count' },
} as const satisfies ModelManifest);

const Tag = referenceModel({
  tableName: 'tags',
  hasRevisions: false,
  schema: { id: types.string().required(), label: types.string().required() },
} as const satisfies ModelManifest);

const Comment = referenceModel({
  tableName: 'comments',
  hasRevisions: true,
  schema: {
    id: types.string().required(),
    threadId: types.string().required(),
    score: types.number(),
    createdAt: types.date(),
    note: types.virtual().returns<string>(),
  },
  camelToSnake: { threadId: 'thread_id', createdAt: 'created_at' },
  relations: [
    { name: 'thread', target: () => Thread, sourceKey: 'threadId', cardinality: 'one' },
    {
      name: 'tags',
      target: () => Tag,
      sourceKey: 'id',
      targetKey: 'id',
      through: {
        table: 'comment_tags',
        sourceForeignKey: 'comment_id',
        targetForeignKey: 'tag_id',
      },
      cardinality: 'many',
    },
    { name: 'legacy', targetTable: 'legacy_rows', sourceKey: 'id', cardinality: 'one' },
  ],
} as const satisfies ModelManifest);

// orderBy(): root fields, revision fields and to-one relation paths.
Comment.filterWhere({})
  .whereRelated('thread', 'attachedType', null)
  .distinctOn('thread.category')
  .orderBy('thread.category')
  .orderBy('createdAt', 'DESC')
  .orderBy('_revDate');
Comment.orderBy('thread.category').orderBy('id');
// @ts-expect-error Database column names are not field names
Comment.filterWhere({}).orderBy('created_at');
// @ts-expect-error Misspelled relation paths are rejected
Comment.filterWhere({}).orderBy('thread.categroy');
// @ts-expect-error To-many relations cannot supply ordering paths
Comment.filterWhere({}).orderBy('tags.label');
// @ts-expect-error Virtual fields are not stored
Comment.filterWhere({}).orderBy('note');
// @ts-expect-error The static entry point is checked too
Comment.orderBy('created_at');
// @ts-expect-error Revision fields are only available on revisioned models
Tag.filterWhere({}).orderBy('_revDate');

// groupBy(): root fields only.
Comment.filterWhere({}).groupBy('threadId');
Comment.filterWhere({}).groupBy(['threadId', 'createdAt'] as const);
// @ts-expect-error Database column names are not field names
Comment.filterWhere({}).groupBy('thread_id');
// @ts-expect-error Relation paths are not supported for grouping
Comment.filterWhere({}).groupBy('thread.category');

// aggregateGrouped(): numeric fields for AVG and SUM, any field otherwise.
Comment.filterWhere({}).groupBy('threadId').aggregateGrouped('AVG', { aggregateField: 'score' });
Comment.filterWhere({}).groupBy('threadId').aggregateGrouped('SUM', { aggregateField: 'score' });
Comment.filterWhere({})
  .groupBy('threadId')
  .aggregateGrouped('MAX', { aggregateField: 'createdAt' });
Comment.filterWhere({}).groupBy('threadId').aggregateGrouped('COUNT', { aggregateField: 'id' });
Comment.filterWhere({}).groupBy('threadId').aggregateGrouped('COUNT');
Comment.filterWhere({})
  .groupBy('threadId')
  // @ts-expect-error AVG requires a numeric field
  .aggregateGrouped('AVG', { aggregateField: 'createdAt' });
Comment.filterWhere({})
  .groupBy('threadId')
  // @ts-expect-error Unknown aggregate fields are rejected
  .aggregateGrouped('MIN', { aggregateField: 'missing' });

// orderByRelation(): target fields of to-one relations; junction columns untyped.
Comment.filterWhere({}).orderByRelation('thread', 'replyCount', 'DESC');
Comment.filterWhere({}).orderByRelation('tags', 'taggedAt', 'ASC');
Comment.filterWhere({}).orderByRelation('tags', 'tagged_at', undefined, { source: 'junction' });
Comment.filterWhere({}).orderByRelation('legacy', 'any_column');
// @ts-expect-error Unknown fields on a to-one target are rejected
Comment.filterWhere({}).orderByRelation('thread', 'reply_count');
// @ts-expect-error Unknown relations are rejected
Comment.filterWhere({}).orderByRelation('threads', 'replyCount');

// whereRelated(): target fields, with the value typed from the field.
Comment.filterWhere({}).whereRelated('thread', 'category', 'news');
Comment.filterWhere({}).whereRelated('tags', 'label', 'urgent');
Comment.filterWhere({}).whereRelated('thread', 'replyCount', 3, '>');
Comment.filterWhere({}).whereRelated('legacy', 'any_column', 1);
// @ts-expect-error Database column names are not field names
Comment.filterWhere({}).whereRelated('thread', 'attached_type', null);
// @ts-expect-error Operators are limited to plain comparisons
Comment.filterWhere({}).whereRelated('thread', 'replyCount', 3, '> 0 OR true OR 1 >');
Comment.filterWhere({}).whereRelated('thread', 'category', 'n%', 'ILIKE');
// @ts-expect-error The value must match the field's type
Comment.filterWhere({}).whereRelated('thread', 'replyCount', 'three');
// @ts-expect-error Required fields are never null
Comment.filterWhere({}).whereRelated('thread', 'category', null);
// @ts-expect-error Fields of the wrong relation are rejected
Comment.filterWhere({}).whereRelated('tags', 'category', 'news');

// Untyped models keep accepting strings.
declare const Untyped: ModelConstructor;
Untyped.filterWhere({})
  .orderBy('anything')
  .groupBy(['a', 'b'])
  .whereRelated('rel', 'x', 1)
  .aggregateGrouped('AVG', { aggregateField: 'n' });
Untyped.orderBy('anything').orderByRelation('rel', 'x');
Comment.filterWhere({}).whereRelated('thread', 'attachedType', null, 'IS NOT');
// @ts-expect-error IS and IS NOT compare with null or a boolean
Comment.filterWhere({}).whereRelated('thread', 'replyCount', 3, 'IS');
Untyped.filterWhere({}).average('score');
