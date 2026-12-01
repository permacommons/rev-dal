import { compileExpression, RelationAggregateType } from './expression.js';
import { createFilterWhereStatics } from './filter-where.js';
import {
  getModelHandleColumns,
  getModelHandleHasRevisions,
  getModelHandleTableName,
  getRegisteredModel,
  registerModelHandle,
} from './model-handle.js';
import type { InitializeModelOptions } from './model-initializer.js';
import { initializeModel } from './model-initializer.js';
import type {
  EmptyStaticMethods,
  InferConstructor,
  InferData,
  InferInstance,
  ManifestVirtualFields,
  ModelManifest,
  RelationKeyCheck,
} from './model-manifest.js';
import { getAllManifests, getManifest, registerManifest } from './model-registry.js';
import type { DataAccessLayer, InstanceMethod, JsonObject } from './model-types.js';
import revision from './revision.js';

const filterWhereStaticsByTable = new Map<string, ReturnType<typeof createFilterWhereStatics>>();

interface CreateModelOptions {
  staticProperties?: Record<string, unknown>;
}

type EmptyRecord = Record<never, never>;
type EmptyInstanceMethods = Record<never, InstanceMethod>;
type MethodRecord = Record<string, (...args: unknown[]) => unknown>;

type ModelConstructorWithStatics<
  Manifest extends ModelManifest,
  ExtraStatics extends Record<string, unknown> = EmptyRecord,
> = InferConstructor<Manifest> & ExtraStatics;

/**
 * Merge additional static/instance methods into a manifest type.
 *
 * This is used when you define methods separately from the manifest
 * (e.g., in models/*.ts files) and need to combine them.
 *
 * The conditional checks handle the case where no methods are provided
 * (empty objects) by using `unknown` to avoid adding empty properties.
 *
 * Uses intersection to preserve the original manifest's relations type.
 */
type MergeManifestMethods<
  Manifest extends ModelManifest,
  StaticMethods extends object,
  InstanceMethods extends object,
> = Manifest &
  (keyof StaticMethods extends never ? unknown : { staticMethods: StaticMethods }) &
  (keyof InstanceMethods extends never ? unknown : { instanceMethods: InstanceMethods });

/**
 * Initialize a model from its manifest
 * Called by bootstrap after DAL is ready
 *
 * @param manifest - Model manifest definition
 * @param dal - DAL instance to use
 * @returns Initialized model constructor
 */
function initializeFromManifest<Manifest extends ModelManifest>(
  manifest: Manifest,
  dal: DataAccessLayer
): InferConstructor<Manifest> {
  type Data = InferData<Manifest['schema']>;
  type Virtual = ManifestVirtualFields<Manifest>;
  type Instance = InferInstance<Manifest>;

  // Extract relation definitions, resolving target functions to targetTable
  // strings and defaulting revision guards from the target manifest
  const relationDefinitions = manifest.relations
    ? manifest.relations.map(relation => {
        const { target, ...rest } = relation;

        if (rest.targetTable != null || typeof target !== 'function') return rest;

        const targetModel = (target as () => unknown)() as
          | { tableName?: unknown }
          | null
          | undefined;
        const targetTable = getModelHandleTableName(targetModel) ?? targetModel?.tableName;
        if (typeof targetTable !== 'string' || !targetTable) {
          throw new TypeError(
            `Relation '${rest.name}' target() must return a model with a table name.`
          );
        }

        const targetHasRevisions =
          getModelHandleHasRevisions(targetModel) ?? getManifest(targetTable)?.hasRevisions;
        if (rest.hasRevisions === true && targetHasRevisions === false) {
          throw new TypeError(
            `Relation '${rest.name}' on '${manifest.tableName}' declares hasRevisions: true, ` +
              `but its target '${targetTable}' has no revisions.`
          );
        }
        const hasRevisions = rest.hasRevisions ?? targetHasRevisions;

        // targetKey names a field of the target; resolve it to its column.
        const targetColumns =
          getModelHandleColumns(targetModel) ?? getManifest(targetTable)?.camelToSnake;
        // An omitted targetKey is the target's id field, which may be mapped too.
        const targetColumn = rest.targetColumn ?? targetColumns?.[rest.targetKey ?? 'id'];
        const resolved = targetColumn === undefined ? rest : { ...rest, targetColumn };
        return hasRevisions === undefined
          ? { ...resolved, targetTable }
          : { ...resolved, targetTable, hasRevisions };
      })
    : null;

  // Convert manifest to initializeModel options format
  const options: InitializeModelOptions<Data, Virtual, Instance> = {
    dal,
    baseTable: manifest.tableName,
    schema: manifest.schema,
    withRevision: manifest.hasRevisions
      ? {
          static: ['createFirstRevision', 'getNotStaleOrDeleted', 'getMultipleNotStaleOrDeleted'],
          instance: ['deleteAllRevisions'],
        }
      : false,
    relations: relationDefinitions,
    views: manifest.views || undefined,
  };

  if (manifest.camelToSnake) {
    options.camelToSnake = manifest.camelToSnake;
  }

  if (manifest.staticMethods) {
    options.staticMethods = manifest.staticMethods as InitializeModelOptions<
      Data,
      Virtual,
      Instance
    >['staticMethods'];
  }

  if (manifest.instanceMethods) {
    options.instanceMethods = manifest.instanceMethods as Record<string, InstanceMethod<Instance>>;
  }

  // Check expression declarations before initializeModel() registers the
  // model, so a failing declaration leaves no partial registry entry behind.
  if (manifest.expressions) {
    assertExpressionDeclarations(manifest);
  }

  const { model, isNew } = initializeModel<Data, Virtual, Instance>(options);
  if (isNew && manifest.expressions) {
    const runtime = model as unknown as {
      defineExpression(name: string, declaration: unknown): void;
    };
    for (const [name, declaration] of Object.entries(manifest.expressions)) {
      runtime.defineExpression(name, declaration);
    }
  }

  const filterStatics = filterWhereStaticsByTable.get(manifest.tableName);
  if (filterStatics) {
    Object.assign(model as Record<string, unknown>, filterStatics);
  }

  if (!Object.hasOwn(model, 'createFromRow')) {
    Object.defineProperty(model, 'createFromRow', {
      value(row: JsonObject) {
        const runtime = model as InferConstructor<Manifest> & {
          _createInstance?: (data: JsonObject) => InferInstance<Manifest>;
        };

        if (typeof runtime._createInstance !== 'function') {
          throw new Error(
            `Model "${manifest.tableName}" does not expose _createInstance; bootstrap may be incomplete.`
          );
        }

        return runtime._createInstance(row);
      },
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  return model as InferConstructor<Manifest>;
}

/**
 * Validate a manifest's expression declarations against its own schema and
 * relations, the same checks `Model.defineExpression()` applies.
 */
function assertExpressionDeclarations(manifest: ModelManifest): void {
  const schema: Record<string, { isVirtual?: boolean; isSensitive?: boolean }> = {
    ...manifest.schema,
    ...(manifest.hasRevisions ? (revision.getSchema() as Record<string, object>) : {}),
  };
  const relations = new Set((manifest.relations ?? []).map(relation => relation.name));
  for (const [name, declaration] of Object.entries(manifest.expressions ?? {})) {
    if (Object.hasOwn(schema, name) || relations.has(name)) {
      throw new TypeError(
        `Expression field '${name}' on '${manifest.tableName}' clashes with a field or relation.`
      );
    }
    if (declaration instanceof RelationAggregateType) {
      if (!relations.has(declaration.relation)) {
        throw new TypeError(
          `Expression field '${name}' aggregates '${declaration.relation}', which is not a declared relation of '${manifest.tableName}'.`
        );
      }
    } else {
      compileExpression(name, declaration, { schema, _getDbFieldName: field => field });
    }
  }
}

/**
 * Create a lazy proxy for a model manifest. This is the internal implementation
 * used by defineModel(). The proxy forwards all property access to the initialized
 * model from the DAL registry.
 *
 * @param manifest - Model manifest definition
 * @param options - Optional static properties to attach
 * @returns Typed model proxy constructor
 *
 * @internal Most code should use defineModel() instead
 */
export function createModelProxy<Manifest extends ModelManifest>(
  manifest: Manifest,
  options: CreateModelOptions = {}
): InferConstructor<Manifest> {
  // Register the manifest in the global registry
  registerManifest(manifest);

  const filterWhereStatics = createFilterWhereStatics(manifest);
  filterWhereStaticsByTable.set(manifest.tableName, filterWhereStatics);

  const providedStatic = options.staticProperties ?? {};

  type Data = InferData<Manifest['schema']>;
  type Virtual = ManifestVirtualFields<Manifest>;

  const getModel = () => {
    return getRegisteredModel<Data, Virtual>(manifest.tableName) as InferConstructor<Manifest> & {
      _createInstance?: (row: JsonObject) => InferInstance<Manifest>;
    };
  };

  const createFromRow = (row: JsonObject): InferInstance<Manifest> => {
    const model = getModel();
    if (typeof model._createInstance !== 'function') {
      throw new Error(
        `Model "${manifest.tableName}" does not expose _createInstance; bootstrap may be incomplete.`
      );
    }
    return model._createInstance(row);
  };

  const staticProperties = { ...filterWhereStatics, ...providedStatic, createFromRow };
  const staticPropertyKeys = new Set(Object.keys(staticProperties));

  // Create a function target so the proxy can be used as a constructor
  function TargetConstructor(this: unknown) {
    // Intentionally empty: runtime constructor is provided by initialized model.
  }

  const target = TargetConstructor as unknown as InferConstructor<Manifest>;

  for (const [prop, value] of Object.entries(staticProperties)) {
    Object.defineProperty(target, prop, {
      value,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  // Return a proxy that forwards to the initialized model
  // Model will be initialized by bootstrap before any app code runs
  const proxy = new Proxy(target, {
    get(_target, prop: string | symbol) {
      if (staticPropertyKeys.has(String(prop))) {
        return Reflect.get(target, prop);
      }

      const model = getModel();

      // Access the property on the model
      const value = (model as unknown as Record<string | symbol, unknown>)[prop];

      // Bind methods to the model instance
      if (typeof value === 'function') {
        return value.bind(model);
      }

      return value;
    },

    // Support for 'new' operator
    construct(_target, args): object {
      const model = getModel();
      return new (model as new (...args: unknown[]) => unknown)(...args) as object;
    },
  });

  registerModelHandle(proxy, manifest.tableName, {
    hasRevisions: Boolean(manifest.hasRevisions),
    camelToSnake: manifest.camelToSnake ?? {},
  });
  return proxy;
}

/**
 * Initialize all registered manifest-based models
 * Called by bootstrap after DAL is connected
 *
 * @param dal - Connected DAL instance
 */
export function initializeManifestModels(dal: DataAccessLayer): void {
  const manifests = getAllManifests();

  for (const [tableName, manifest] of manifests) {
    // Check if already initialized by checking DAL registry
    try {
      dal.getModel(tableName);
      // Already initialized, skip
      continue;
    } catch {
      // Not initialized yet, proceed
    }

    initializeFromManifest(manifest, dal);
  }
}

type KnownProperties<T> = {
  [K in keyof T as string extends K ? never : K]: T[K];
};

type MethodConstructor<T> = KnownProperties<T> &
  (T extends new (...args: infer Args) => infer Instance ? new (...args: Args) => Instance : never);

/**
 * Helper to define static methods with properly typed `this` context.
 *
 * This is a zero-cost abstraction - at runtime it just returns the methods object.
 * At compile-time, it provides TypeScript with ThisType<InferConstructor<Manifest> & Methods>
 * so that `this` inside your methods is correctly typed as the model constructor.
 *
 * @param manifest - Model manifest to derive types from
 * @param methods - Static methods with `this` bound to the model constructor
 * @returns The methods object with preserved typing
 *
 * @example
 * const reviewStaticMethods = defineStaticMethods(reviewManifest, {
 *   async create(this: ReviewModel, data: ReviewInputObject) {
 *     // `this` is fully typed as ReviewModel
 *     const thing = await this.findOrCreateThing(data);
 *     return this.createFirstRevision(...);
 *   }
 * });
 */
export function defineStaticMethods<Manifest extends ModelManifest, Methods extends object>(
  _manifest: Manifest,
  methods: Methods & ThisType<MethodConstructor<InferConstructor<Manifest>> & Methods>
): Methods {
  return methods;
}

// Method bivariance preserves explicit parameter annotations while supplying
// unknown for unannotated parameters in strict consumers.
type ContextualInstanceMethod = { call(...args: unknown[]): unknown }['call'];

/**
 * Helper to define instance methods with properly typed `this` context.
 *
 * This is a zero-cost abstraction - at runtime it just returns the methods object.
 * The model schema supplies fields on `this`, and unannotated parameters are
 * unknown. Sibling method names are available on `this` while the object is
 * being inferred. The returned map preserves the inferred method signatures.
 *
 * @param manifest - Model manifest to derive types from
 * @param methods - Instance methods with `this` bound to model instances
 * @returns The methods object with preserved typing
 *
 * @example
 * const reviewInstanceMethods = defineInstanceMethods(reviewManifest, {
 *   populateUserInfo(this: ReviewInstance, user: UserAccessContext) {
 *     // `this` is fully typed as ReviewInstance
 *     if (user.id === this.createdBy) {
 *       this.userIsAuthor = true;
 *     }
 *   }
 * });
 */
export function defineInstanceMethods<
  Manifest extends ModelManifest,
  Methods extends Record<Names, ContextualInstanceMethod>,
  Names extends PropertyKey = keyof Methods,
>(
  _manifest: Manifest,
  methods: Methods &
    Record<Names, ContextualInstanceMethod> &
    ThisType<KnownProperties<InferInstance<Manifest>> & Record<Names, (...args: unknown[]) => any>>
): Methods {
  return methods;
}

/**
 * Convenience wrapper around {@link createModelProxy} that preserves manifest-derived
 * typing while layering on additional statics in a type-safe manner.
 *
 * This is purely a TypeScript ergonomic helper. At runtime it forwards directly
 * to {@link createModelProxy}, ensuring the emitted JavaScript stays unchanged.
 *
 * @param manifest - Model manifest definition
 * @returns Typed model constructor
 */
export function defineModel<Manifest extends ModelManifest>(
  manifest: Manifest & RelationKeyCheck<Manifest>
): ModelConstructorWithStatics<Manifest>;
export function defineModel<
  Manifest extends ModelManifest,
  ExtraStatics extends Record<string, unknown> = EmptyRecord,
  StaticMethods extends object = EmptyStaticMethods,
  InstanceMethods extends Record<string, InstanceMethod> = EmptyInstanceMethods,
>(
  manifest: Manifest & RelationKeyCheck<Manifest>,
  options?: {
    statics?: ExtraStatics;
    staticMethods?: StaticMethods;
    instanceMethods?: InstanceMethods;
  }
): ModelConstructorWithStatics<
  MergeManifestMethods<Manifest, StaticMethods, InstanceMethods>,
  ExtraStatics
>;
export function defineModel<
  Manifest extends ModelManifest,
  ExtraStatics extends Record<string, unknown> = EmptyRecord,
  StaticMethods extends object = EmptyStaticMethods,
  InstanceMethods extends Record<string, InstanceMethod> = EmptyInstanceMethods,
>(
  manifest: Manifest & RelationKeyCheck<Manifest>,
  options?: {
    statics?: ExtraStatics;
    staticMethods?: StaticMethods;
    instanceMethods?: InstanceMethods;
  }
): ModelConstructorWithStatics<
  MergeManifestMethods<Manifest, StaticMethods, InstanceMethods>,
  ExtraStatics
> {
  const extraStatics = options?.statics;

  const manifestWithMethods = {
    ...manifest,
    ...(options?.staticMethods ? { staticMethods: options.staticMethods } : {}),
    ...(options?.instanceMethods ? { instanceMethods: options.instanceMethods } : {}),
  } as MergeManifestMethods<Manifest, StaticMethods, InstanceMethods>;

  const model = createModelProxy(manifestWithMethods, {
    staticProperties: extraStatics,
  });

  return model as ModelConstructorWithStatics<
    MergeManifestMethods<Manifest, StaticMethods, InstanceMethods>,
    ExtraStatics
  >;
}

/**
 * Convenience helper to infer instance type from a manifest with additional instance methods.
 *
 * This is much cleaner than manually calling InferInstance<MergeManifestMethods<...>>.
 * Use this in your manifest file to define the instance type.
 *
 * @template Manifest - The model manifest
 * @template InstanceMethods - Additional instance methods (optional, defaults to no methods)
 *
 * @example
 * // In models/manifests/review.ts
 * export type ReviewInstance = ManifestInstance<typeof reviewManifest, ReviewInstanceMethods>;
 */
export type ManifestInstance<
  Manifest extends ModelManifest,
  InstanceMethods extends object = Record<never, InstanceMethod>,
> = InferInstance<MergeManifestMethods<Manifest, EmptyStaticMethods, InstanceMethods>>;

/**
 * Convenience helper to infer model constructor type from a manifest with additional methods.
 *
 * This is much cleaner than manually calling InferConstructor<MergeManifestMethods<...>>.
 * Use this in your manifest file to define the model constructor type.
 *
 * @template Manifest - The model manifest
 * @template StaticMethods - Additional static methods (optional, defaults to no methods)
 * @template InstanceMethods - Additional instance methods (optional, defaults to no methods)
 *
 * @example
 * // In models/manifests/review.ts
 * export type ReviewModel = ManifestModel<
 *   typeof reviewManifest,
 *   ReviewStaticMethods,
 *   ReviewInstanceMethods
 * >;
 */
export type ManifestModel<
  Manifest extends ModelManifest,
  StaticMethods extends object = EmptyStaticMethods,
  InstanceMethods extends object = Record<never, InstanceMethod>,
> = InferConstructor<MergeManifestMethods<Manifest, StaticMethods, InstanceMethods>>;

/**
 * Bundle of commonly used manifest-derived types.
 *
 * This keeps manifest files terse by collecting the different inferred types
 * in one place, so authors don't have to declare separate aliases for the
 * base model, base instance, data shape, and virtual fields.
 */
export type ManifestTypes<
  Manifest extends ModelManifest,
  StaticMethods extends object = EmptyStaticMethods,
  InstanceMethods extends object = Record<never, InstanceMethod>,
  RelationFields extends object = Record<never, never>,
> = {
  /**
   * Instance type including any relation fields added via intersection.
   */
  Instance: ManifestInstance<Manifest, InstanceMethods> & RelationFields;
  /**
   * Model constructor type including additional static/instance methods.
   */
  Model: ManifestModel<Manifest, StaticMethods, InstanceMethods>;
  /**
   * Base model constructor type without custom statics/instance methods.
   */
  BaseModel: InferConstructor<Manifest>;
  /**
   * Base instance type without custom instance methods or relations.
   */
  BaseInstance: InferInstance<Manifest>;
  /**
   * Persisted data shape inferred from the schema.
   */
  Data: InferData<Manifest['schema']>;
  /**
   * Virtual fields inferred from the schema.
   */
  Virtual: ManifestVirtualFields<Manifest>;
};

/**
 * Bundle convenience that keeps manifest files terse without circular aliases.
 *
 * Provide the relation fields and the raw static/instance method maps, and
 * this helper derives the typed instance/model along with data/virtual shapes.
 */
export type ManifestBundle<
  Manifest extends ModelManifest,
  RelationFields extends object = Record<never, never>,
  StaticMethods extends MethodRecord = EmptyRecord,
  InstanceMethods extends Record<string, InstanceMethod> = EmptyInstanceMethods,
> = ManifestTypes<Manifest, StaticMethods, InstanceMethods, RelationFields> & {
  /**
   * Instance methods with correctly typed `this` context.
   */
  InstanceMethods: InstanceMethodsFrom<Manifest, InstanceMethods, RelationFields>;
  /**
   * Static methods with correctly typed `this` context.
   */
  StaticMethods: StaticMethodsFrom<Manifest, StaticMethods, InstanceMethods, RelationFields>;
};

/**
 * Map a methods object to include the correct `this` type for model statics.
 *
 * This lets manifest authors describe their method signatures without
 * manually repeating `this: ModelType` on every function. The returned type
 * still exposes the fully-typed `this` context to callers.
 */
export type StaticMethodsFrom<
  Manifest extends ModelManifest,
  Methods extends MethodRecord,
  InstanceMethods extends Record<string, InstanceMethod> = EmptyInstanceMethods,
  RelationFields extends object = Record<never, never>,
> = {
  [K in keyof Methods]: (
    this: ManifestTypes<Manifest, Methods, InstanceMethods, RelationFields>['Model'] & Methods,
    ...args: Parameters<Methods[K]>
  ) => ReturnType<Methods[K]>;
};

/**
 * Map a methods object to include the correct `this` type for model instances.
 *
 * Similar to {@link StaticMethodsFrom}, but targets instance methods so they
 * receive the fully-typed instance (including relation fields) as their
 * `this` context without extra boilerplate.
 */
export type InstanceMethodsFrom<
  Manifest extends ModelManifest,
  Methods extends Record<string, InstanceMethod>,
  RelationFields extends object = Record<never, never>,
> = {
  [K in keyof Methods]: (
    this: ManifestTypes<Manifest, EmptyStaticMethods, Methods, RelationFields>['Instance'] &
      Methods,
    ...args: Parameters<Methods[K]>
  ) => ReturnType<Methods[K]>;
};

export type { ModelConstructorWithStatics, MergeManifestMethods };
