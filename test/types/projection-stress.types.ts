import { referenceModel } from '../../src/lib/model-handle.js';
import types from '../../src/lib/type.js';

declare const condition: boolean;
const StressModel = referenceModel({
  tableName: 'stress_models',
  hasRevisions: false,
  schema: {
    a0: types.string().required(),
    b0: types.string().required(),
    a1: types.string().required(),
    b1: types.string().required(),
    a2: types.string().required(),
    b2: types.string().required(),
    a3: types.string().required(),
    b3: types.string().required(),
    a4: types.string().required(),
    b4: types.string().required(),
    a5: types.string().required(),
    b5: types.string().required(),
    a6: types.string().required(),
    b6: types.string().required(),
    a7: types.string().required(),
    b7: types.string().required(),
    a8: types.string().required(),
    b8: types.string().required(),
    a9: types.string().required(),
    b9: types.string().required(),
    a10: types.string().required(),
    b10: types.string().required(),
    a11: types.string().required(),
    b11: types.string().required(),
    extra0: types.string().required(),
    extra1: types.string().required(),
    extra2: types.string().required(),
    extra3: types.string().required(),
    extra4: types.string().required(),
    extra5: types.string().required(),
    extra6: types.string().required(),
  },
} as const);
const stress = StressModel.filterWhere({}).select(
  condition ? 'a0' : 'b0',
  condition ? 'a1' : 'b1',
  condition ? 'a2' : 'b2',
  condition ? 'a3' : 'b3',
  condition ? 'a4' : 'b4',
  condition ? 'a5' : 'b5',
  condition ? 'a6' : 'b6',
  condition ? 'a7' : 'b7',
  condition ? 'a8' : 'b8',
  condition ? 'a9' : 'b9',
  condition ? 'a10' : 'b10',
  condition ? 'a11' : 'b11'
);
type StressRow = Awaited<typeof stress>[number];
declare const row: StressRow;
// @ts-expect-error No conditional key is guaranteed.
row.a0;

const stressWithRequired = StressModel.filterWhere({}).select(
  ...([
    condition ? 'a0' : 'b0',
    condition ? 'a1' : 'b1',
    condition ? 'a2' : 'b2',
    condition ? 'a3' : 'b3',
    condition ? 'a4' : 'b4',
    condition ? 'a5' : 'b5',
    'a11',
  ] as const)
);
declare const requiredRow: Awaited<typeof stressWithRequired>[number];
const _required: string = requiredRow.a11;
const _laterChoice: string | undefined = requiredRow.a5;
// @ts-expect-error An optional late choice cannot be treated as a guaranteed string.
const _notGuaranteed: string = requiredRow.a5;

type WideSelector =
  | `${'a' | 'b'}${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11}`
  | `extra${0 | 1 | 2 | 3 | 4 | 5}`;
declare const wide: readonly [WideSelector, WideSelector, WideSelector, WideSelector, 'extra6'];
const wideSelect = StressModel.filterWhere({}).select(...wide);
const wideUpdate = StressModel.filterWhere({}).update({}, { returning: wide });
const _wideRead: Awaited<typeof wideSelect>[number] = { extra6: 'required' };
const _wideWrite: Awaited<typeof wideUpdate>['rows'][number] = _wideRead;
const _wideOptional: string | undefined = _wideRead.a0;
// @ts-expect-error The unconditional field is required.
const _wideMissing: Awaited<typeof wideSelect>[number] = {};

declare const threeWay: readonly ['a0' | 'a1' | 'a2', 'a3' | 'a4' | 'a5', 'a6' | 'a7' | 'a8'];
const threeWaySelect = StressModel.filterWhere({}).select(...threeWay);
declare const threeWayRow: Awaited<typeof threeWaySelect>[number];
// @ts-expect-error The first two positions still produce exact alternatives.
threeWayRow.a0;
// The third position would produce 27 combinations, so these keys are optional.
const _thirdChoice: string | undefined = threeWayRow.a6;
