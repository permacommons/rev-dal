import type {
  InferConstructor,
  InferData,
  InferInstance,
  ManifestVirtualFields,
  ModelManifest,
  RelationKeyCheck,
} from './model-manifest.js';
import type { JsonObject, ModelConstructor, ModelInstance } from './model-types.js';

type BootstrapModule = {
  getModel<TRecord extends JsonObject = JsonObject, TVirtual extends JsonObject = JsonObject>(
    name: string
  ): ModelConstructor<TRecord, TVirtual> | null;
};

type BootstrapResolver = () => BootstrapModule;

// Handles are proxies whose property reads go through the bootstrap resolver,
// so what is known about their target (its table name and, for handles created
// from a manifest, whether it has revisions) is tracked here, keyed by the
// proxy itself.
type ModelHandleInfo = {
  tableName: string;
  hasRevisions?: boolean;
  camelToSnake?: Readonly<Record<string, string>>;
};
type ModelHandleOptions = Omit<ModelHandleInfo, 'tableName'>;
const handleInfo = new WeakMap<object, ModelHandleInfo>();

/**
 * Record the table name a model handle refers to, so DAL instances can resolve
 * it without consulting the bootstrap resolver.
 * @param handle Proxy returned to callers.
 * @param tableName Manifest table name or registry key.
 * @param options.hasRevisions Whether the target manifest has revisions, when known.
 * @param options.camelToSnake The target manifest's field-to-column mapping, when known.
 * @internal
 */
export function registerModelHandle(
  handle: object,
  tableName: string,
  options: ModelHandleOptions = {}
): void {
  const info: ModelHandleInfo = { tableName };
  if (options.hasRevisions !== undefined) info.hasRevisions = options.hasRevisions;
  if (options.camelToSnake !== undefined) info.camelToSnake = options.camelToSnake;
  handleInfo.set(handle, info);
}

/**
 * Return the table name recorded for a model handle without touching its
 * proxy traps.
 * @param value Candidate handle.
 * @returns The recorded table name, or undefined for anything else.
 * @internal
 */
export function getModelHandleTableName(value: unknown): string | undefined {
  return getModelHandleInfo(value)?.tableName;
}

/**
 * Return whether the model a handle refers to has revisions, without touching
 * its proxy traps.
 * @param value Candidate handle.
 * @returns The target manifest's `hasRevisions`, or undefined when unknown.
 * @internal
 */
export function getModelHandleHasRevisions(value: unknown): boolean | undefined {
  return getModelHandleInfo(value)?.hasRevisions;
}

/**
 * Return the field-to-column mapping of the manifest a handle refers to,
 * without touching its proxy traps.
 * @param value Candidate handle.
 * @returns The manifest's `camelToSnake`, `{}` when it has none, or undefined when unknown.
 * @internal
 */
export function getModelHandleColumns(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  return getModelHandleInfo(value)?.camelToSnake;
}

function getModelHandleInfo(value: unknown): ModelHandleInfo | undefined {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return undefined;
  }
  return handleInfo.get(value);
}

let bootstrapResolver: BootstrapResolver = () => {
  throw new Error(
    'DAL bootstrap resolver not configured. Import bootstrap/dal.ts before using model handles.'
  );
};

/**
 * Register a callback that returns the bootstrap module exports. Consumers use
 * this indirection so models can lazy-load handles without creating cycles.
 * @param resolver Function that resolves the bootstrap API when invoked.
 */
export function setBootstrapResolver(resolver: BootstrapResolver): void {
  if (typeof resolver !== 'function') {
    throw new Error('setBootstrapResolver expects a function');
  }
  bootstrapResolver = resolver;
}

function getBootstrapModule(): BootstrapModule {
  const module = bootstrapResolver();
  if (!module) {
    throw new Error('bootstrap/dal resolver did not return a module');
  }
  return module;
}

/**
 * Look up a registered model by table name using the bootstrap resolver.
 * Used by both model handles and the createModel proxy system.
 * @param tableName Table name or registry key to look up.
 * @returns The registered model constructor.
 * @throws Error if model not found or bootstrap not initialized.
 */
export function getRegisteredModel<
  TRecord extends JsonObject = JsonObject,
  TVirtual extends JsonObject = JsonObject,
>(tableName: string): ModelConstructor<TRecord, TVirtual> {
  const { getModel } = getBootstrapModule();
  const model = getModel<TRecord, TVirtual>(tableName);
  if (!model) {
    throw new Error(`${tableName} model not registered. Ensure DAL is initialized.`);
  }
  return model as ModelConstructor<TRecord, TVirtual>;
}

type ModelHandle<
  TRecord extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends ModelInstance<TRecord, TVirtual>,
> = Partial<ModelConstructor<TRecord, TVirtual, TInstance>> & Record<string | symbol, unknown>;

const CORE_METHODS = [
  'get',
  'create',
  'save',
  'delete',
  'run',
  'createFirstRevision',
  'getNotStaleOrDeleted',
  'getMultipleNotStaleOrDeleted',
] as const;

/**
 * Build a proxy object that forwards calls to the live model constructor while
 * providing optional static helpers. Used internally for creating cross-model
 * references without circular imports.
 * @param tableName Table name or registry key for the target model.
 * @param staticMethods Optional method overrides that fall back to the live model.
 * @param staticProperties Optional properties exposed before the model is resolved.
 * @returns Proxy reference that mirrors the runtime model API.
 */
export function createModelReference<
  TRecord extends JsonObject,
  TVirtual extends JsonObject = JsonObject,
  TInstance extends ModelInstance<TRecord, TVirtual> = ModelInstance<TRecord, TVirtual>,
>(
  tableName: string,
  staticMethods: Record<string, (...args: unknown[]) => unknown> = {},
  staticProperties: Record<string, unknown> = {}
): ModelHandle<TRecord, TVirtual, TInstance> {
  const handle: Record<string | symbol, unknown> = {};

  // Local helper to avoid repeating the type cast throughout this function
  function _getModel(): ModelConstructor<TRecord, TVirtual, TInstance> {
    return getRegisteredModel<TRecord, TVirtual>(tableName) as unknown as ModelConstructor<
      TRecord,
      TVirtual,
      TInstance
    >;
  }

  for (const methodName of CORE_METHODS) {
    handle[methodName] = (...args: unknown[]) => {
      const model = _getModel();
      const method = model[methodName as keyof typeof model];
      if (typeof method === 'function') {
        return method.apply(model, args);
      }
      throw new Error(`Method ${methodName} not available on ${tableName} model`);
    };
  }

  for (const [methodName, method] of Object.entries(staticMethods)) {
    handle[methodName] = (...args: unknown[]) => {
      const model = _getModel();
      const targetMethod = model[methodName as keyof typeof model];
      if (typeof targetMethod === 'function') {
        return targetMethod.apply(model, args);
      }
      if (typeof method === 'function') {
        return method.apply(model, args);
      }
      throw new Error(`Method ${methodName} not available on ${tableName} model`);
    };
  }

  for (const [propName, value] of Object.entries(staticProperties)) {
    Object.defineProperty(handle, propName, {
      get() {
        const model = _getModel();
        if (propName in model) {
          return model[propName as keyof typeof model];
        }
        return value;
      },
      enumerable: true,
      configurable: false,
    });
  }

  const proxy = new Proxy(handle, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver);
      }

      try {
        const model = _getModel();
        const value = model[prop as keyof typeof model];
        if (typeof value === 'function') {
          return (...args: unknown[]) =>
            (value as (...args: unknown[]) => unknown).apply(model, args);
        }
        return value;
      } catch {
        return undefined;
      }
    },
    has(target, prop) {
      if (Reflect.has(target, prop)) {
        return true;
      }

      if (prop === 'initializeModel') {
        return true;
      }

      try {
        const model = _getModel();
        return prop in model;
      } catch {
        return false;
      }
    },
  }) as ModelHandle<TRecord, TVirtual, TInstance>;

  registerModelHandle(proxy, tableName);
  return proxy;
}

type StaticMethodsMap = Record<string, (...args: unknown[]) => unknown>;
type StaticPropertiesMap = Record<string, unknown>;

/**
 * Create a typed reference to another model using its manifest. This allows
 * models to reference each other without importing their full runtime code,
 * avoiding circular dependency issues.
 * @param manifest The model manifest to reference
 * @param staticMethods Optional static method overrides
 * @param staticProperties Optional static property overrides
 * @returns Typed model reference that resolves at runtime via bootstrap
 */
export function referenceModel<
  Manifest extends ModelManifest,
  Methods extends StaticMethodsMap = {},
  Properties extends StaticPropertiesMap = {},
>(
  manifest: Manifest & RelationKeyCheck<Manifest>,
  staticMethods?: Methods,
  staticProperties?: Properties
): InferConstructor<Manifest> & Methods & Properties {
  type Data = InferData<Manifest['schema']>;
  type Virtual = ManifestVirtualFields<Manifest>;
  type Instance = InferInstance<Manifest>;

  const resolvedMethods = (staticMethods ?? {}) as StaticMethodsMap;
  const resolvedProperties = (staticProperties ?? {}) as StaticPropertiesMap;

  const handle = createModelReference<Data, Virtual, Instance>(
    manifest.tableName,
    resolvedMethods,
    resolvedProperties
  );
  registerModelHandle(handle, manifest.tableName, {
    hasRevisions: Boolean(manifest.hasRevisions),
    camelToSnake: manifest.camelToSnake ?? {},
  });

  return handle as InferConstructor<Manifest> & Methods & Properties;
}

const modelHandleModule = {
  setBootstrapResolver,
  getRegisteredModel,
  createModelReference,
  referenceModel,
};

export default modelHandleModule;
