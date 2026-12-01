import { defineModel } from '../../src/lib/create-model.js';
import { referenceModel } from '../../src/lib/model-handle.js';
import types from '../../src/lib/type.js';

// Consumers compiled without strictNullChecks see `relations: []` as an array
// of undefined elements; manifests must still pass the relation key check.

const subscriptionManifest = {
  tableName: 'page_subscriptions',
  hasRevisions: false as const,
  schema: { pageId: types.string().required(), userId: types.string().required() },
  camelToSnake: { pageId: 'page_id', userId: 'user_id' },
  relations: [],
};
export const PageSubscription = defineModel(subscriptionManifest);

const pageManifest = {
  tableName: 'pages',
  hasRevisions: true as const,
  schema: { id: types.string(), title: types.string() },
} as const;

const commentManifest = {
  tableName: 'comments',
  hasRevisions: false as const,
  schema: { id: types.string(), pageId: types.string() },
  relations: [
    {
      name: 'page',
      target: () => referenceModel(pageManifest),
      sourceKey: 'pageId',
      cardinality: 'one',
    },
  ],
} as const;
export const Comment = defineModel(commentManifest);

const misspelled = {
  ...commentManifest,
  relations: [
    {
      name: 'page',
      target: () => referenceModel(pageManifest),
      sourceKey: 'pageID',
      cardinality: 'one',
    },
  ],
} as const;
// @ts-expect-error Relation keys are checked without strictNullChecks too
defineModel(misspelled);
