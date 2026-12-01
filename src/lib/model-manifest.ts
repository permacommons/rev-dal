import type { ExpressionType, RelationAggregateType } from './expression.js';
import type { ModelSchemaField } from './model.js';
import type { StaticMethod } from './model-initializer.js';
import type {
  BatchRelation,
  ExpressionFieldCarrier,
  InstanceMethod,
  JsonObject,
  ModelConstructor,
  ModelInstance,
  ModelViewDefinition,
  PersistedModelData,
  SelectableModelData,
  VersionedModelConstructor,
  VersionedModelInstance,
} from './model-types.js';

/**
 * Represents an empty static methods object (no methods defined).
 * More readable than the opaque `Record<never, never>`.
 */
export type EmptyStaticMethods = Record<never, never>;

/**
 * Base relation definition type for manifest relations array.
 *
 * Either `targetTable` or `target` must be provided:
 * - `targetTable`: Explicit table name string
 * - `target`: Function returning model reference (tableName derived at runtime)
 */
export interface RelationDefinition {
  name: string;
  /** Target table name. Optional if `target` is provided (derived at runtime). */
  targetTable?: string;
  sourceKey?: string;
  targetKey?: string;
  sourceColumn?: string;
  targetColumn?: string;
  hasRevisions?: boolean;
  cardinality?: 'one' | 'many';
  through?: {
    table: string;
    sourceForeignKey?: string;
    targetForeignKey?: string;
    sourceColumn?: string;
    targetColumn?: string;
  };
  /**
   * Lazy model reference. If provided, targetTable is derived from target().tableName.
   *
   * Declared as returning `void` so that checking a manifest against this type
   * does not resolve the target's model type. Two manifests whose relations
   * target each other would otherwise be circular.
   */
  target?: () => void;
}

/**
 * Model manifest definition - declarative model configuration
 * Used by createModel() to generate properly typed model handles
 *
 * Note: Relation types are inferred via Manifest['relations'] property access,
 * not via generic parameter, enabling `as const satisfies ModelManifest` pattern.
 */
export interface ModelManifest<
  Schema extends Record<string, ModelSchemaField> = Record<string, ModelSchemaField>,
  HasRevisions extends boolean = boolean,
  StaticMethods extends object = EmptyStaticMethods,
  InstanceMethods extends object = Record<never, InstanceMethod>,
> {
  tableName: string;
  hasRevisions: HasRevisions;
  schema: Schema;
  camelToSnake?: Record<string, string>;
  relations?: readonly RelationDefinition[];
  /**
   * Expression fields: named SQL expressions over this model's columns,
   * declared with `types.expression<T>()` and evaluated by PostgreSQL when a
   * query names them. They are read-only and not loaded by default.
   */
  expressions?: Record<string, ExpressionType | RelationAggregateType>;
  views?: Record<string, ModelViewDefinition<ModelInstance>>;
  staticMethods?: StaticMethods &
    ThisType<InferConstructor<ModelManifest<Schema, HasRevisions, StaticMethods, InstanceMethods>>>;
  instanceMethods?: InstanceMethods &
    ThisType<InferInstance<ModelManifest<Schema, HasRevisions, StaticMethods, InstanceMethods>>>;
}

/**
 * Extract static methods from a manifest, with proper fallback for manifests without methods.
 * Extracts from the generic type parameter for reliable type inference.
 * Uses infer for all positions to avoid `any` while satisfying type constraints.
 */
type ExtractStaticMethods<M extends ModelManifest> =
  M extends ModelManifest<infer _Schema, infer _HasRevisions, infer Methods, infer _InstanceMethods>
    ? Methods
    : EmptyStaticMethods;

/**
 * Extract instance methods from a manifest, with proper fallback for manifests without methods.
 * Extracts from the generic type parameter for reliable type inference.
 * Uses infer for all positions to avoid `any` while satisfying type constraints.
 */
type ExtractInstanceMethods<M extends ModelManifest> =
  M extends ModelManifest<infer _Schema, infer _HasRevisions, infer _StaticMethods, infer Methods>
    ? Methods
    : Record<never, InstanceMethod>;

type InferRelationNames<Manifest extends ModelManifest> =
  Manifest['relations'] extends readonly (infer Relations)[]
    ? Relations extends { name: infer Name }
      ? Name extends string
        ? Name
        : never
      : never
    : never;

type RelationOption<Relation, Key extends PropertyKey> = Key extends keyof Relation
  ? Relation[Key]
  : undefined;

type SourceWithFallback<Source, Fallback extends string> = Source extends string
  ? Source extends ''
    ? Fallback
    : Source
  : Fallback;

// Keep every possible result of the runtime's ordered source lookup.
type RelationSource<Relation> = SourceWithFallback<
  RelationOption<Relation, 'sourceColumn'>,
  SourceWithFallback<
    RelationOption<Relation, 'sourceKey'>,
    SourceWithFallback<RelationOption<Relation, 'sourceField'>, 'id'>
  >
>;

type MappedRelationSource<Source extends string, Mapping> = Mapping extends object
  ? Source extends keyof Mapping
    ? SourceWithFallback<Mapping[Source], Source>
    : Source
  : Source;

type IsToOne<Manifest, Relation, Cardinality = RelationOption<Relation, 'cardinality'>> = [
  Cardinality,
] extends ['one']
  ? true
  : [Cardinality] extends ['one' | undefined]
    ? [RelationOption<Relation, 'through'>] extends [undefined]
      ? 'id' extends MappedRelationSource<
          RelationSource<Relation>,
          RelationOption<Manifest, 'camelToSnake'>
        >
        ? false
        : true
      : false
    : false;

type InferToOneData<Manifest extends ModelManifest> = {
  [Relation in NonNullable<Manifest['relations']>[number] as Relation extends {
    name: infer Name extends string;
  }
    ? IsToOne<Manifest, Relation> extends true
      ? Name
      : never
    : never]: Relation extends { target: () => infer Target }
    ? SelectableModelData<Target>
    : JsonObject;
};

/** The field a relation joins on in its target: `targetKey`, or `id` by default. */
type RelationTargetKey<Relation> = Relation extends { targetColumn: string }
  ? never
  : Relation extends { targetKey: infer Key extends string }
    ? Key
    : 'id';

type InferBatchData<Manifest extends ModelManifest> = {
  [Relation in NonNullable<Manifest['relations']>[number] as Relation extends {
    name: infer Name extends string;
    target: () => unknown;
  }
    ? Name
    : never]: Relation extends { target: () => infer Target }
    ? BatchRelation<Target, RelationTargetKey<Relation>>
    : never;
};

/** Names a source key may use: persisted fields and declared column mappings. */
type SourceKeyName<Manifest extends ModelManifest> = Extract<
  keyof InferData<Manifest['schema']> | keyof NonNullable<Manifest['camelToSnake']>,
  string
>;

/** Field names of a typed relation target, or `string` when they are unknown. */
type TargetFieldName<Target> = [PersistedModelData<Target>] extends [never]
  ? string
  : Extract<keyof PersistedModelData<Target>, string>;

type RelationKeyError<Manifest extends ModelManifest, Relation> = [Relation] extends [
  undefined | null,
]
  ? // Without strictNullChecks, an empty `relations: []` has undefined elements.
    never
  : Relation extends {
        name: infer Name extends string;
        target: () => infer Target;
      }
    ? Relation extends { through: object } | { targetTable: string }
      ? never
      :
          | (Relation extends { sourceKey: infer Key extends string }
              ? Key extends SourceKeyName<Manifest>
                ? never
                : `Relation '${Name}': sourceKey '${Key}' is not a field of this model`
              : never)
          | (Relation extends { targetKey: infer Key extends string }
              ? Key extends TargetFieldName<Target>
                ? never
                : `Relation '${Name}': targetKey '${Key}' is not a field of its target`
              : never)
    : never;

/**
 * Checks that relations with a typed `target()` name existing fields in
 * `sourceKey` and `targetKey`. Resolves to `unknown` when they do, so a
 * manifest passes unchanged; otherwise to a property describing the error.
 * @internal
 */
export type RelationKeyCheck<Manifest extends ModelManifest> = [
  | RelationKeyError<Manifest, NonNullable<Manifest['relations']>[number]>
  | AggregateKeyError<Manifest>,
] extends [never]
  ? unknown
  : {
      readonly relationKeyError:
        | RelationKeyError<Manifest, NonNullable<Manifest['relations']>[number]>
        | AggregateKeyError<Manifest>;
    };

/**
 * Infer persisted data fields from the schema definition, as reads return
 * them. The primary key `id` and fields declared with `notNull()` are always
 * present; writes take `Partial` data, so those fields stay optional there.
 */
export type InferData<Schema extends Record<string, ModelSchemaField>> = {
  -readonly [K in keyof Schema as Schema[K] extends { isVirtual: true }
    ? never
    : K]: Schema[K] extends {
    validate(value: unknown): infer T;
  }
    ? K extends 'id'
      ? NonNullable<T>
      : Schema[K] extends { isNotNull: true }
        ? NonNullable<T>
        : T
    : unknown;
};

/**
 * Infer TVirtual type from schema definition
 * Extracts only fields marked as virtual
 */
export type InferVirtual<Schema extends Record<string, ModelSchemaField>> = {
  -readonly [K in keyof Schema as Schema[K] extends { isVirtual: true }
    ? K
    : never]: Schema[K] extends { validate(value: unknown): infer T } ? T : unknown;
};

/**
 * Helper to get virtual fields for a manifest.
 * Exported for use in create-model.ts to ensure type consistency.
 *
 * Note: Relation field types are added via intersection pattern when defining
 * the final instance type, not inferred from the manifest. This avoids
 * circular type errors for bidirectional relations.
 */
export type ManifestVirtualFields<Manifest extends ModelManifest> = InferVirtual<
  Manifest['schema']
>;

/**
 * Infer instance type from manifest
 * Returns VersionedModelInstance if hasRevisions is true, otherwise ModelInstance
 * Includes both schema virtuals and typed relation fields.
 */
export type InferInstance<Manifest extends ModelManifest> = Manifest['hasRevisions'] extends true
  ? VersionedModelInstance<InferData<Manifest['schema']>, ManifestVirtualFields<Manifest>> &
      ExtractInstanceMethods<Manifest> &
      ExpressionFieldCarrier<InferExpressions<Manifest>>
  : ModelInstance<InferData<Manifest['schema']>, ManifestVirtualFields<Manifest>> &
      ExtractInstanceMethods<Manifest> &
      ExpressionFieldCarrier<InferExpressions<Manifest>>;

/** Selectable data of the target of a manifest's relation, if typed. */
type ManifestRelationTargetData<Manifest extends ModelManifest, Relation> = Extract<
  NonNullable<Manifest['relations']>[number],
  { name: Relation }
> extends { target: () => infer Target }
  ? SelectableModelData<Target>
  : never;

type AggregateValue<
  Manifest extends ModelManifest,
  Declaration,
> = Declaration extends RelationAggregateType<infer Fn, infer Relation, infer Field>
  ? Fn extends 'COUNT'
    ? number
    : Fn extends 'SUM' | 'AVG'
      ? number | null
      : [ManifestRelationTargetData<Manifest, Relation>] extends [never]
        ? unknown
        : Field extends keyof ManifestRelationTargetData<Manifest, Relation>
          ? NonNullable<ManifestRelationTargetData<Manifest, Relation>[Field]> | null
          : unknown
  : unknown;

/** Value types of a manifest's expression fields. */
export type InferExpressions<Manifest extends ModelManifest> = {
  -readonly [K in keyof NonNullable<Manifest['expressions']>]: NonNullable<
    Manifest['expressions']
  >[K] extends ExpressionType<infer TValue>
    ? TValue
    : AggregateValue<Manifest, NonNullable<Manifest['expressions']>[K]>;
};

/** Relations an aggregate can use: declared to-many relations. */
type AggregateRelationName<Manifest extends ModelManifest> = Extract<
  NonNullable<Manifest['relations']>[number] extends infer Relation
    ? Relation extends { name: infer Name extends string }
      ? IsToOne<Manifest, Relation> extends true
        ? never
        : Name
      : never
    : never,
  string
>;

type AggregateKeyError<Manifest extends ModelManifest> = {
  [K in keyof NonNullable<Manifest['expressions']>]: NonNullable<
    Manifest['expressions']
  >[K] extends RelationAggregateType<infer Fn, infer Relation, infer Field>
    ? Relation extends AggregateRelationName<Manifest>
      ? Fn extends 'COUNT'
        ? never
        : [ManifestRelationTargetData<Manifest, Relation>] extends [never]
          ? never
          : Field extends keyof ManifestRelationTargetData<Manifest, Relation>
            ? Fn extends 'SUM' | 'AVG'
              ? NonNullable<ManifestRelationTargetData<Manifest, Relation>[Field]> extends number
                ? never
                : `Expression '${K & string}': ${Fn & string} requires a numeric field; '${Field & string}' is not numeric`
              : never
            : `Expression '${K & string}': '${Field & string}' is not a field of relation '${Relation}'`
      : `Expression '${K & string}': '${Relation}' is not a to-many relation of this model`
    : never;
}[keyof NonNullable<Manifest['expressions']>];

type CreateFromRowStatic<Manifest extends ModelManifest> = {
  createFromRow(row: JsonObject): InferInstance<Manifest>;
};

/**
 * Infer constructor type from manifest
 * Returns VersionedModelConstructor if hasRevisions is true, otherwise ModelConstructor
 */
export type InferConstructor<Manifest extends ModelManifest> = Manifest['hasRevisions'] extends true
  ? VersionedModelConstructor<
      InferData<Manifest['schema']>,
      ManifestVirtualFields<Manifest>,
      VersionedModelInstance<InferData<Manifest['schema']>, ManifestVirtualFields<Manifest>> &
        ExtractInstanceMethods<Manifest> &
        ExpressionFieldCarrier<InferExpressions<Manifest>>,
      InferRelationNames<Manifest>,
      InferToOneData<Manifest>,
      InferBatchData<Manifest>
    > &
      ExtractStaticMethods<Manifest> &
      CreateFromRowStatic<Manifest>
  : ModelConstructor<
      InferData<Manifest['schema']>,
      ManifestVirtualFields<Manifest>,
      ModelInstance<InferData<Manifest['schema']>, ManifestVirtualFields<Manifest>> &
        ExtractInstanceMethods<Manifest> &
        ExpressionFieldCarrier<InferExpressions<Manifest>>,
      InferRelationNames<Manifest>,
      InferToOneData<Manifest>,
      InferBatchData<Manifest>,
      Manifest['hasRevisions']
    > &
      ExtractStaticMethods<Manifest> &
      CreateFromRowStatic<Manifest>;
