import { referenceModel } from '../../src/lib/model-handle.js';
import types from '../../src/lib/type.js';
import { Notification } from './projection-fixtures.js';
import type { Equal, Expect } from './type-helpers.js';

const omittedActor = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: undefined },
});
type _omittedActor = Expect<Equal<keyof Awaited<typeof omittedActor>[number], 'id'>>;
declare const enabled: boolean;
const conditionalActor = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: enabled ? { fields: ['displayName'] } : undefined },
});
type ConditionalActorRow = Awaited<typeof conditionalActor>[number];
type _conditionalActor = Expect<
  Equal<ConditionalActorRow['actor'], Readonly<{ displayName: string }> | null | undefined>
>;
const _rootOnlyConditional: ConditionalActorRow = { id: 'id' };

const alternateFields = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: { fields: enabled ? ['id'] : ['displayName'] } },
});
type AlternateActor = Awaited<typeof alternateFields>[number]['actor'];
type _alternateFields = Expect<
  Equal<AlternateActor, Readonly<{ id: string }> | Readonly<{ displayName: string }> | null>
>;
const alternateSelections = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: enabled ? { fields: ['id'] } : { fields: ['displayName'] } },
});
type _alternateSelections = Expect<
  Equal<Awaited<typeof alternateSelections>[number]['actor'], AlternateActor>
>;
declare const alternateActor: NonNullable<AlternateActor>;
// @ts-expect-error The selected branch must be narrowed before reading id.
alternateActor.id;
if ('id' in alternateActor) {
  const _id: string = alternateActor.id;
}

const alternateRootFields = Notification.filterWhere({}).selectRelated({
  fields: enabled ? ['id'] : ['actorId'],
  relations: { actor: { fields: ['id'] } },
});
type AlternateRoot = Awaited<typeof alternateRootFields>[number];
declare const alternateRoot: AlternateRoot;
// @ts-expect-error Root fields require narrowing to the chosen branch.
alternateRoot.id;
// @ts-expect-error Root fields require narrowing to the chosen branch.
alternateRoot.actorId;
if ('id' in alternateRoot) {
  const _rootId: string = alternateRoot.id;
}
const _idRoot: AlternateRoot = { id: 'id', actor: null };
const _actorIdRoot: AlternateRoot = { actorId: 'actor', actor: null };

const alternateSelect = Notification.filterWhere({}).select(
  ...(enabled ? (['id'] as const) : (['actorId'] as const))
);
type AlternateSelectRow = Awaited<typeof alternateSelect>[number];
declare const alternateSelectRow: AlternateSelectRow;
// @ts-expect-error Conditional select fields require narrowing.
alternateSelectRow.id;
// @ts-expect-error Conditional select fields require narrowing.
alternateSelectRow.actorId;
const _selectIdBranch: AlternateSelectRow = { id: 'id' };
const _selectActorBranch: AlternateSelectRow = { actorId: 'actor' };

const definiteRoot = Notification.filterWhere({}).select('id');
type _definiteRoot = Expect<Equal<Awaited<typeof definiteRoot>[number], Readonly<{ id: string }>>>;
const emptyRoot = Notification.filterWhere({}).selectRelated({
  fields: [],
  relations: { actor: { fields: ['id'] } },
});
type _emptyRootKeys = Expect<Equal<keyof Awaited<typeof emptyRoot>[number], 'actor'>>;
const emptyRelations = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: {},
});
type _emptyRelationsKeys = Expect<Equal<keyof Awaited<typeof emptyRelations>[number], 'id'>>;
// @ts-expect-error Plain select requires at least one field.
Notification.filterWhere({}).select();
Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  // @ts-expect-error A selected relation requires at least one field.
  relations: { actor: { fields: [] } },
});
declare const requiredActor: Awaited<typeof emptyRoot>[number];
// @ts-expect-error Selected fields remain read-only.
requiredActor.actor!.id = 'changed';

const elementRoot = Notification.filterWhere({}).selectRelated({
  fields: [enabled ? 'id' : 'actorId'],
  relations: {},
});
type ElementRootRow = Awaited<typeof elementRoot>[number];
declare const elementRootRow: ElementRootRow;
// @ts-expect-error A union-valued selector chooses one field, not both.
elementRootRow.id;
const _elementRootId: ElementRootRow = { id: 'id' };
const _elementRootActor: ElementRootRow = { actorId: 'actor' };
const elementSelect = Notification.filterWhere({}).select(enabled ? 'id' : 'actorId');
type _elementSelect = Expect<
  Equal<
    Awaited<typeof elementSelect>[number],
    Readonly<{ id: string }> | Readonly<{ actorId: string | null | undefined }>
  >
>;
const elementRelation = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { actor: { fields: [enabled ? 'id' : 'displayName', 'id'] } },
});
type _elementRelation = Expect<
  Equal<
    Awaited<typeof elementRelation>[number]['actor'],
    Readonly<{ id: string }> | Readonly<{ id: string; displayName: string }> | null
  >
>;

const mandatoryElement = Notification.filterWhere({}).select('id', enabled ? 'id' : 'actorId');
type MandatoryElementRow = Awaited<typeof mandatoryElement>[number];
declare const mandatoryElementRow: MandatoryElementRow;
const _mandatoryId: string = mandatoryElementRow.id;
const _mandatoryBranch: MandatoryElementRow = { id: 'id' };
const dynamicFields: readonly ['id', ...'actorId'[]] = enabled ? ['id'] : ['id', 'actorId'];
const dynamicProjection = Notification.filterWhere({}).select(...dynamicFields);
const _dynamicRoot: Awaited<typeof dynamicProjection>[number] = { id: 'id' };

// Returning follows the same selected-field contract as read projections.
const updateElement = Notification.filterWhere({}).update(
  {},
  {
    returning: [enabled ? 'id' : 'actorId'],
  }
);
type UpdateElementRow = Awaited<typeof updateElement>['rows'][number];
type _updateElement = Expect<Equal<UpdateElementRow, Awaited<typeof elementSelect>[number]>>;
declare const updateElementRow: UpdateElementRow;
// @ts-expect-error The returned branch must be narrowed.
updateElementRow.id;
const updateLists = Notification.filterWhere({}).update(
  {},
  {
    returning: enabled ? ['id'] : ['actorId'],
  }
);
type _updateLists = Expect<Equal<Awaited<typeof updateLists>['rows'][number], UpdateElementRow>>;
declare const returningFields: readonly ('id' | 'actorId')[];
const updateDynamic = Notification.filterWhere({}).update({}, { returning: returningFields });
const _emptyDynamicUpdate: Awaited<typeof updateDynamic>['rows'][number] = {};
const updateOmitted = Notification.filterWhere({}).update({});
type _updateOmitted = Expect<Equal<keyof Awaited<typeof updateOmitted>['rows'][number], never>>;
const updateDefinite = Notification.filterWhere({}).update({}, { returning: ['id'] });
type _updateDefinite = Expect<
  Equal<Awaited<typeof updateDefinite>['rows'][number], Readonly<{ id: string }>>
>;
Notification.filterWhere({}).update(
  {},
  {
    // @ts-expect-error Returning fields must be persisted model properties.
    returning: ['unknownField'],
  }
);

const versionedTarget = referenceModel({
  tableName: 'versioned_targets',
  hasRevisions: true,
  schema: { id: types.string().required() },
} as const);
const targetHolder = referenceModel({
  tableName: 'target_holders',
  hasRevisions: false,
  schema: { id: types.string().required() },
  relations: [{ name: 'target', target: () => versionedTarget, cardinality: 'one' }],
} as const);
const revisions = targetHolder.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: { target: { fields: ['_revID', '_revDate'] } },
});
type _revisionProjection = Expect<
  Equal<
    Awaited<typeof revisions>[number]['target'],
    Readonly<{ _revID?: string; _revDate?: Date }> | null
  >
>;
Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: {
    actor: {
      fields: [
        // @ts-expect-error Non-versioned relations have no revision fields.
        '_revID',
      ],
    },
  },
});

declare const suffixFields: readonly [...'actorId'[], 'id'];
const suffixSelect = Notification.filterWhere({}).select(...suffixFields);
const suffixRelated = Notification.filterWhere({}).selectRelated({
  fields: suffixFields,
  relations: {},
});
const suffixUpdate = Notification.filterWhere({}).update({}, { returning: suffixFields });
declare const suffixRows: [
  Awaited<typeof suffixSelect>[number],
  Awaited<typeof suffixRelated>[number],
  Awaited<typeof suffixUpdate>['rows'][number],
];
const _suffixIds: string[] = suffixRows.map(row => row.id);
const _suffixOptional: (typeof suffixRows)[0] = { id: 'required' };

const relationBranches = Notification.filterWhere({}).selectRelated({
  fields: ['id'],
  relations: enabled ? { actor: { fields: ['id'] } } : { sender: { fields: ['displayName'] } },
});
declare const relationBranch: Awaited<typeof relationBranches>[number];
if ('actor' in relationBranch) {
  const _actor: Readonly<{ id: string }> | null = relationBranch.actor;
} else {
  const _sender: Readonly<{ displayName: string }> | null = relationBranch.sender;
}

Notification.filterWhere({}).selectRelated({
  fields: [],
  // @ts-expect-error Unknown relations are rejected even within one branch.
  relations: enabled
    ? { actor: { fields: ['id'] } }
    : { sender: { fields: ['id'] }, unknownRelation: { fields: ['id'] } },
});

declare const possiblyEmptyFields: 'id'[];
// @ts-expect-error A mutable array can still be empty.
Notification.filterWhere({}).select(...possiblyEmptyFields);

declare const nestedSuffixFields: readonly [...'displayName'[], 'id'];
const nestedSuffix = Notification.filterWhere({}).selectRelated({
  fields: [],
  relations: { actor: { fields: nestedSuffixFields } },
});
declare const nestedSuffixRow: Awaited<typeof nestedSuffix>[number];
if (nestedSuffixRow.actor) {
  const _nestedId: string = nestedSuffixRow.actor.id;
}
