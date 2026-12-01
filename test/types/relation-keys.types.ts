import { defineModel, type ManifestModel } from '../../src/lib/create-model.js';
import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';

// Relation keys are checked against the source and target schemas (#63).

const commentManifest = {
  tableName: 'forum_comments',
  hasRevisions: true,
  schema: {
    id: types.string().uuid(4),
    threadId: types.string().required(),
  },
  camelToSnake: { threadId: 'thread_id', legacyThread: 'thread_id' },
  relations: [
    // The target is declared later in the module, as with #44's registration order.
    { name: 'thread', target: referenceThread, sourceKey: 'threadId', targetKey: 'id' },
    // Declared column mappings are accepted as source keys.
    { name: 'legacy', target: referenceThread, sourceKey: 'legacyThread', cardinality: 'one' },
    // Relations without a typed target, or with a junction, keep string keys.
    { name: 'archive', targetTable: 'archived_threads', sourceKey: 'thread_id', targetKey: 'uuid' },
    {
      name: 'tags',
      target: referenceThread,
      sourceKey: 'id',
      targetKey: 'id',
      through: {
        table: 'comment_tags',
        sourceForeignKey: 'comment_id',
        targetForeignKey: 'tag_id',
      },
    },
  ],
} as const satisfies ModelManifest;

function referenceComment(): ManifestModel<typeof commentManifest> {
  return referenceModel(commentManifest);
}

const threadManifest = {
  tableName: 'forum_threads',
  hasRevisions: true,
  schema: { id: types.string().uuid(4), category: types.string().required() },
} as const satisfies ModelManifest;

function referenceThread(): ManifestModel<typeof threadManifest> {
  return referenceModel(threadManifest);
}

defineModel(threadManifest);
defineModel(commentManifest);
// A target key names a field of the target model.
referenceModel({
  tableName: 'forum_digests',
  hasRevisions: false,
  schema: { id: types.string().uuid(4) },
  relations: [{ name: 'comments', target: referenceComment, targetKey: 'threadId' }],
} as const satisfies ModelManifest);

const misspelledSource = {
  ...commentManifest,
  relations: [{ name: 'thread', target: referenceThread, sourceKey: 'threadID', targetKey: 'id' }],
} as const satisfies ModelManifest;
// @ts-expect-error sourceKey must be a field of the model
referenceModel(misspelledSource);
// @ts-expect-error The check also applies to defineModel()
defineModel(misspelledSource);

const misspelledTarget = {
  ...commentManifest,
  relations: [
    { name: 'thread', target: referenceThread, sourceKey: 'threadId', targetKey: 'uuid' },
  ],
} as const satisfies ModelManifest;
// @ts-expect-error targetKey must be a field of the target
referenceModel(misspelledTarget);

const columnTarget = {
  tableName: 'forum_digests',
  hasRevisions: false,
  schema: { id: types.string().uuid(4) },
  relations: [{ name: 'comments', target: referenceComment, targetKey: 'thread_id' }],
} as const satisfies ModelManifest;
// @ts-expect-error Column names are not field names
referenceModel(columnTarget);
