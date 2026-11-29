import { referenceModel } from '../../src/lib/model-handle.js';
import type { InferData, InferVirtual, ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';
import { Actor, Notification } from './projection-fixtures.js';
import type { Equal, Expect } from './type-helpers.js';

const manifest = {
  tableName: 'pages',
  hasRevisions: true,
  schema: {
    id: types.string().required(),
    body: types.string(),
    bodyEditCounts: types.object(),
    computed: types.virtual().returns<number>().required(),
  },
} as const satisfies ModelManifest;
const Page = referenceModel(manifest);
type _persisted = Expect<
  Equal<keyof InferData<typeof manifest.schema>, 'id' | 'body' | 'bodyEditCounts'>
>;
type _virtual = Expect<Equal<InferVirtual<typeof manifest.schema>, { computed: number }>>;
const query = Page.filterWhere({}).select('id', '_revID');
type Row = Awaited<typeof query>[number];
type _keys = Expect<Equal<keyof Row, 'id' | '_revID'>>;
type _revision = Expect<Equal<Row['_revID'], string | undefined>>;
declare const row: Row;
// @ts-expect-error Unselected fields are unavailable
row.body;
// @ts-expect-error Projected rows cannot be saved
row.save();
// @ts-expect-error Projected properties are read-only
row.id = 'changed';
// @ts-expect-error Unknown fields are rejected
Page.filterWhere({}).select('unknown');
// @ts-expect-error Virtual fields are rejected
Page.filterWhere({}).select('computed');
// @ts-expect-error Virtual fields are rejected in predicates
Page.filterWhere({ computed: 1 });
// @ts-expect-error At least one field is required
Page.filterWhere({}).select();
// @ts-expect-error Projection is terminal
query.getJoin(true);
const Plain = referenceModel({ ...manifest, hasRevisions: false } as const);
// @ts-expect-error Revision metadata is only available on revisioned models
Plain.filterWhere({}).select('_revID');
const updated = Plain.filterWhere({ id: 'page' }).update({ body: 'new' }, { returning: ['id'] });
type _updated = Expect<Equal<Awaited<typeof updated>['rows'][number], { readonly id: string }>>;
// @ts-expect-error Assignment values must match their schema fields
Plain.filterWhere({ id: 'page' }).update({ body: 42 });
// @ts-expect-error Returning excludes virtual fields
Plain.filterWhere({ id: 'page' }).update({ body: 'new' }, { returning: ['computed'] });

const grouped = Notification.filterWhere({})
  .distinctOn('actor.displayName')
  .orderBy('actor.displayName')
  .select('id');
type _grouped = Expect<Equal<Awaited<typeof grouped>[number], { readonly id: string }>>;
const earliest = Page.filterWhere({})
  .revisionPerDocument({ order: 'first', documentIds: ['page'] })
  .select('id', '_oldRevOf');
type _earliest = Expect<Equal<keyof Awaited<typeof earliest>[number], 'id' | '_oldRevOf'>>;
// @ts-expect-error A manifest with revisions disabled cannot select revisions
Notification.filterWhere({}).orderBy('id').revisionPerDocument();
declare const hasRevisions: boolean;
const DynamicPage = referenceModel({ ...manifest, hasRevisions });
DynamicPage.filterWhere({}).revisionPerDocument();
// @ts-expect-error At least one grouping field is required
Page.filterWhere({}).distinctOn();
// @ts-expect-error Virtual fields cannot be grouping keys
Page.filterWhere({}).distinctOn('computed');
// @ts-expect-error Related grouping fields must exist on the target
Notification.filterWhere({}).distinctOn('actor.unknown');
// @ts-expect-error To-many relations cannot supply grouping fields
Notification.filterWhere({}).distinctOn('actors.id');
// @ts-expect-error Static builder entry points also retain the to-one relation map
Notification.orderBy('id').distinctOn('actors.id');

const Author = referenceModel({
  tableName: 'authors',
  hasRevisions: false,
  schema: { id: types.string().required() },
  relations: [
    {
      name: 'edits',
      target: () => Page,
      targetColumn: '_rev_user',
      cardinality: 'many',
      hasRevisions: true,
    },
  ],
} as const satisfies ModelManifest);
const JsonBatchTarget = referenceModel({
  tableName: 'json_batch_targets',
  hasRevisions: false,
  schema: {
    id: types.string().required(),
    metadata: types.object(),
    tags: types.array(types.string()),
  },
} as const satisfies ModelManifest);
const JsonBatchRoot = referenceModel({
  tableName: 'json_batch_roots',
  hasRevisions: false,
  schema: { id: types.string().required() },
  relations: [
    {
      name: 'targets',
      target: () => JsonBatchTarget,
      targetColumn: 'id',
      cardinality: 'many',
    },
  ],
} as const satisfies ModelManifest);
JsonBatchRoot.filterWhere({}).getJoin({
  targets: {
    _apply(qb) {
      qb.filterWhere({ metadata: { published: true }, tags: ['news'], id: ['first', 'second'] });
      // @ts-expect-error An array-valued field accepts a single array value.
      qb.filterWhere({ tags: [['news'], ['sports']] });
      // @ts-expect-error The outer batch target has no revision fields.
      qb.whereExists(Page, { correlate: [['id', '=', '_revDate']] });
      // @ts-expect-error The inner target has no revision fields.
      qb.whereExists(Plain, { correlate: [['_revDate', '=', 'id']] });
    },
  },
});
Author.filterWhere({}).getJoin({
  edits: {
    _apply(qb) {
      qb.filterWhere({ body: qb.ops.like('edit%') });
      qb.revisionData({ _revDate: qb.ops.lte(new Date()) });
      // @ts-expect-error Revision metadata uses its typed value
      qb.revisionData({ _revDate: 'today' });
      // @ts-expect-error Batch targets reject unknown field names
      qb.filterWhere({ title: 'unknown' });
      qb.whereExists(Page, { correlate: [['_oldRevOf', '=', 'id']] });
      qb.whereExists(Page, { correlate: [['_revDate', '=', '_revDate']] });
      // @ts-expect-error Correlated fields must be present on their respective model
      qb.whereExists(Page, { correlate: [['_oldRevOf', '=', 'unknown']] });
      return qb.includeStale().asc('_revDate').limit(5);
    },
  },
});
// @ts-expect-error The inner model does not declare this field
Author.filterWhere({}).whereExists(Page, { correlate: [['otherId', '=', 'id']] });
Page.filterWhere({}).whereExists(Page, {
  correlate: [
    ['_revDate', '=', '_revDate'],
    [{ coalesce: ['_oldRevOf', 'id'] }, '=', 'id'],
  ],
});
Plain.filterWhere({}).whereExists(Page, {
  // @ts-expect-error The outer root has no revision fields.
  correlate: [['id', '=', '_revDate']],
});
Page.filterWhere({}).whereExists(Plain, {
  // @ts-expect-error Coalesce fields must be present on the inner model.
  correlate: [[{ coalesce: ['_oldRevOf', 'id'] }, '=', 'id']],
});
const projections = Notification.filterWhere({})
  .orderBy('id')
  .limit(10)
  .selectRelated({
    fields: ['id'],
    relations: { actor: { fields: ['displayName'] } },
  });
type NotificationRow = Awaited<typeof projections>[number];
type _notificationFields = Expect<Equal<keyof NotificationRow, 'id' | 'actor'>>;
type _actor = Expect<Equal<NotificationRow['actor'], Readonly<{ displayName: string }> | null>>;
Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error To-many relations cannot be projected
  relations: { actors: { fields: ['displayName'] } },
});
Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error Virtual fields cannot be selected from a relation
  relations: { actor: { fields: ['virtualName'] } },
});

declare const maybeMany: 'one' | 'many' | undefined;
declare const maybeThrough:
  | NonNullable<NonNullable<ModelManifest['relations']>[number]['through']>
  | undefined;
declare const maybeIdSource: 'id' | undefined;
declare const maybeMappedIdSource: 'rootId' | undefined;
declare const maybeForeignSource: 'senderId' | undefined;
const InferredNotification = referenceModel({
  tableName: 'inferred_notifications',
  hasRevisions: false,
  schema: { id: types.string().required(), actorId: types.string() },
  camelToSnake: { actorId: 'actor_id', senderId: 'sender_id', rootId: 'id' },
  relations: [
    { name: 'actor', target: () => Actor, sourceKey: 'actorId' },
    { name: 'undefinedThrough', target: () => Actor, sourceKey: 'actorId', through: undefined },
    {
      name: 'undefinedCardinality',
      target: () => Actor,
      sourceKey: 'actorId',
      cardinality: undefined,
    },
    { name: 'maybeMany', target: () => Actor, sourceKey: 'actorId', cardinality: maybeMany },
    { name: 'maybeThrough', target: () => Actor, sourceKey: 'actorId', through: maybeThrough },
    {
      name: 'maybeSourceId',
      target: () => Actor,
      sourceColumn: maybeIdSource,
      sourceKey: 'actorId',
    },
    {
      name: 'maybeMappedSourceId',
      target: () => Actor,
      sourceColumn: maybeMappedIdSource,
      sourceKey: 'actorId',
    },
    {
      name: 'maybeForeignSource',
      target: () => Actor,
      sourceColumn: maybeForeignSource,
      sourceKey: 'actorId',
    },
    {
      name: 'explicitOne',
      target: () => Actor,
      sourceColumn: maybeIdSource,
      sourceKey: 'actorId',
      cardinality: 'one',
    },
    {
      name: 'sourcePrecedence',
      target: () => Actor,
      sourceColumn: 'senderId',
      sourceKey: 'rootId',
    },
    { name: 'reverse', target: () => Actor },
    {
      name: 'through',
      target: () => Actor,
      sourceKey: 'actorId',
      through: {
        table: 'notification_actors',
        sourceForeignKey: 'notification_id',
        targetForeignKey: 'actor_id',
      },
    },
  ],
} as const satisfies ModelManifest);
const inferredProjection = InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: {
    actor: { fields: ['displayName'] },
    undefinedThrough: { fields: ['displayName'] },
    undefinedCardinality: { fields: ['displayName'] },
    maybeForeignSource: { fields: ['displayName'] },
    explicitOne: { fields: ['displayName'] },
    sourcePrecedence: { fields: ['displayName'] },
  },
});
type _inferredActor = Expect<
  Equal<
    Awaited<typeof inferredProjection>[number]['actor'],
    Readonly<{ displayName: string }> | null
  >
>;
InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error A direct relation using the default source id is to-many
  relations: { reverse: { fields: ['displayName'] } },
});
InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error An omitted through cardinality defaults to many
  relations: { through: { fields: ['displayName'] } },
});

InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error The relation might explicitly be to-many.
  relations: { maybeMany: { fields: ['displayName'] } },
});
InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error A possible junction can default the relation to to-many.
  relations: { maybeThrough: { fields: ['displayName'] } },
});

InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error A supplied sourceColumn takes precedence and might be id.
  relations: { maybeSourceId: { fields: ['displayName'] } },
});
InferredNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error A possible sourceColumn mapping to id can default to many.
  relations: { maybeMappedSourceId: { fields: ['displayName'] } },
});

const UntypedNotification = referenceModel({
  tableName: 'untyped_notifications',
  hasRevisions: false,
  schema: { id: types.string().required(), actorId: types.string() },
  relations: [
    { name: 'actor', targetTable: 'actors', sourceColumn: 'actor_id', cardinality: 'one' },
  ],
} as const satisfies ModelManifest);
UntypedNotification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: { fields: ['displayName'] } },
});

UntypedNotification.filterWhere({}).distinctOn('actor.displayName');
