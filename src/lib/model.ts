import isUUID from 'is-uuid';
import { cloneRowValue } from './clone.js';
import { convertPostgreSQLError, DocumentNotFound, RevisionConflictError } from './errors.js';
import {
  type CompiledExpression,
  compileExpression,
  compileRelationAggregate,
  RelationAggregateType,
} from './expression.js';
import type {
  DataAccessLayer,
  DeleteOptions,
  GetOptions,
  InsertIfAbsentOptions,
  JsonObject,
  ModelConstructor,
  ModelInstance,
  ModelInstanceCore,
  ModelViewBuilder,
  ModelViewDefinition,
  ModelViewFetchOptions,
  ReadOptions,
  RevisionActor,
  RevisionMetadata,
  SaveOptions,
  UpsertOptions,
} from './model-types.js';
import { fieldNameList } from './query/options.js';
import QueryBuilder from './query-builder.js';
import type { ModelConstructorLike } from './revision.js';
import revision from './revision.js';
import { columnReference } from './sql-identifiers.js';
import { SqlResultColumns } from './sql-results.js';
import { assertTransactionClient, type QueryExecutor, runInTransaction } from './transaction.js';

/**
 * Shape each manifest schema entry must satisfy. The type system extracts the
 * validated value via `validate`, while the other flags drive runtime behaviour
 * (virtual fields, defaults, sensitivity, etc.).
 */
export interface ModelSchemaField<TValue = unknown> {
  validate(value: unknown, fieldName?: string): TValue;
  isVirtual?: boolean;
  isSensitive?: boolean;
  hasDefault?: boolean;
  defaultValue?: TValue | (() => TValue);
  getDefault?: () => TValue;
}

/**
 * Normalised schema map used by the DAL. Keys are camelCase property names,
 * values are {@link ModelSchemaField} descriptors that may represent stored or
 * virtual fields. Typing ensures the runtime schema remains compatible with
 * the inferred `TData`/`TVirtual` shapes.
 */
export type ModelSchema<TData extends JsonObject, TVirtual extends JsonObject> = Record<
  string,
  ModelSchemaField<(TData & TVirtual)[keyof (TData & TVirtual)] | unknown>
>;

/**
 * Declarative description of a many-to-many through relation used when
 * normalising relation metadata.
 */
export interface ThroughRelationConfig extends JsonObject {
  table: string;
  sourceColumn: string;
  targetColumn: string;
  sourceCondition?: unknown;
  targetCondition?: unknown;
}

/**
 * Fully normalised relation definition stored on the runtime model. All
 * optional shorthand fields are expanded so the query builder can rely on a
 * consistent shape.
 */
export interface NormalizedRelationConfig extends JsonObject {
  targetTable: string;
  targetModelKey: string;
  sourceColumn: string;
  targetColumn: string;
  hasRevisions: boolean;
  cardinality: 'one' | 'many';
  isArray: boolean;
  through: ThroughRelationConfig | null;
  joinType: 'through' | 'direct';
  condition: unknown;
}

type RevisionHandlerName = 'newRevision' | 'deleteAllRevisions';

type RevisionHandlerMap<TInstance extends ModelInstanceCore<JsonObject, JsonObject>> = Partial<
  Record<RevisionHandlerName, { method(this: TInstance, ...args: unknown[]): unknown }['method']>
>;

function conflictInsert<TData extends JsonObject, TVirtual extends JsonObject>(
  model: ModelRuntime<TData, TVirtual>,
  data: Partial<TData>,
  options: InsertIfAbsentOptions<TData>,
  operation: string,
  checkAdditionalFields?: (checkField: (field: string) => string) => void
) {
  assertTransactionClient(options.transaction);
  if (Object.hasOwn(model.schema, '_revID')) {
    throw new Error(`${operation} is not supported for revisioned models.`);
  }
  const checkField = (field: string): string => {
    if (!Object.hasOwn(model.schema, field) || model.schema[field].isVirtual) {
      throw new Error(
        `Invalid persisted schema field '${field}' in ${operation === 'Upsert' ? 'upsert' : operation}.`
      );
    }
    return model._getDbFieldName(field);
  };
  const { conflictFields } = options;
  if (
    !Array.isArray(conflictFields) ||
    conflictFields.length === 0 ||
    new Set(conflictFields).size !== conflictFields.length
  ) {
    throw new Error('conflictFields must be a non-empty array of distinct schema fields.');
  }
  const conflictColumns = conflictFields.map(field =>
    columnReference(checkField(field), 'exact-identifier')
  );
  for (const field of Object.keys(data)) checkField(field);
  checkAdditionalFields?.(checkField);
  const instance = new model(data as Partial<TData & TVirtual>) as unknown as Model<
    TData,
    TVirtual
  >;
  instance._validate();
  for (const field of conflictFields) {
    if (instance.getValue(field) == null) {
      throw new Error(`${operation} conflict field '${field}' requires a non-null value.`);
    }
  }
  const fields = Object.keys(model.schema)
    .filter(field => !model.schema[field].isVirtual)
    .map(field => model._getDbFieldName(field))
    .filter(field => instance._data[field] !== undefined);
  return {
    sql: `INSERT INTO ${model.tableName} (${fields.map(field => columnReference(field, 'exact-identifier')).join(', ')})
         VALUES (${fields.map((_, index) => `$${index + 1}`).join(', ')})
         ON CONFLICT (${conflictColumns.join(', ')})`,
    values: fields.map(field => instance._data[field]),
  };
}

/**
 * Base Model class for PostgreSQL DAL
 *
 * Provides CRUD operations, virtual fields, and query building functionality.
 */

/**
 * Deep equality comparison for detecting actual changes in validated values
 * @param a - First value
 * @param b - Second value
 * @returns True if values are deeply equal
 * @private
 */
function deepEqual(a: unknown, b: unknown): boolean {
  // Strict equality check (handles primitives, null, undefined, same reference)
  if (a === b) return true;

  // Different types or one is null/undefined
  if (a == null || b == null || typeof a !== typeof b) return false;

  // Date comparison
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }

  // Array comparison
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  // Object comparison
  if (typeof a === 'object' && typeof b === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);

    if (keysA.length !== keysB.length) return false;

    for (const key of keysA) {
      if (!keysB.includes(key) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }

  // Other types (functions, symbols, etc.) - use strict equality
  return false;
}

/** Column names that are safe to interpolate into SQL. */
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A revision prepared by `newRevision()` and written by the next `save()`:
 * a snapshot of the stored row to archive, and the revision ID the stored row
 * must still have for the save to succeed.
 */
interface PendingRevision {
  archive: Record<string, unknown>;
  expectedRevId: string | null;
}

/** Instance state that a failed transactional save restores. */
interface SaveStateSnapshot {
  data: Record<string, unknown>;
  changed: Set<string>;
  isNew: boolean;
  pendingRevision: PendingRevision | null;
}

/**
 * Base Model class
 */
class Model<TData extends JsonObject = JsonObject, TVirtual extends JsonObject = JsonObject> {
  [key: string]: unknown;
  protected static _fieldMappings: Map<string, string> = new Map();
  protected static _relations: Map<string, NormalizedRelationConfig> = new Map();
  protected static _revisionHandlers?: RevisionHandlerMap<Model<JsonObject, JsonObject>>;

  static schema: ModelSchema<JsonObject, JsonObject>;
  static tableName: string;
  static options: JsonObject;
  static dal: DataAccessLayer;

  public _data: Record<string, unknown>;
  protected _virtualFields: Partial<TVirtual> & JsonObject;
  public _changed: Set<string>;
  public _isNew: boolean;
  public _originalData: Record<string, unknown>;
  public _pendingRevision: PendingRevision | null = null;
  protected static _views: Map<
    string,
    ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, JsonObject>
  > = new Map();
  protected static _expressions: Map<string, CompiledExpression> = new Map();

  protected static get runtime(): ModelRuntime<JsonObject, JsonObject> {
    return this as unknown as ModelRuntime<JsonObject, JsonObject>;
  }

  protected get runtime(): ModelRuntime<TData, TVirtual> {
    return this.constructor as unknown as ModelRuntime<TData, TVirtual>;
  }

  protected _setVirtualField(key: string, value: unknown): void {
    (this._virtualFields as Record<string, unknown>)[key] = value;
  }

  constructor(data: Partial<TData & TVirtual> = {}, _options: JsonObject = {}) {
    this._data = {};
    this._virtualFields = {};
    this._changed = new Set();
    this._isNew = true;
    this._originalData = {}; // Track original values for detecting in-place JSONB modifications

    // Set up property accessors before applying data so setters map correctly
    this._setupPropertyAccessors();

    const initialData = data && typeof data === 'object' ? data : {};

    // Apply schema defaults for missing values
    this._applyDefaults(initialData);

    // Apply provided data using setters to respect mappings and change tracking
    for (const [key, value] of Object.entries(initialData)) {
      this.setValue(key, value);
    }

    // Generate virtual field values (may depend on applied data)
    this.generateVirtualValues();
  }

  /**
   * Register a camelCase to snake_case field mapping
   * @param camelCase - camelCase property name
   * @param snakeCase - snake_case database column name
   */
  static _registerFieldMapping(camelCase: string, snakeCase: string): void {
    this.runtime._fieldMappings.set(camelCase, snakeCase);
  }

  /**
   * Register relation metadata for the model
   * @param name - Relation name
   * @param config - Relation configuration
   */
  static defineRelation(name: string, config: JsonObject): void {
    const runtime = this.runtime;
    if (!name || typeof name !== 'string') {
      throw new Error('Relation name must be a non-empty string');
    }

    // Relation names are used in SQL aliases, so they must be plain identifiers
    if (!SAFE_IDENTIFIER.test(name)) {
      throw new Error(
        `Relation name '${name}' must be a plain identifier (letters, digits and underscores, ` +
          'not starting with a digit).'
      );
    }

    if (!config || typeof config !== 'object') {
      throw new Error(`Relation '${name}' configuration must be an object`);
    }

    if (!runtime._relations || !(runtime._relations instanceof Map)) {
      runtime._relations = new Map();
    }

    const normalizedConfig = this._normalizeRelationConfig(name, config);
    runtime._relations.set(name, normalizedConfig);
  }

  /**
   * Normalize and enrich relation metadata for downstream consumers.
   *
   * @param name - Relation name.
   * @param config - Raw relation configuration.
   * @returns Frozen, normalized relation configuration.
   * @private
   */
  static _normalizeRelationConfig(name: string, config: JsonObject): NormalizedRelationConfig {
    const baseConfig = config && typeof config === 'object' ? { ...config } : {};

    const targetTable = baseConfig.targetTable || baseConfig.table || baseConfig.target;
    if (!targetTable) {
      throw new Error(`Relation '${name}' must define a targetTable or table property.`);
    }

    const targetModelKey = baseConfig.targetModelKey || baseConfig.targetModel || targetTable;

    const rawSource =
      baseConfig.sourceColumn || baseConfig.sourceKey || baseConfig.sourceField || 'id';
    const sourceColumn = this._getDbFieldName(
      typeof rawSource === 'string' ? rawSource : String(rawSource)
    );

    const rawTarget =
      baseConfig.targetColumn || baseConfig.targetKey || baseConfig.targetField || 'id';
    const targetColumn = typeof rawTarget === 'string' ? rawTarget : String(rawTarget);

    const hasRevisions = Boolean(baseConfig.hasRevisions);

    let throughConfig: ThroughRelationConfig | null = null;
    if (baseConfig.through && typeof baseConfig.through === 'object') {
      const rawThrough = baseConfig.through as JsonObject;
      const throughTable = rawThrough.table || rawThrough.name || baseConfig.joinTable;
      if (!throughTable) {
        throw new Error(
          `Relation '${name}' requires a through.table definition for many-to-many joins.`
        );
      }

      const throughSourceColumn =
        rawThrough.sourceColumn || rawThrough.sourceForeignKey || rawThrough.sourceKey;
      const throughTargetColumn =
        rawThrough.targetColumn || rawThrough.targetForeignKey || rawThrough.targetKey;

      if (!throughSourceColumn || !throughTargetColumn) {
        throw new Error(
          `Relation '${name}' through definition must include sourceForeignKey and targetForeignKey.`
        );
      }

      throughConfig = Object.freeze({
        table: String(throughTable),
        sourceColumn: String(throughSourceColumn),
        targetColumn: String(throughTargetColumn),
        sourceCondition: rawThrough.sourceCondition || null,
        targetCondition: rawThrough.targetCondition || null,
      });
    }

    const inferredCardinality =
      baseConfig.cardinality || (throughConfig ? 'many' : sourceColumn === 'id' ? 'many' : 'one');

    return Object.freeze({
      ...baseConfig,
      targetTable,
      targetModelKey,
      sourceColumn,
      targetColumn,
      hasRevisions,
      cardinality: inferredCardinality,
      isArray: inferredCardinality !== 'one',
      through: throughConfig,
      joinType: throughConfig ? 'through' : 'direct',
      condition: baseConfig.condition || null,
    }) as NormalizedRelationConfig;
  }

  /**
   * Retrieve relation metadata by name
   * @param name - Relation name
   * @returns Stored relation configuration
   */
  static getRelation(name: string): NormalizedRelationConfig | null {
    const runtime = this.runtime;
    if (!runtime._relations || !(runtime._relations instanceof Map)) {
      return null;
    }

    return runtime._relations.get(name) || null;
  }

  /**
   * Retrieve all registered relation metadata
   * @returns Array of relation configurations with names
   */
  static getRelations(): Array<{ name: string; config: NormalizedRelationConfig }> {
    const runtime = this.runtime;
    if (!runtime._relations || !(runtime._relations instanceof Map)) {
      return [];
    }

    return Array.from(runtime._relations.entries()).map(([name, config]) => ({
      name,
      config,
    }));
  }

  /**
   * Register a named projection/view for this model.
   * @param name - Unique view identifier
   * @param definition - View configuration
   */
  /**
   * Declare an expression field: a named SQL expression over this model's
   * columns, evaluated by PostgreSQL wherever a query names it.
   * @param name - Field name; must not clash with a schema field or relation
   * @param declaration - Declaration created by `types.expression()`
   */
  static defineExpression(name: string, declaration: unknown): void {
    const runtime = this.runtime;
    if (Object.hasOwn(runtime.schema, name) || runtime._relations?.has(name)) {
      throw new TypeError(
        `Expression field '${name}' on '${runtime.tableName}' clashes with a field or relation.`
      );
    }
    if (!(runtime._expressions instanceof Map)) runtime._expressions = new Map();
    if (declaration instanceof RelationAggregateType) {
      if (!runtime._relations?.has(declaration.relation)) {
        throw new TypeError(
          `Expression field '${name}' aggregates '${declaration.relation}', which is not a declared relation of '${runtime.tableName}'.`
        );
      }
      runtime._expressions.set(
        name,
        compileRelationAggregate(name, declaration, runtime, relation => {
          const builder = new QueryBuilder(runtime, runtime.dal);
          const join = builder._getJoinInfo(relation);
          if (!join) return null;
          if (join.targetConditionKind === 'custom' || join.junctionConditionKind === 'custom') {
            throw new TypeError(
              `Expression field '${name}' cannot aggregate '${relation}', which has a custom join condition.`
            );
          }
          return { ...join, target: builder._getRelatedModel(relation, join) };
        })
      );
      return;
    }
    runtime._expressions.set(name, compileExpression(name, declaration, runtime));
  }

  /**
   * Retrieve a declared expression field by name.
   * @param name - Expression field name
   * @returns The compiled expression, or undefined
   */
  static getExpressionField(name: string): CompiledExpression | undefined {
    const expressions = this.runtime._expressions;
    return expressions instanceof Map ? expressions.get(name) : undefined;
  }

  static defineView<TView extends JsonObject = JsonObject>(
    name: string,
    definition: ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, TView>
  ): void {
    const runtime = this.runtime;
    if (!runtime._views || !(runtime._views instanceof Map)) {
      runtime._views = new Map();
    }

    runtime._views.set(
      name,
      definition as ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, JsonObject>
    );
  }

  /**
   * Retrieve the view definition for a registered projection.
   *
   * @param name - View identifier
   * @returns Stored view definition or null if missing
   */
  static getView<TView extends JsonObject = JsonObject>(
    name: string
  ): ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, TView> | null {
    const view = this._getViewDefinition<TView>(name);
    return view || null;
  }

  /**
   * Internal helper to access the normalized view definition.
   *
   * @param name - View identifier
   * @returns Registered definition or null
   * @private
   */
  static _getViewDefinition<TView extends JsonObject = JsonObject>(
    name: string
  ): ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, TView> | null {
    const runtime = this.runtime;
    if (!runtime._views || !(runtime._views instanceof Map)) {
      return null;
    }

    return (
      (runtime._views.get(name) as ModelViewDefinition<
        ModelInstance<JsonObject, JsonObject>,
        TView
      >) || null
    );
  }

  /**
   * Execute a view query using the provided builder configuration.
   *
   * @param name - Registered view name
   * @param options - View fetch options
   * @returns Array of projected view objects
   */
  static async fetchView<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TView extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual> & typeof Model,
    name: string,
    options: ModelViewFetchOptions<TData, TVirtual, ModelInstance<TData, TVirtual>> = {}
  ): Promise<TView[]> {
    const viewDef = this._getViewDefinition<TView>(name) as ModelViewDefinition<
      ModelInstance<TData, TVirtual>,
      TView
    >;
    if (!viewDef) {
      throw new Error(`View '${name}' not defined for model '${this.tableName}'`);
    }

    const builder = this.filterWhere({}) as unknown as ModelViewBuilder<
      TData,
      TVirtual,
      ModelInstance<TData, TVirtual>
    >;

    if (options.includeSensitive && options.includeSensitive.length > 0) {
      builder.includeSensitive(options.includeSensitive);
    }

    if (typeof options.configure === 'function') {
      options.configure(builder);
    }

    const results = await builder.run();
    return results.map(instance => viewDef.project(instance as ModelInstance<TData, TVirtual>));
  }

  /**
   * Batch-load many-to-many related records through a junction table.
   *
   * Given an array of source IDs, fetches all related records and groups them
   * by source ID. Handles both direct and through (junction table) relations,
   * automatically applying revision system guards when needed.
   *
   * @param relationName - Name of the relation from the manifest
   * @param sourceIds - Array of source record IDs to load relations for
   * @returns Map of source ID to array of related model instances
   *
   * @example
   * // Load all teams for multiple reviews
   * const reviewTeamMap = await Review.loadManyRelated('teams', reviewIds);
   * reviewTeamMap.get(reviewId) // => TeamInstance[]
   */
  static async loadManyRelated<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual> & typeof Model,
    relationName: string,
    sourceIds: string[]
  ): Promise<Map<string, ModelInstance<JsonObject, JsonObject>[]>> {
    const resultMap = new Map<string, ModelInstance<JsonObject, JsonObject>[]>();

    // Validate inputs
    const uniqueIds = [
      ...new Set(sourceIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    ];
    if (uniqueIds.length === 0) {
      return resultMap;
    }

    // Get relation metadata
    const relationConfig = this.getRelation(relationName);
    if (!relationConfig) {
      const availableRelations = this.getRelations().map(r => r.name);
      const suggestion =
        availableRelations.length > 0
          ? ` Available relations: ${availableRelations.join(', ')}`
          : ' No relations defined for this model.';
      throw new Error(
        `Relation '${relationName}' not found for model '${this.tableName}'.${suggestion}`
      );
    }

    // Get target model
    const targetModelKey = relationConfig.targetModelKey || relationConfig.targetTable;
    let TargetModel: ModelConstructor<JsonObject, JsonObject>;
    try {
      TargetModel = this.dal.getModel(targetModelKey);
    } catch (error) {
      throw new Error(
        `Target model '${targetModelKey}' not found for relation '${relationName}': ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Resolve table names
    const schemaNamespace = this.dal.schemaNamespace || '';
    const targetTableName = schemaNamespace
      ? `${schemaNamespace}${relationConfig.targetTable}`
      : relationConfig.targetTable;

    // Select the target model's safe columns so sensitive fields stay out,
    // as they do for inline joins
    const safeColumns =
      (TargetModel as { getSafeColumnNames?: () => string[] }).getSafeColumnNames?.() ?? [];
    const targetColumns = (prefix: string) =>
      safeColumns.length > 0
        ? safeColumns.map(column => `${prefix}${column}`).join(', ')
        : `${prefix}*`;

    const wildcardColumns = safeColumns.length
      ? []
      : (await this.dal.query(`SELECT * FROM ${targetTableName} LIMIT 0`)).fields.map(field =>
          columnReference(field.name, 'exact-identifier')
        );
    const metadata = new SqlResultColumns([...safeColumns, ...wildcardColumns]);
    let sourceAlias: string;

    // Build query based on relation type
    let query: string;
    const params: unknown[] = uniqueIds;

    if (relationConfig.through && relationConfig.joinType === 'through') {
      // Many-to-many through junction table
      const junctionTableName = schemaNamespace
        ? `${schemaNamespace}${relationConfig.through.table}`
        : relationConfig.through.table;

      const junctionSourceColumn = relationConfig.through.sourceColumn;
      const junctionTargetColumn = relationConfig.through.targetColumn;
      const targetColumn = relationConfig.targetColumn || 'id';

      const placeholders = uniqueIds.map((_, index) => `$${index + 1}`).join(', ');

      sourceAlias = metadata.add(`j.${junctionSourceColumn}`);

      // Build SELECT with junction table join
      query = `
        SELECT
          ${metadata.sql.join(', ')},
          ${targetColumns('t.')}
        FROM ${targetTableName} t
        JOIN ${junctionTableName} j ON t.${targetColumn} = j.${junctionTargetColumn}
        WHERE j.${junctionSourceColumn} IN (${placeholders})
      `;

      // Add revision guards for target table if needed
      if (relationConfig.hasRevisions) {
        query += `
          AND (t._old_rev_of IS NULL)
          AND (t._rev_deleted IS NULL OR t._rev_deleted = false)
        `;
      }
    } else {
      // Direct one-to-many relation
      const targetColumn = relationConfig.targetColumn || 'id';

      const placeholders = uniqueIds.map((_, index) => `$${index + 1}`).join(', ');

      sourceAlias = metadata.add(targetColumn);
      query = `
        SELECT
          ${metadata.sql.join(', ')},
          ${targetColumns('')}
        FROM ${targetTableName}
        WHERE ${targetColumn} IN (${placeholders})
      `;

      // Add revision guards if needed
      if (relationConfig.hasRevisions) {
        query += `
          AND (_old_rev_of IS NULL)
          AND (_rev_deleted IS NULL OR _rev_deleted = false)
        `;
      }
    }

    // Execute query
    const result = await this.dal.query(query, params);

    // Group results by source ID
    result.rows.forEach(row => {
      const sourceId = (row as Record<string, unknown>)[sourceAlias] as string;
      if (!sourceId || typeof sourceId !== 'string') {
        return;
      }

      // Strip only the allocated metadata column.
      const rowData = { ...row };
      delete (rowData as Record<string, unknown>)[sourceAlias];

      // Manifest models provide createFromRow(); fall back to _createInstance()
      const target = TargetModel as typeof TargetModel & {
        _createInstance?: (row: JsonObject) => ModelInstance<JsonObject, JsonObject>;
      };
      const instance = (
        typeof target.createFromRow === 'function'
          ? target.createFromRow(rowData as JsonObject)
          : target._createInstance?.(rowData as JsonObject)
      ) as ModelInstance<JsonObject, JsonObject>;

      if (!resultMap.has(sourceId)) {
        resultMap.set(sourceId, []);
      }
      resultMap.get(sourceId)?.push(instance);
    });

    return resultMap;
  }

  /**
   * Batch-insert associations into a many-to-many junction table.
   *
   * This helper creates associations between a single source record and multiple target records
   * by inserting rows into a junction table. It automatically handles:
   * - Schema namespace prefixing for test isolation
   * - Duplicate associations via ON CONFLICT DO NOTHING
   * - Input validation with helpful error messages
   *
   * @param relationName - Name of the relation defined in the manifest (must have a `through` junction table)
   * @param sourceId - ID of the source record to associate from
   * @param targetIds - Array of target record IDs to associate with
   * @param options - Optional configuration
   * @param options.onConflict - How to handle duplicate associations: 'ignore' (default) or 'error'
   * @throws {Error} If relation not found, has no junction table, or inputs are invalid
   *
   * @example
   * ```ts
   * // Associate a thing with multiple files
   * await Thing.addManyRelated('files', thingId, [file1.id, file2.id]);
   *
   * // Associate a review with teams
   * await Review.addManyRelated('teams', reviewId, teamIds, { onConflict: 'error' });
   * ```
   */
  static async addManyRelated<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual> & typeof Model,
    relationName: string,
    sourceId: string,
    targetIds: string[],
    options?: { onConflict?: 'ignore' | 'error' }
  ): Promise<void> {
    // Validate inputs
    if (!sourceId || typeof sourceId !== 'string') {
      throw new Error(
        `Invalid sourceId: expected non-empty string, got ${typeof sourceId === 'string' ? 'empty string' : typeof sourceId}`
      );
    }

    const uniqueIds = [
      ...new Set(targetIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    ];
    if (uniqueIds.length === 0) {
      return; // Nothing to insert
    }

    // Get relation metadata
    const relationConfig = this.getRelation(relationName);
    if (!relationConfig) {
      const availableRelations = this.getRelations().map(r => r.name);
      const suggestion =
        availableRelations.length > 0
          ? ` Available relations: ${availableRelations.join(', ')}`
          : ' No relations defined for this model.';
      throw new Error(
        `Relation '${relationName}' not found for model '${this.tableName}'.${suggestion}`
      );
    }

    // Validate that this is a many-to-many relation with junction table
    if (!relationConfig.through || relationConfig.joinType !== 'through') {
      throw new Error(
        `Relation '${relationName}' is not a many-to-many relation with a junction table. ` +
          `Only relations with 'through' configuration support addManyRelated.`
      );
    }

    // Resolve table names with schema namespace
    const schemaNamespace = this.dal.schemaNamespace || '';
    const junctionTableName = schemaNamespace
      ? `${schemaNamespace}${relationConfig.through.table}`
      : relationConfig.through.table;

    const junctionSourceColumn = relationConfig.through.sourceColumn;
    const junctionTargetColumn = relationConfig.through.targetColumn;

    // Build parameterized INSERT query
    const valueClauses: string[] = [];
    const params: string[] = [];
    let paramIndex = 1;

    uniqueIds.forEach(targetId => {
      valueClauses.push(`($${paramIndex}, $${paramIndex + 1})`);
      params.push(sourceId, targetId);
      paramIndex += 2;
    });

    const onConflictClause = options?.onConflict === 'error' ? '' : 'ON CONFLICT DO NOTHING';

    const query = `
      INSERT INTO ${junctionTableName} (${junctionSourceColumn}, ${junctionTargetColumn})
      VALUES ${valueClauses.join(', ')}
      ${onConflictClause}
    `;

    // Execute insert
    await this.dal.query(query, params);
  }

  /**
   * Get the database field name for a given property name
   * @param propertyName - Property name (camelCase or snake_case)
   * @returns Database field name (snake_case)
   */
  static _getDbFieldName(propertyName: string): string {
    return this._fieldMappings.get(propertyName) || propertyName;
  }

  /**
   * Get list of database column names filtered by criteria
   * @param filterFn - Filter function for field entries
   * @returns Array of database column names
   * @private
   */
  static _getFilteredColumnNames(
    filterFn: ([fieldName, fieldDef]: [string, ModelSchemaField]) => boolean
  ): string[] {
    const schema = this.schema;
    if (!schema) return [];

    return Object.entries(schema)
      .filter(filterFn)
      .map(([fieldName]) => this._getDbFieldName(fieldName));
  }

  /**
   * Get list of non-sensitive database column names for safe querying
   * Excludes fields marked as sensitive and virtual fields
   * @returns Array of database column names
   */
  static getSafeColumnNames(): string[] {
    return this._getFilteredColumnNames(
      ([, fieldDef]) => fieldDef && !fieldDef.isVirtual && !fieldDef.isSensitive
    );
  }

  /**
   * Get list of database column names including specified sensitive fields
   * @param includeSensitive - Array of sensitive field names to include
   * @returns Array of database column names
   */
  static getColumnNames(includeSensitive: string[] = []): string[] {
    return this._getFilteredColumnNames(([fieldName, fieldDef]) => {
      if (!fieldDef || fieldDef.isVirtual) return false;
      if (fieldDef.isSensitive && !includeSensitive.includes(fieldName)) return false;
      return true;
    });
  }

  /**
   * Get list of sensitive field names in the schema
   * @returns Array of field names (camelCase)
   */
  static getSensitiveFieldNames(): string[] {
    const schema = this.schema;
    if (!schema) return [];

    return Object.entries(schema)
      .filter(([, fieldDef]) => fieldDef && fieldDef.isSensitive)
      .map(([fieldName]) => fieldName);
  }

  /**
   * Create a new model class
   * @param tableName - Database table name
   * @param schema - Model schema definition
   * @param options - Model options
   * @param dal - DAL instance
   * @returns Model constructor
   */
  static createModel<TData extends JsonObject, TVirtual extends JsonObject = JsonObject>(
    tableName: string,
    schema: ModelSchema<TData, TVirtual>,
    options: JsonObject,
    dal: DataAccessLayer
  ): ModelConstructor<TData, TVirtual> {
    // Create the model constructor
    class DynamicModel extends Model<TData, TVirtual> {
      static override _fieldMappings = new Map<string, string>();
      static override _relations = new Map<string, NormalizedRelationConfig>();
      static override _views = new Map<
        string,
        ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, JsonObject>
      >();
      static override _expressions = new Map<string, CompiledExpression>();
      static get tableName() {
        return tableName;
      }
      static get schema() {
        return schema;
      }
      static get options() {
        return options;
      }
      static get dal() {
        return dal;
      }
    }

    return DynamicModel as unknown as ModelConstructor<TData, TVirtual>;
  }

  /**
   * Get a record by ID
   * @param id - Record ID
   * @param options - Query options
   * @param options.includeSensitive - Array of sensitive field names to include
   * @param options (other properties) - Join options for related data (e.g., {teams: true})
   * @returns Model instance
   */
  static async get<TData extends JsonObject = JsonObject, TVirtual extends JsonObject = JsonObject>(
    this: ModelRuntime<TData, TVirtual>,
    id: string,
    options: GetOptions = {},
    readOptions?: ReadOptions
  ): Promise<Model<TData, TVirtual>> {
    const { includeSensitive, ...joinOptions } = options;
    const transactionRelation = this._relations.has('transaction');
    const forUpdateRelation = this._relations.has('forUpdate');
    const transaction =
      readOptions?.transaction !== undefined
        ? readOptions.transaction
        : transactionRelation
          ? undefined
          : joinOptions.transaction;
    const forUpdate =
      readOptions?.forUpdate !== undefined
        ? readOptions.forUpdate
        : forUpdateRelation
          ? false
          : joinOptions.forUpdate;
    if (!transactionRelation) {
      delete joinOptions.transaction;
    }
    if (!forUpdateRelation) {
      delete joinOptions.forUpdate;
    }
    const builder = this.filterWhere({}).includeDeleted().includeStale();
    if (transaction != null) {
      if (typeof transaction === 'boolean') {
        throw new TypeError('transaction must be a checked-out PostgreSQL client.');
      }
      builder.withTransaction(transaction as Parameters<typeof builder.withTransaction>[0]);
    }
    if (forUpdate === true) builder.forUpdate();
    const idField = 'id' as Extract<keyof TData, string>;

    if (isUUID.v4(id)) {
      builder.whereIn(idField, [id], { cast: 'uuid[]' });
    } else {
      builder.whereIn(idField, [id]);
    }

    if (includeSensitive && includeSensitive.length > 0) {
      builder.includeSensitive(includeSensitive);
    }

    if (Object.keys(joinOptions).length > 0) {
      builder.getJoin(joinOptions as never);
    }

    const result = await builder.first();

    if (!result) {
      throw new DocumentNotFound(`${this.tableName} with id ${id} not found`);
    }

    return result as unknown as Model<TData, TVirtual>;
  }

  /**
   * Get multiple records by IDs
   * @param ids - Record IDs
   * @returns Array of model instances
   */
  static async getAll<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    first?: string | ReadOptions,
    ...remainingIds: string[]
  ): Promise<Array<Model<TData, TVirtual>>> {
    const options = typeof first === 'object' ? first : undefined;
    const ids = typeof first === 'string' ? [first, ...remainingIds] : remainingIds;
    if (ids.length === 0) {
      return [];
    }

    const builder = this.filterWhere({}).includeDeleted().includeStale();
    if (options?.transaction != null) builder.withTransaction(options.transaction);
    if (options?.forUpdate) builder.forUpdate();
    const idField = 'id' as Extract<keyof TData, string>;
    const cast = ids.length > 0 && ids.every(id => isUUID.v4(id)) ? 'uuid[]' : undefined;

    if (cast) {
      builder.whereIn(idField, ids, { cast });
    } else {
      builder.whereIn(idField, ids);
    }

    const results = await builder.run();

    return results as unknown as Array<Model<TData, TVirtual>>;
  }

  /**
   * Create a new record
   * @param data - Record data
   * @param options - Creation options
   * @returns Created model instance
   */
  static async create<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    data: Partial<TData>,
    options: JsonObject = {}
  ): Promise<ModelInstance<TData, TVirtual>> {
    const instance = new this(data as Partial<TData & TVirtual>);
    await instance.save(options);
    return instance;
  }

  /** Atomically insert or update selected fields of a non-revisioned model. */
  static async upsert<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    data: Partial<TData>,
    options: UpsertOptions<TData>
  ): Promise<ModelInstance<TData, TVirtual>> {
    options = {
      ...options,
      updateSensitive: fieldNameList(options.updateSensitive, 'upsert() updateSensitive'),
      includeSensitive: fieldNameList(options.includeSensitive, 'upsert() includeSensitive'),
    } as UpsertOptions<TData>;
    const insert = conflictInsert(this, data, options, 'Upsert', checkField => {
      const { updateFields } = options;
      if (
        !Array.isArray(updateFields) ||
        updateFields.length === 0 ||
        new Set(updateFields).size !== updateFields.length
      ) {
        throw new Error('updateFields must be a non-empty array of distinct schema fields.');
      }
      for (const field of [
        ...updateFields,
        ...(options.updateSensitive ?? []),
        ...(options.includeSensitive ?? []),
      ]) {
        checkField(field);
      }
      for (const field of updateFields) {
        if (!Object.hasOwn(data, field) || data[field] === undefined) {
          throw new Error(`Upsert update field '${field}' requires an explicit insert value.`);
        }
        if (this.schema[field].isSensitive && !options.updateSensitive?.includes(field)) {
          throw new Error(`Upsert update of sensitive field '${field}' requires updateSensitive.`);
        }
      }
    });
    const updates = options.updateFields.map(field => {
      const column = columnReference(this._getDbFieldName(field), 'exact-identifier');
      return `${column} = EXCLUDED.${column}`;
    });
    const returning = this.getColumnNames([...(options.includeSensitive ?? [])]).map(field =>
      columnReference(field, 'exact-identifier')
    );
    try {
      const result = await this.dal.query(
        `${insert.sql} DO UPDATE SET ${updates.join(', ')} RETURNING ${returning.join(', ')}`,
        insert.values,
        options.transaction ?? null
      );
      const persisted = this._createInstance(result.rows[0]) as unknown as Model<TData, TVirtual>;
      // Construction applies defaults, including defaults on omitted sensitive fields.
      for (const field of this.getSensitiveFieldNames()) {
        if (!options.includeSensitive?.includes(field)) {
          delete persisted._data[this._getDbFieldName(field)];
        }
      }
      persisted._trackOriginalValues();
      persisted.generateVirtualValues();
      return persisted as unknown as ModelInstance<TData, TVirtual>;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /** Insert a non-revisioned row once, leaving a conflicting row intact. */
  static async insertIfAbsent<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    data: Partial<TData>,
    options: InsertIfAbsentOptions<TData>
  ): Promise<boolean> {
    const insert = conflictInsert(this, data, options, 'insertIfAbsent');
    try {
      const result = await this.dal.query(
        `${insert.sql} DO NOTHING`,
        insert.values,
        options.transaction ?? null
      );
      return result.rowCount === 1;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /*
   *
   * Update a record by ID
   * @param id - Record ID
   * @param data - Update data
   * @returns Updated model instance
   */
  static async update<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    id: string,
    data: Partial<TData>
  ): Promise<ModelInstance<TData, TVirtual>> {
    const instance = await this.get(id);
    for (const [key, value] of Object.entries(data || {})) {
      instance.setValue(key, value);
    }
    await instance.save();
    return instance;
  }

  /**
   * Delete a record by ID. Models with revision tracking require
   * `{ purge: true }`, which also removes the document's archived revisions;
   * use `deleteAllRevisions(user)` to soft-delete instead.
   * @param id - Record ID
   * @param options - Delete options
   * @returns Success status
   */
  static async delete<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    id: string,
    options: DeleteOptions = {}
  ): Promise<boolean> {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    const result = await query.deleteById(id, options);
    return result > 0;
  }

  /**
   * Create query builder for ordering
   * @param field - Field to order by
   * @param direction - Sort direction (ASC/DESC)
   * @returns Query builder
   */
  static orderBy<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    field: string,
    direction: 'ASC' | 'DESC' = 'ASC'
  ) {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return query.orderBy(field, direction);
  }

  /**
   * Create query builder with limit
   * @param count - Limit count
   * @returns Query builder
   */
  static limit<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    count: number
  ) {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return query.limit(count);
  }

  /**
   * Create query builder with joins
   * @param joinSpec - Join specification
   * @returns Query builder
   */
  static getJoin<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    joinSpec: JsonObject
  ) {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return query.getJoin(joinSpec);
  }

  /**
   * Create query builder with date range filter
   * @param startDate - Start date
   * @param endDate - End date
   * @param options - Options for the range
   * @returns Query builder
   */
  static between<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    startDate: Date,
    endDate: Date,
    options: JsonObject = {}
  ) {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return query.between(startDate, endDate, options);
  }

  /**
   * Create query builder with array contains filter
   * @param field - Field name
   * @param value - Value to check for
   * @returns Query builder
   */
  static contains<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
    TInstance extends ModelInstance<TData, TVirtual> = ModelInstance<TData, TVirtual>,
    TRelations extends string = string,
  >(
    this: ModelConstructor<TData, TVirtual, TInstance, TRelations> & ModelRuntime<TData, TVirtual>,
    field: string,
    value: unknown
  ) {
    const query = new QueryBuilder<TData, TVirtual, TInstance, TRelations>(this, this.dal);
    return query.contains(field, value);
  }

  /**
   * Get multiple records by IDs, excluding stale and deleted revisions
   * @param ids - Record IDs
   * @returns Query builder for chaining
   */
  static getMultipleNotStaleOrDeleted<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(this: ModelRuntime<TData, TVirtual>, ids: string[]) {
    const builder = this.filterWhere({});
    const idField = 'id' as Extract<keyof TData, string>;

    if (ids.length === 0) {
      return builder.limit(0);
    }

    const cast = ids.every(id => isUUID.v4(id)) ? 'uuid[]' : undefined;

    if (cast) {
      return builder.whereIn(idField, ids, { cast });
    }

    return builder.whereIn(idField, ids);
  }

  /**
   * Create a model instance from database result
   * @param data - Database row data
   * @returns Model instance
   * @private
   */
  static _createInstance<
    TData extends JsonObject = JsonObject,
    TVirtual extends JsonObject = JsonObject,
  >(
    this: ModelRuntime<TData, TVirtual>,
    data: JsonObject | Model<TData, TVirtual>
  ): ModelInstance<TData, TVirtual> {
    // If data is already a Model instance, extract the raw database data
    const rawData = data instanceof this && typeof data._data === 'object' ? data._data : data;

    const instance = new this(rawData as Partial<TData & TVirtual>);
    // The public type is `ModelInstance`, but internally we still operate on the
    // concrete `Model` subclass so we can reuse protected helpers like
    // `_setupPropertyAccessors` and `_trackOriginalValues`. Casting through
    // `unknown` keeps those internals hidden from the consumer-facing types.
    const runtimeInstance = instance as unknown as Model<TData, TVirtual>;
    runtimeInstance._isNew = false;
    runtimeInstance._changed.clear();
    runtimeInstance._setupPropertyAccessors();
    runtimeInstance._trackOriginalValues();

    return runtimeInstance as unknown as ModelInstance<TData, TVirtual>;
  }

  /**
   * Define an instance method on the model
   * @param name - Method name
   * @param method - Method function
   */
  static define<TData extends JsonObject = JsonObject, TVirtual extends JsonObject = JsonObject>(
    this: ModelRuntime<TData, TVirtual>,
    name: string,
    method: (...args: unknown[]) => unknown
  ) {
    (this.prototype as unknown as Record<string, unknown>)[name] = method;

    if (name === 'newRevision' || name === 'deleteAllRevisions') {
      if (!this._revisionHandlers) {
        this._revisionHandlers = {};
      }
      this._revisionHandlers[name] = method;
    }
  }

  /**
   * Save the model instance
   * @param options - Save options
   * @returns This instance
   */
  async save(options: SaveOptions = {}) {
    assertTransactionClient(options.transaction);
    try {
      // Detect in-place modifications to JSONB fields before validation
      this._detectInPlaceChanges();

      // Validate data (may also mark fields as changed if validation transforms them)
      this._validate();

      const pending = this._isNew ? null : this._pendingRevision;
      if (pending) {
        // Update the current row and archive the previous revision atomically
        const snapshot = this._snapshotSaveState();
        try {
          await runInTransaction(this.runtime.dal, options.transaction, async client => {
            await this._update({ ...options, transaction: client }, pending.expectedRevId);
            await this._insertArchivedRevision(pending.archive, client);
          });
        } catch (error) {
          this._restoreSaveState(snapshot);
          throw error;
        }
      } else if (this._isNew) {
        await this._insert(options);
      } else {
        await this._update(options);
      }

      this._isNew = false;
      this._pendingRevision = null;
      this._changed.clear();

      // Refresh original values after successful save to track future in-place modifications
      this._trackOriginalValues();

      // Regenerate virtual fields after save in case they depend on saved data
      this.generateVirtualValues();

      return this;
    } catch (error) {
      throw convertPostgreSQLError(error);
    }
  }

  /**
   * Persist this instance and synchronize any many-to-many relations.
   *
   * ⚠️ Only `through` relations whose join tables contain *just*
   * foreign keys are managed automatically. If the join table carries
   * additional editable columns (role flags, metadata, timestamps that
   * should be user-controlled, etc.), mutate that table directly instead
   * of relying on {@link saveAll}, because the DAL currently treats
   * relation membership as an ID-only diff.
   *
   * @param joinOptions - Optional map of relation names to include.
   *   When omitted, every declared `through` relation is synchronized.
   * @returns This instance
   */
  async saveAll(joinOptions = {}, options: SaveOptions = {}) {
    const snapshot = this._snapshotSaveState();

    try {
      // Save the record and its relations atomically
      await runInTransaction(this.runtime.dal, options.transaction, async client => {
        await this.save({ ...options, transaction: client });

        const relations = this.runtime.getRelations();

        for (const { name, config } of relations) {
          // Only handle many-to-many relationships with through tables for now
          if (config.cardinality !== 'many' || !config.through) continue;

          // Get the related data from this instance
          const relatedData = this[name];
          if (!relatedData) continue;

          // If joinOptions is explicitly provided, only process requested relationships
          // If joinOptions is empty (default), process all relationships
          const isExplicitOptions = Object.keys(joinOptions).length > 0;
          if (isExplicitOptions && !joinOptions[name]) continue;

          await this._saveManyToManyRelation(name, config, relatedData, client);
        }
      });
    } catch (error) {
      // The transaction rolled back, so the instance must not look saved
      this._restoreSaveState(snapshot);
      throw error;
    }

    return this;
  }

  /**
   * Capture the instance state that a save mutates.
   * @private
   */
  _snapshotSaveState(): SaveStateSnapshot {
    return {
      // Shallow is enough: saving only replaces top-level values (validation,
      // RETURNING), never mutates nested ones. Keeping the caller's nested
      // objects also means references they hold stay attached to the instance.
      data: { ...this._data },
      changed: new Set(this._changed),
      isNew: this._isNew,
      pendingRevision: this._pendingRevision,
    };
  }

  /**
   * Restore state captured by {@link Model._snapshotSaveState} after a rollback.
   * @private
   */
  _restoreSaveState(snapshot: SaveStateSnapshot): void {
    this._data = snapshot.data;
    this._changed = snapshot.changed;
    this._isNew = snapshot.isNew;
    this._pendingRevision = snapshot.pendingRevision;
    this._trackOriginalValues();
  }

  /**
   * Insert the archived copy of the previous revision.
   * @param archive - Row snapshot, with `_old_rev_of` set and no `id`
   * @param client - Transaction client
   * @private
   */
  async _insertArchivedRevision(archive: Record<string, unknown>, client: QueryExecutor) {
    const tableName = this.runtime.tableName;
    const fields = Object.keys(archive).filter(key => archive[key] !== undefined);

    // Column names are interpolated, so only plain identifiers are allowed
    for (const field of fields) {
      if (!SAFE_IDENTIFIER.test(field)) {
        throw new Error(`Invalid field name '${field}' in ${tableName} revision archive.`);
      }
    }

    const values = fields.map(key => archive[key]);
    const placeholders = fields.map((_, index) => `$${index + 1}`);
    const query = `
      INSERT INTO ${tableName} (${fields.map(field => columnReference(field, 'configured-sql')).join(', ')})
      VALUES (${placeholders.join(', ')})
    `;

    await this.runtime.dal.query(query, values, client);
  }

  /**
   * Save a many-to-many relationship through a join table
   * @param relationName - Name of the relation
   * @param config - Relation configuration
   * @param relatedData - Array of related model instances or IDs
   * @private
   */
  async _saveManyToManyRelation(
    relationName,
    config,
    relatedData,
    client: QueryExecutor | null = null
  ) {
    if (!Array.isArray(relatedData)) {
      return;
    }

    const { through } = config;
    const schemaNamespace = this.runtime.dal.schemaNamespace || '';
    const joinTableName = schemaNamespace ? `${schemaNamespace}${through.table}` : through.table;

    const getBaseName = value => {
      if (!value) return '';
      const segments = String(value).split('.');
      return segments[segments.length - 1];
    };

    const sourceBase = getBaseName(this.runtime.tableName);
    const targetBase = getBaseName(config.targetTable);

    // Normalized relations store the join columns as sourceColumn/targetColumn
    const sourceColumn =
      through.sourceColumn || through.sourceForeignKey || `${sourceBase.replace(/s$/, '')}_id`;
    const targetColumn =
      through.targetColumn || through.targetForeignKey || `${targetBase.replace(/s$/, '')}_id`;

    const desiredIds: string[] = [];
    const desiredSet = new Set<string>();

    for (const item of relatedData) {
      const itemId = typeof item === 'string' ? item : item?.id;
      if (!itemId) continue;
      if (desiredSet.has(itemId)) {
        throw new Error(
          `Duplicate entry detected while saving ${relationName} relation: ${itemId}`
        );
      }
      desiredIds.push(itemId);
      desiredSet.add(itemId);
    }

    try {
      const existingResult = await this.runtime.dal.query<Record<string, unknown>>(
        `SELECT ${targetColumn} FROM ${joinTableName} WHERE ${sourceColumn} = $1`,
        [this.id],
        client
      );
      const existingIds = new Set(
        existingResult.rows
          .map(row => row && row[targetColumn])
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      );

      const idsToRemove = [...existingIds].filter(id => !desiredSet.has(id));
      if (idsToRemove.length > 0) {
        const deleteParams = [this.id, ...idsToRemove];
        const placeholders = idsToRemove.map((_, index) => `$${index + 2}`).join(', ');
        const deleteQuery = `
          DELETE FROM ${joinTableName}
          WHERE ${sourceColumn} = $1
            AND ${targetColumn} IN (${placeholders})
        `;
        await this.runtime.dal.query(deleteQuery, deleteParams, client);
      }

      const idsToAdd = desiredIds.filter(id => !existingIds.has(id));
      if (idsToAdd.length > 0) {
        const values: string[] = [];
        const params: Array<string | undefined> = [];
        let paramIndex = 1;

        for (const itemId of idsToAdd) {
          values.push(`($${paramIndex}, $${paramIndex + 1})`);
          params.push(this.id, itemId);
          paramIndex += 2;
        }

        const insertQuery = `
          INSERT INTO ${joinTableName} (${sourceColumn}, ${targetColumn})
          VALUES ${values.join(', ')}
          ON CONFLICT (${sourceColumn}, ${targetColumn}) DO NOTHING
        `;

        await this.runtime.dal.query(insertQuery, params, client);
      }
    } catch (error) {
      throw new Error(`Failed to save ${relationName} relation: ${error.message}`, {
        cause: error,
      });
    }
  }

  /**
   * Delete this model instance. Models with revision tracking require
   * `{ purge: true }`, which also removes the document's archived revisions;
   * use `deleteAllRevisions(user)` to soft-delete instead.
   * @param options - Delete options
   * @returns Success status
   */
  async delete(options: DeleteOptions = {}) {
    if (this._isNew) {
      throw new Error('Cannot delete unsaved record');
    }

    const runtime = this.runtime;
    const query = new QueryBuilder(runtime, runtime.dal);
    const result = await query.deleteById(String(this.id), options);
    return result > 0;
  }

  /**
   * Ensure a revision handler is available for this model runtime
   * @param handlerName - Revision handler to initialize
   * @returns Revision handler function
   */
  static _ensureRevisionHandler(
    this: RuntimeModel<JsonObject, JsonObject, Model<JsonObject, JsonObject>>,
    handlerName: RevisionHandlerName
  ): NonNullable<RevisionHandlerMap<Model<JsonObject, JsonObject>>[RevisionHandlerName]> {
    if (!this._revisionHandlers) {
      this._revisionHandlers = {};
    }

    const existing = this._revisionHandlers[handlerName];
    if (existing) {
      return existing;
    }

    const hasRevisionFields =
      this.schema && Object.prototype.hasOwnProperty.call(this.schema, '_revID');
    if (!hasRevisionFields) {
      const modelName = this.tableName || this.name || 'Model';
      throw new Error(`Revision support is not enabled for ${modelName}`);
    }

    switch (handlerName) {
      case 'newRevision':
        return (this._revisionHandlers.newRevision = revision.getNewRevisionHandler(
          this as unknown as ModelConstructorLike
        ));
      case 'deleteAllRevisions':
        return (this._revisionHandlers.deleteAllRevisions = revision.getDeleteAllRevisionsHandler(
          this as unknown as ModelConstructorLike
        ));
      default:
        throw new Error(`Unknown revision handler requested: ${handlerName}`);
    }
  }

  async newRevision(user: RevisionActor | null = null, options: RevisionMetadata = {}) {
    const handler = this.runtime._ensureRevisionHandler('newRevision');
    return handler.call(this, user, options);
  }

  /**
   * Delete all revisions of this model instance
   * This method will be dynamically assigned by revision handlers
   * @param user - User performing the deletion
   * @param options - Deletion options
   * @returns Deletion revision
   */
  async deleteAllRevisions(user: RevisionActor | null = null, options: RevisionMetadata = {}) {
    const handler = this.runtime._ensureRevisionHandler('deleteAllRevisions');
    return handler.call(this, user, options);
  }

  /**
   * Generate virtual field values
   */
  generateVirtualValues() {
    const schema = this.runtime.schema;

    for (const [fieldName, fieldDef] of Object.entries(schema)) {
      if (fieldDef && fieldDef.isVirtual) {
        // For virtual fields, we need to access the raw defaultValue function
        if (fieldDef.hasDefault) {
          const defaultValue = this._resolveDefault(fieldDef);
          if (defaultValue !== undefined) {
            this._setVirtualField(fieldName, defaultValue);
          }
        }
      }
    }
  }

  /**
   * Set up dynamic property accessors for schema fields
   * @private
   */
  _setupPropertyAccessors() {
    const schema = this.runtime.schema;

    for (const fieldName of Object.keys(schema)) {
      // Skip if property already exists
      if (this.hasOwnProperty(fieldName)) {
        continue;
      }

      // Create getter/setter for each schema field
      Object.defineProperty(this, fieldName, {
        get() {
          return this.getValue(fieldName);
        },
        set(value) {
          this.setValue(fieldName, value);
        },
        enumerable: true,
        configurable: true,
      });
    }
  }

  /**
   * Store deep copies of JSONB fields to detect in-place modifications
   * This allows detection of changes to nested properties without calling setters
   * @private
   */
  _trackOriginalValues() {
    const schema = this.runtime.schema || {};
    for (const [fieldName, fieldDef] of Object.entries(schema)) {
      if (fieldDef && !fieldDef.isVirtual) {
        const dbFieldName = this.runtime._getDbFieldName(fieldName);
        const value = this._data[dbFieldName];

        // Deep clone objects and arrays to track original state
        if (value !== null && value !== undefined && typeof value === 'object') {
          this._originalData[dbFieldName] = cloneRowValue(value);
        } else {
          // Clear tracking for non-object values (primitives don't need tracking)
          delete this._originalData[dbFieldName];
        }
      }
    }
  }

  /**
   * Detect in-place modifications to JSONB fields
   * For objects/arrays loaded from database, detect if they were mutated without calling setters
   * @private
   */
  _detectInPlaceChanges() {
    // Only check persisted records (new records have no "original" state to compare)
    if (this._isNew) return;

    const schema = this.runtime.schema;

    for (const [fieldName, fieldDef] of Object.entries(schema)) {
      if (fieldDef && !fieldDef.isVirtual && !fieldName.startsWith('_')) {
        const dbFieldName = this.runtime._getDbFieldName(fieldName);
        const originalValue = this._originalData[dbFieldName];

        // Only check fields we're tracking (objects/arrays from DB load)
        if (originalValue !== undefined) {
          const currentValue = this.getValue(fieldName);

          // Compare current state to original snapshot
          if (!deepEqual(currentValue, originalValue)) {
            // Mark as changed by calling setValue with current value
            this.setValue(fieldName, currentValue);
          }
        }
      }
    }
  }

  /**
   * Validate model data against schema
   * Validates types, runs custom validators, and may transform values
   * @private
   */
  _validate() {
    const schema = this.runtime.schema;

    for (const [fieldName, fieldDef] of Object.entries(schema)) {
      if (fieldDef && !fieldDef.isVirtual) {
        // Use getValue/setValue for all fields to respect field mappings
        const value = this.getValue(fieldName);
        const validatedValue = fieldDef.validate(value, fieldName);

        // If validation transformed the value, update it and mark as changed
        if (!deepEqual(validatedValue, value)) {
          this.setValue(fieldName, validatedValue);
        }
      }
    }
  }

  /**
   * Validate that a database field name is safe to use in SQL queries
   * @param dbFieldName - Database field name to validate
   * @returns true if valid, false otherwise
   * @private
   */
  _isValidDbFieldName(dbFieldName: string): boolean {
    const schema = this.runtime.schema || {};

    // Check if it's a schema field (by schema name)
    if (schema[dbFieldName]) {
      return true;
    }

    // Check if it's a mapped database field name
    const mappedDbFields = new Set(this.runtime._fieldMappings.values());
    if (mappedDbFields.has(dbFieldName)) {
      return true;
    }

    // Allow standard metadata fields (for revision system, etc.)
    const metadataFields = new Set([
      'id',
      '_old_rev_of',
      '_rev_deleted',
      '_rev_id',
      '_rev_of',
      '_rev_date',
      '_rev_tags',
    ]);
    if (metadataFields.has(dbFieldName)) {
      return true;
    }

    return false;
  }

  /**
   * Insert new record
   * @param options - Insert options
   * @private
   */
  async _insert(options: SaveOptions = {}) {
    const tableName = this.runtime.tableName;
    const fields = Object.keys(this._data).filter(key => this._data[key] !== undefined);

    // Validate all field names to prevent SQL injection via column names
    for (const field of fields) {
      if (!this._isValidDbFieldName(field)) {
        throw new Error(
          `Invalid field name '${field}' in ${tableName} model. ` +
            'Field is not defined in schema or field mappings.'
        );
      }
    }

    const values = fields.map(key => this._data[key]);
    const placeholders = fields.map((_, index) => `$${index + 1}`);

    const query = `
      INSERT INTO ${tableName} (${fields.map(field => columnReference(field, 'configured-sql')).join(', ')})
      VALUES (${placeholders.join(', ')})
      RETURNING *
    `;

    const result = await this.runtime.dal.query(query, values, options.transaction ?? null);
    Object.assign(this._data, result.rows[0]);
  }

  /**
   * Update existing record
   * @param options - Update options
   * @param options.updateSensitive - Array of sensitive field names to include in update
   * @param expectedRevId - When set, only update if the stored `_rev_id` still
   *   matches; otherwise throw {@link RevisionConflictError}
   * @private
   */
  async _update(options: SaveOptions = {}, expectedRevId: string | null = null) {
    if (this._changed.size === 0) {
      return; // No changes to save
    }

    const tableName = this.runtime.tableName;
    const allowedSensitive = new Set(options.updateSensitive || []);
    const sensitiveFields = new Set(this.runtime.getSensitiveFieldNames());

    // Build reverse map: db field name -> schema field name
    const dbToSchemaMap = new Map();
    for (const [schemaName, dbName] of this.runtime._fieldMappings) {
      dbToSchemaMap.set(dbName, schemaName);
    }

    const changedFields = Array.from(this._changed).filter(dbFieldName => {
      const schemaFieldName = dbToSchemaMap.get(dbFieldName) || dbFieldName;
      if (sensitiveFields.has(schemaFieldName)) {
        return allowedSensitive.has(schemaFieldName);
      }

      return true;
    });

    if (changedFields.length === 0) {
      return; // No non-sensitive changes to save
    }

    // Validate all field names to prevent SQL injection via column names
    for (const field of changedFields) {
      if (!this._isValidDbFieldName(field)) {
        throw new Error(
          `Invalid field name '${field}' in ${tableName} model. ` +
            'Field is not defined in schema or field mappings.'
        );
      }
    }

    const values = changedFields.map(key => this._data[key]);
    const setClause = changedFields.map(
      (key, index) => `${columnReference(key, 'configured-sql')} = $${index + 1}`
    );

    const client = options.transaction ?? null;
    const params = [...values, this.id];
    let whereClause = `id = $${params.length}`;
    if (expectedRevId) {
      params.push(expectedRevId);
      whereClause += ` AND _rev_id = $${params.length}`;
    }

    const query = `
      UPDATE ${tableName}
      SET ${setClause.join(', ')}
      WHERE ${whereClause}
      RETURNING *
    `;

    const result = await this.runtime.dal.query(query, params, client);
    if (result.rows.length === 0) {
      if (expectedRevId) {
        const current = await this.runtime.dal.query<{ _rev_id: string }>(
          `SELECT _rev_id FROM ${tableName} WHERE id = $1`,
          [this.id],
          client
        );
        if (current.rows.length > 0) {
          const currentRevId = current.rows[0]._rev_id ?? null;
          throw new RevisionConflictError(
            `${tableName} ${this.id} was changed by another revision ` +
              `(expected ${expectedRevId}, found ${currentRevId}).`,
            { documentId: this.id ?? null, expectedRevId, currentRevId }
          );
        }
      }
      throw new DocumentNotFound(`${tableName} with id ${this.id} not found`);
    }

    Object.assign(this._data, result.rows[0]);
  }

  // Property getters and setters
  get id(): string | undefined {
    const value = this._data.id;
    return typeof value === 'string' ? value : undefined;
  }

  set id(value: string | undefined) {
    this._data.id = value;
    this._changed.add('id');
  }

  /**
   * Get property value (data or virtual)
   * @param key - Property name (camelCase or snake_case)
   * @returns Property value
   */
  getValue(key) {
    if (this._virtualFields.hasOwnProperty(key)) {
      return this._virtualFields[key];
    }

    // Get the actual database field name
    const dbFieldName = this.runtime._getDbFieldName(key);
    return this._data[dbFieldName];
  }

  /**
   * Set property value
   * @param key - Property name (camelCase or snake_case)
   * @param value - Property value
   */
  setValue(key, value) {
    const schema = this.runtime.schema;

    if (schema[key] && schema[key].isVirtual) {
      this._setVirtualField(key, value);
    } else {
      // Get the actual database field name
      const dbFieldName = this.runtime._getDbFieldName(key);
      this._data[dbFieldName] = value;
      this._changed.add(dbFieldName);
    }
  }

  /**
   * Apply default values defined in the schema for missing fields
   * @param initialData - The initial payload passed to the constructor
   * @private
   */
  _applyDefaults(initialData = {}) {
    const schema = this.runtime.schema || {};

    for (const [fieldName, fieldDef] of Object.entries(schema)) {
      if (!fieldDef || fieldDef.isVirtual || !fieldDef.hasDefault) {
        continue;
      }

      const dbFieldName = this.runtime._getDbFieldName(fieldName);
      const hasInitialValue =
        Object.prototype.hasOwnProperty.call(initialData, fieldName) ||
        (dbFieldName !== fieldName &&
          Object.prototype.hasOwnProperty.call(initialData, dbFieldName));

      if (hasInitialValue) {
        continue;
      }

      const defaultValue = this._resolveDefault(fieldDef);
      if (defaultValue !== undefined) {
        this.setValue(fieldName, defaultValue);
      }
    }
  }

  /**
   * Resolve a type default value, honoring functions that rely on instance context
   * @param fieldDef - Schema field definition
   * @returns Default value or undefined if none
   * @private
   */
  _resolveDefault(fieldDef) {
    if (!fieldDef || !fieldDef.hasDefault) {
      return undefined;
    }

    if (typeof fieldDef.getDefault === 'function') {
      try {
        const value = fieldDef.getDefault();
        if (value !== undefined) {
          return value;
        }
      } catch (error) {
        if (typeof fieldDef.defaultValue !== 'function') {
          throw error;
        }
        return fieldDef.defaultValue.call(this);
      }
    }

    if (typeof fieldDef.defaultValue === 'function') {
      return fieldDef.defaultValue.call(this);
    }

    return fieldDef.defaultValue;
  }
}

/**
 * Internal helper type that describes the concrete class returned by
 * {@link Model.createModel}. It combines the exported constructor surface with
 * the actual `Model` subclass so DAL internals can safely access protected
 * helpers while keeping the public typing limited to {@link ModelInstance}.
 */
type RuntimeModel<
  TData extends JsonObject,
  TVirtual extends JsonObject,
  TInstance extends Model<TData, TVirtual>,
> = ModelConstructor<TData, TVirtual, ModelInstance<TData, TVirtual>> &
  typeof Model & {
    schema: ModelSchema<TData, TVirtual>;
    tableName: string;
    options?: JsonObject;
    dal: DataAccessLayer;
    _fieldMappings: Map<string, string>;
    _relations: Map<string, NormalizedRelationConfig>;
    _views: Map<string, ModelViewDefinition<ModelInstance<JsonObject, JsonObject>, JsonObject>>;
    _expressions: Map<string, CompiledExpression>;
    _revisionHandlers?: RevisionHandlerMap<TInstance>;
  };

type ModelRuntime<TData extends JsonObject, TVirtual extends JsonObject> = RuntimeModel<
  TData,
  TVirtual,
  Model<TData, TVirtual>
>;

/**
 * Concrete runtime `Model` class used by the PostgreSQL DAL. Consumers should
 * rarely reference this directly—model modules export handles created via
 * {@link createModel}—but internal infrastructure relies on it for shared CRUD
 * behaviour and change tracking.
 */
export type { ModelRuntime };
export { Model };
export default Model;
