import {
  defineInstanceMethods,
  defineModel,
  defineStaticMethods,
  type ManifestBundle,
  type ManifestInstance,
} from '../../src/lib/create-model.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import type { ModelConstructor } from '../../src/lib/model-types.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect, IsAssignable } from './type-helpers.js';

// Operators, methods and models with specific parameter types are accepted
// under strictFunctionTypes, which `strict` enables in applications (#70).

const jobManifest = {
  tableName: 'jobs',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    name: types.string().required(),
    createdAt: types.date().required(),
  },
} as const satisfies ModelManifest;

type JobInstanceMethods = { rename(name: string): void };
type JobInstance = ManifestInstance<typeof jobManifest, JobInstanceMethods>;
type JobBundle = ManifestBundle<
  typeof jobManifest,
  Record<never, never>,
  { findByName: (name: string) => Promise<JobInstance | null> },
  JobInstanceMethods
>;

const instanceMethods = defineInstanceMethods(jobManifest, {
  rename(this: JobInstance, name: string) {
    this.name = name;
  },
});
const staticMethods = defineStaticMethods(jobManifest, {
  async findByName(name: string) {
    return this.filterWhere({ name }).first();
  },
}) satisfies { findByName: JobBundle['StaticMethods']['findByName'] };

const Jobs = defineModel(jobManifest, { instanceMethods, staticMethods });
type _model = Expect<IsAssignable<typeof Jobs, ModelConstructor>>;
type _renameParameters = Expect<
  Equal<Parameters<InstanceType<typeof Jobs>['rename']>, [name: string]>
>;

Jobs.filterWhere({ createdAt: Jobs.ops.gte(new Date()) });
Jobs.filterWhere({ name: Jobs.ops.neq('x') });
// @ts-expect-error Operators still check the type of their value
Jobs.filterWhere({ createdAt: Jobs.ops.gte('yesterday') });
// @ts-expect-error Operators still check the fields they support
Jobs.filterWhere({ name: Jobs.ops.not() });
// @ts-expect-error Static methods keep their parameter types
Jobs.findByName(1);

// Unannotated parameters stay unknown
defineInstanceMethods(jobManifest, {
  describe(value) {
    type _value = Expect<Equal<typeof value, unknown>>;
    return String(value);
  },
});
