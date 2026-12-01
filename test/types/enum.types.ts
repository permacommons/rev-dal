import { referenceModel } from '../../src/lib/model-handle.js';
import type { ModelManifest } from '../../src/lib/model-manifest.js';
import type { FilterWhereOperators } from '../../src/lib/model-types.js';
import types from '../../src/lib/type.js';
import type { Equal, Expect } from './type-helpers.js';

// enum() narrows a string field to its values when they are a literal tuple (#62).

const statuses = ['pending', 'processing', 'processed', 'failed'] as const;
type Status = (typeof statuses)[number];
declare const licenses: string[];
declare const literalLicenses: ('cc-0' | 'cc-by')[];

const Job = referenceModel({
  tableName: 'jobs',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    status: types.string().max(32).enum(statuses).required(),
    priority: types
      .string()
      .enum(['low', 'high'] as const)
      .notNull()
      .default('low'),
    theme: types.string().enum(['light', 'dark', 'system']),
    license: types.string().enum(licenses),
    literalLicense: types.string().enum(literalLicenses),
    kind: types.string().enum('only'),
    note: types.string(),
  },
} as const satisfies ModelManifest);

declare const job: Awaited<ReturnType<typeof Job.get>>;
type _status = Expect<Equal<typeof job.status, Status>>;
type _priority = Expect<Equal<typeof job.priority, 'low' | 'high'>>;
// Without `as const`, and in the single-value form, the field stays a string.
type _theme = Expect<Equal<typeof job.theme, string | null | undefined>>;
type _license = Expect<Equal<typeof job.license, string | null | undefined>>;
type _literalLicense = Expect<Equal<typeof job.literalLicense, string | null | undefined>>;
type _kind = Expect<Equal<typeof job.kind, string | null | undefined>>;
// @ts-expect-error Instances accept only listed values
job.status = 'proccessing';

// Predicates and operators.
Job.filterWhere({ status: 'pending' });
// @ts-expect-error Misspelled values are rejected in filters
Job.filterWhere({ status: 'proccessing' });
Job.filterWhere({ status: Job.ops.in(['pending', 'failed']) });
// @ts-expect-error Operators accept only listed values
Job.filterWhere({ status: Job.ops.in(['pending', 'done']) });
type _ops = FilterWhereOperators<{ status: Status }>;

// Projections, updates and returning rows.
const rows = Job.filterWhere({}).select('status');
type _rows = Expect<Equal<Awaited<typeof rows>[number], { readonly status: Status }>>;
const updated = Job.filterWhere({ status: 'pending' }).update(
  { status: 'processing' },
  { returning: ['status', 'priority'] }
);
type _returning = Expect<
  Equal<
    Awaited<typeof updated>['rows'][number],
    { readonly status: Status; readonly priority: 'low' | 'high' }
  >
>;
// @ts-expect-error Updates accept only listed values
Job.filterWhere({ status: 'pending' }).update({ status: 'done' });
// @ts-expect-error Creates accept only listed values
Job.create({ status: 'done' });
const priority = types.string().enum(['low', 'high'] as const);
// @ts-expect-error Defaults must be listed values
priority.default('medium');

// notNull() survives enum() narrowing in either order.
const Phase = referenceModel({
  tableName: 'phases',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    before: types
      .string()
      .notNull()
      .enum(['ready', 'done'] as const),
    after: types
      .string()
      .enum(['ready', 'done'] as const)
      .notNull(),
  },
} as const satisfies ModelManifest);
declare const phase: Awaited<ReturnType<typeof Phase.get>>;
type _notNullBefore = Expect<Equal<typeof phase.before, 'ready' | 'done'>>;
type _notNullAfter = Expect<Equal<typeof phase.after, 'ready' | 'done'>>;
// @ts-expect-error Not-null enum fields reject null on create
Phase.create({ before: null });
