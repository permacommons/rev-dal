import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import types from '../../src/lib/type.js';

export const Actor = referenceModel({
  tableName: 'actors',
  hasRevisions: false,
  schema: {
    id: types.string().required(),
    displayName: types.string().required(),
    email: types.string().sensitive(),
    virtualName: types.virtual().returns<string>(),
  },
} as const satisfies ModelManifest);
export const Notification = referenceModel({
  tableName: 'notifications',
  hasRevisions: false,
  schema: { id: types.string().required(), actorId: types.string() },
  relations: [
    { name: 'actor', target: () => Actor, sourceKey: 'actorId', cardinality: 'one' },
    { name: 'sender', target: () => Actor, sourceKey: 'actorId', cardinality: 'one' },
    { name: 'actors', target: () => Actor, sourceKey: 'actorId', cardinality: 'many' },
  ],
} as const satisfies ModelManifest);
