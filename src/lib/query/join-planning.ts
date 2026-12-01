import type { CompiledExpression } from '../expression.js';
import type Model from '../model.js';
import type { JsonObject, ModelConstructor, ModelInstance } from '../model-types.js';
import type { QueryBuilder } from '../query-builder.js';
import { debug } from '../runtime.js';
import { columnReference, effectivePostgresIdentifier } from '../sql-identifiers.js';
import { SqlAliases, tableReferencesConflict } from './aliases.js';

export interface JoinedTarget {
  reference: string;
  present: string;
  junctionReference?: string;
}

export interface RelationJoinInfo extends JsonObject {
  type: 'through' | 'direct';
  table: string;
  baseTable: string;
  hasRevisions: boolean;
  condition: string;
  targetConditionKind: 'equality' | 'custom';
  junctionConditionKind?: 'equality' | 'custom';
  sourceColumn: string;
  targetColumn: string;
  cardinality: 'one' | 'many';
  isArray: boolean;
  targetModelKey?: string;
  joinTable?: string;
  joinTableOn?: string;
  joinTableSourceColumn?: string;
  joinTableTargetColumn?: string;
}

export interface ComplexJoinSpec extends JsonObject {
  joinInfo: RelationJoinInfo;
  _apply?: (...args: unknown[]) => unknown;
  /** Target fields to load as plain rows, validated by `addComplexJoin()`. */
  fields?: readonly string[];
  [key: string]: unknown;
}

export function aliasAllocator(builder: Pick<QueryBuilder, '_aliases' | 'tableName'>): SqlAliases {
  return (builder._aliases ??= new SqlAliases([builder.tableName]));
}

export function reserveDeclaredJoinTables(
  builder: Pick<QueryBuilder, 'modelClass' | '_getJoinInfo'>,
  aliases: SqlAliases
): RelationJoinInfo[] {
  const declared = builder.modelClass
    .getRelations()
    .flatMap(({ name }) => builder._getJoinInfo(name) ?? []);
  for (const join of declared) {
    aliases.reserve(join.table);
    aliases.reserve(join.joinTable);
  }
  return declared;
}

export function buildJoinedTarget(
  builder: Pick<QueryBuilder, '_aliasAllocator' | '_reserveDeclaredJoinTables' | 'modelClass'>,
  join: RelationJoinInfo,
  reference = join.table
): JoinedTarget & { source: string } {
  const source = reference === join.table ? join.table : `${join.table} AS ${reference}`;
  if (join.targetConditionKind === 'equality') {
    return {
      source,
      reference,
      present: `${columnReference(join.targetColumn, 'configured-sql', reference)} IS NOT NULL`,
    };
  }
  // Reserve identifiers used by ON as well as modeled columns: custom SQL can
  // reference database columns that are absent from the model schema.
  const aliases = builder._aliasAllocator();
  const declared = builder._reserveDeclaredJoinTables(aliases);
  const conditions = [
    join.condition,
    ...declared.flatMap(info => [info.condition, ...(info.joinTableOn ? [info.joinTableOn] : [])]),
  ];
  const marker = aliases.allocate('__rev_dal_marker');
  const columnNames = new SqlAliases([
    ...builder.modelClass.getColumnNames(builder.modelClass.getSensitiveFieldNames()),
    ...conditions.flatMap(
      condition => condition.match(/"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9$]*/g) ?? []
    ),
  ]);
  const markerColumn = columnNames.allocate('__rev_dal_present');
  return {
    source: `${source} CROSS JOIN (SELECT TRUE AS ${markerColumn}) AS ${marker}`,
    reference,
    present: `${marker}.${markerColumn} IS TRUE`,
  };
}

export function addInlineJoin(
  builder: Pick<
    QueryBuilder,
    '_aliasAllocator' | '_reserveDeclaredJoinTables' | 'tableName' | '_buildJoinedTarget' | '_joins'
  >,
  join: RelationJoinInfo,
  alias?: { name: string; index: number }
): JoinedTarget {
  const aliases = builder._aliasAllocator();
  aliases.reserve(join.table);
  aliases.reserve(join.joinTable);

  let targetReference = join.table;
  let junctionReference = join.joinTable;
  let junctionSource = junctionReference;
  let junctionCondition = join.joinTableOn;
  let condition = join.condition;

  if (alias) {
    if (join.joinTable && join.junctionConditionKind !== 'equality') {
      throw new Error(`Cannot alias relation '${alias.name}' with a custom junction condition.`);
    }
    if (join.targetConditionKind !== 'equality') {
      throw new Error(`Cannot alias relation '${alias.name}' with a custom join condition.`);
    }
    builder._reserveDeclaredJoinTables(aliases);
    targetReference = aliases.allocate(`__rev_dal_relation_${alias.index}`);
    const column = (reference: string, field: string) =>
      columnReference(field, 'configured-sql', reference);
    let source = column(builder.tableName, join.sourceColumn);
    if (join.joinTable && join.joinTableSourceColumn && join.joinTableTargetColumn) {
      junctionReference = aliases.allocate(`__rev_dal_junction_${alias.index}`);
      junctionSource = `${join.joinTable} AS ${junctionReference}`;
      junctionCondition = `${source} = ${column(junctionReference, join.joinTableSourceColumn)}`;
      source = column(junctionReference, join.joinTableTargetColumn);
    }
    condition = `${source} = ${column(targetReference, join.targetColumn)}`;
  }

  const target = builder._buildJoinedTarget(join, targetReference);
  if (junctionSource && junctionCondition) {
    builder._joins.push(`LEFT JOIN ${junctionSource} ON ${junctionCondition}`);
  }
  if (join.hasRevisions) {
    if (join.targetConditionKind === 'custom') condition = `(${condition})`;
    condition += ` AND ${target.reference}._old_rev_of IS NULL AND (${target.reference}._rev_deleted IS NULL OR ${target.reference}._rev_deleted = false)`;
  }
  builder._joins.push(`LEFT JOIN ${target.source} ON ${condition}`);
  return { ...target, junctionReference };
}

/**
 * Process a single join specification
 * @param relationName - Name of the relation
 * @param relationSpec - Join specification
 * @private
 */
export function processJoin(
  builder: Pick<
    QueryBuilder,
    '_getJoinInfo' | '_inlineJoinConflict' | '_addComplexJoin' | '_addSimpleJoin' | '_simpleJoins'
  >,
  relationName,
  relationSpec
) {
  // Handle simple boolean joins (e.g., { teams: true })
  if (relationSpec === true) {
    if (Object.hasOwn(builder._simpleJoins ?? {}, relationName)) return;
    // Check cardinality to auto-select optimal strategy:
    // - 'one' → inline join (single query)
    // - 'many' → batch loader (follow-up query, avoids row multiplication)
    const joinInfo = builder._getJoinInfo(relationName);
    if (joinInfo && (joinInfo.cardinality === 'many' || builder._inlineJoinConflict(joinInfo))) {
      // Boolean eager loads can use a separate query when an inline join
      // would collide with an existing SQL reference.
      builder._addComplexJoin(relationName, {});
    } else {
      builder._addSimpleJoin(relationName);
    }
    return;
  }

  // Handle complex join specifications
  if (typeof relationSpec === 'object' && relationSpec !== null) {
    builder._addComplexJoin(relationName, relationSpec);
    return;
  }
}

/**
 * Add a simple join for a relation
 * @param relationName - Name of the relation
 * @private
 */
export function addSimpleJoin(
  builder: Pick<
    QueryBuilder,
    | '_simpleJoins'
    | '_joinedTargets'
    | '_complexJoins'
    | '_getJoinInfo'
    | 'tableName'
    | '_inlineJoinConflict'
    | '_addInlineJoin'
  >,
  relationName: string
) {
  if (Object.hasOwn(builder._simpleJoins ?? {}, relationName)) {
    return builder._joinedTargets?.[relationName]; // Already joined (e.g. by whereRelated)
  }

  const joinInfo = builder._getJoinInfo(relationName);
  if (!joinInfo) {
    debug.db(`Warning: Unknown relation '${relationName}' for table '${builder.tableName}'`);
    return;
  }

  const conflict = builder._inlineJoinConflict(joinInfo);
  if (conflict && joinInfo.cardinality !== 'one') {
    throw new Error(
      `Cannot join relation '${relationName}' inline: ${conflict}. ` +
        'Load it with getJoin() instead, which falls back to a separate query.'
    );
  }

  const target = builder._addInlineJoin(
    joinInfo,
    conflict
      ? { name: relationName, index: Object.keys(builder._simpleJoins ?? {}).length }
      : undefined
  );
  (builder._joinedTargets ??= Object.create(null))[relationName] = target;

  // Mark this relation for result processing
  (builder._simpleJoins ??= Object.create(null))[relationName] = joinInfo;
  // An inline to-one join provides the same data as an earlier default batch
  // load. Keep batch loads with an _apply callback or fields, which change the
  // loaded result.
  const batch = builder._complexJoins?.[relationName];
  if (joinInfo.cardinality === 'one' && batch && !batch._apply && batch.fields === undefined) {
    delete builder._complexJoins?.[relationName];
  }
  return target;
}

/**
 * Explain why a relation needs aliases for an inline join, or return null
 * if its table references are available.
 * @private
 */
export function inlineJoinConflict(
  builder: Pick<QueryBuilder, 'tableName' | '_joinedTargets' | '_aliases'>,
  joinInfo: RelationJoinInfo
): string | null {
  const joined = [builder.tableName];
  for (const target of Object.values(builder._joinedTargets ?? {})) {
    joined.push(target.reference);
    if (target.junctionReference) joined.push(target.junctionReference);
  }

  for (const table of [joinInfo.table, joinInfo.joinTable]) {
    if (!table) continue;
    if (builder._aliases?.isGenerated(table))
      return `'${table}' conflicts with a generated join alias`;
    if (joined.some(reference => tableReferencesConflict(reference, table))) {
      return tableReferencesConflict(table, builder.tableName)
        ? `it refers back to '${table}', the table being queried`
        : `'${table}' is already joined by another relation`;
    }
    joined.push(table);
  }
  return null;
}

/**
 * Add a complex join with filters and transformations
 * @param relationName - Name of the relation
 * @param relationSpec - Join specification with _apply, filters, etc.
 * @private
 */
export function addComplexJoin(
  builder: Pick<QueryBuilder, '_getJoinInfo' | 'tableName' | '_complexJoins' | '_getRelatedModel'>,
  relationName,
  relationSpec
) {
  const joinInfo = builder._getJoinInfo(relationName);
  if (!joinInfo) {
    debug.db(`Warning: Unknown relation '${relationName}' for table '${builder.tableName}'`);
    return;
  }
  let fields: readonly string[] | undefined;
  if ((relationSpec as JsonObject).fields !== undefined) {
    const target = builder._getRelatedModel(relationName, joinInfo);
    // Copy the list so later changes to the caller's array are not loaded.
    fields = Object.freeze([...assertJoinFields(target, relationName, relationSpec.fields)]);
    const key = target ? joinTargetKeyField(target, joinInfo.targetColumn) : undefined;
    if (key && target?.schema[key].isSensitive) {
      throw new TypeError(
        `getJoin() fields for '${relationName}' cannot be used: the relation joins on the sensitive field '${key}'.`
      );
    }
  }

  // For complex joins, we'll need to handle them during result processing
  // Store the specification for later use
  if (!builder._complexJoins) {
    builder._complexJoins = {};
  }
  builder._complexJoins[relationName] = {
    ...(relationSpec as JsonObject),
    ...(fields ? { fields } : {}),
    joinInfo,
  } as ComplexJoinSpec;
}

/**
 * Get join information for a relation name
 * @param relationName - Name of the relation
 * @returns {Object|null} Join information
 * @private
 */
export function getJoinInfo(
  builder: Pick<QueryBuilder, 'modelClass' | '_resolveTableReference' | 'tableName'>,
  relationName: string
): RelationJoinInfo | null {
  if (!builder.modelClass || typeof builder.modelClass.getRelation !== 'function') {
    return null;
  }

  const relationConfig = builder.modelClass.getRelation(relationName);
  if (!relationConfig) {
    return null;
  }

  const baseTargetTable = relationConfig.targetTable || relationConfig.table;
  const targetTableName = builder._resolveTableReference(baseTargetTable);
  if (!targetTableName) {
    debug.db(
      `Warning: Relation '${relationName}' on '${builder.tableName}' is missing a target table definition`
    );
    return null;
  }

  const hasRevisions = Boolean(relationConfig.hasRevisions);
  const sourceColumn = relationConfig.sourceColumn || relationConfig.sourceKey || 'id';
  const targetColumn = relationConfig.targetColumn || relationConfig.targetKey || 'id';
  const cardinality = relationConfig.cardinality || (relationConfig.isArray ? 'many' : 'one');
  const targetModelKey =
    relationConfig.targetModelKey || relationConfig.targetModel || baseTargetTable;

  if (relationConfig.through && typeof relationConfig.through === 'object') {
    const joinTableName = builder._resolveTableReference(
      relationConfig.through.table || relationConfig.joinTable
    );
    if (!joinTableName) {
      debug.db(
        `Warning: Relation '${relationName}' on '${builder.tableName}' is missing a join table definition`
      );
      return null;
    }

    const throughSourceKey =
      relationConfig.through.sourceColumn ||
      relationConfig.through.sourceForeignKey ||
      relationConfig.through.sourceKey;
    const throughTargetKey =
      relationConfig.through.targetColumn ||
      relationConfig.through.targetForeignKey ||
      relationConfig.through.targetKey;

    if (!throughSourceKey || !throughTargetKey) {
      debug.db(
        `Warning: Relation '${relationName}' on '${builder.tableName}' is missing join column metadata`
      );
      return null;
    }

    const joinTableOn =
      relationConfig.through.sourceCondition ||
      `${builder.tableName}.${sourceColumn} = ${joinTableName}.${throughSourceKey}`;
    const targetCondition =
      relationConfig.condition ||
      relationConfig.through.targetCondition ||
      `${joinTableName}.${throughTargetKey} = ${targetTableName}.${targetColumn}`;

    return {
      type: 'through',
      table: targetTableName,
      baseTable: baseTargetTable,
      hasRevisions,
      joinTable: joinTableName,
      joinTableOn,
      condition: targetCondition,
      targetConditionKind:
        targetCondition ===
        `${joinTableName}.${throughTargetKey} = ${targetTableName}.${targetColumn}`
          ? 'equality'
          : 'custom',
      junctionConditionKind:
        joinTableOn ===
        `${builder.tableName}.${sourceColumn} = ${joinTableName}.${throughSourceKey}`
          ? 'equality'
          : 'custom',
      sourceColumn,
      targetColumn,
      joinTableSourceColumn: throughSourceKey,
      joinTableTargetColumn: throughTargetKey,
      cardinality,
      isArray: cardinality !== 'one',
      targetModelKey,
    } as RelationJoinInfo;
  }

  const directCondition =
    relationConfig.condition ||
    `${builder.tableName}.${sourceColumn} = ${targetTableName}.${targetColumn}`;

  return {
    type: 'direct',
    table: targetTableName,
    baseTable: baseTargetTable,
    hasRevisions,
    condition: directCondition,
    targetConditionKind:
      directCondition ===
      `${builder.tableName}.${sourceColumn} = ${targetTableName}.${targetColumn}`
        ? 'equality'
        : 'custom',
    sourceColumn,
    targetColumn,
    cardinality,
    isArray: cardinality !== 'one',
    targetModelKey,
  } as RelationJoinInfo;
}

export function resolveTableReference(builder: Pick<QueryBuilder, '_getTableName'>, tableRef) {
  if (!tableRef || typeof tableRef !== 'string') {
    return null;
  }

  if (tableRef.includes('.')) {
    return tableRef;
  }

  return builder._getTableName(tableRef);
}

/**
 * Get table name with optional schema namespace
 * @param baseName - Base table name
 * @returns {string} Full table name
 * @private
 */
export function getTableName(builder: Pick<QueryBuilder, 'dal'>, baseName) {
  const namespace = builder.dal.schemaNamespace || '';
  return namespace + baseName;
}

/**
 * Get the model class for a relation
 * @param relationName - Name of the relation
 * @returns {Function|null} Model class
 * @private
 */
export function getRelatedModel(
  builder: Pick<QueryBuilder, '_getModelRegistry' | '_simpleJoins' | '_complexJoins'>,
  relationName: string,
  joinInfo: RelationJoinInfo | null = null
): (ModelConstructor<JsonObject, JsonObject, ModelInstance> & typeof Model) | null {
  const registry = builder._getModelRegistry();
  if (!registry || typeof registry.get !== 'function') {
    return null;
  }

  const metadata: Partial<RelationJoinInfo> =
    joinInfo ??
    builder._simpleJoins?.[relationName] ??
    builder._complexJoins?.[relationName]?.joinInfo ??
    {};

  const identifiers = [metadata.targetModelKey, metadata.baseTable, metadata.table, relationName];

  for (const identifier of identifiers) {
    if (!identifier) continue;
    const model = registry.get(identifier);
    if (model) {
      return model;
    }
  }

  return null;
}

/**
 * Check a batch join's `fields` option: a non-empty list of persisted,
 * non-sensitive fields of a registered target model.
 */
function assertJoinFields(
  target: Pick<typeof Model, 'schema' | '_getDbFieldName'> | null,
  relationName: string,
  fields: unknown
): readonly string[] {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new TypeError(`getJoin() fields for '${relationName}' must list at least one field.`);
  }
  if (!target) {
    throw new TypeError(
      `getJoin() fields for '${relationName}' require a registered target model.`
    );
  }
  for (const field of fields) {
    const persisted =
      typeof field === 'string' ? getPersistedRelationField(target, field) : undefined;
    const expression =
      !persisted && typeof field === 'string'
        ? getRelationExpressionField(target, field)
        : undefined;
    if (!persisted && !expression) {
      throw new TypeError(
        `getJoin() fields for '${relationName}' require persisted or expression fields; received '${String(field)}'.`
      );
    }
    if (persisted?.definition.isSensitive || expression?.isSensitive) {
      throw new TypeError(
        `getJoin() does not load sensitive fields; received '${relationName}.${field}'.`
      );
    }
  }
  return fields as readonly string[];
}

/**
 * The target field whose column a relation joins on, if the target declares one.
 */
export function joinTargetKeyField(
  target: Pick<typeof Model, 'schema' | '_getDbFieldName'>,
  targetColumn: string
): string | undefined {
  const column = effectivePostgresIdentifier(targetColumn);
  return Object.keys(target.schema).find(
    field =>
      !target.schema[field].isVirtual &&
      effectivePostgresIdentifier(target._getDbFieldName(field)) === column
  );
}

/** A related model's expression field with the given name, if declared. */
export function getRelationExpressionField(
  model: unknown,
  field: string
): CompiledExpression | undefined {
  const lookup = (model as { getExpressionField?: (name: string) => CompiledExpression } | null)
    ?.getExpressionField;
  return typeof lookup === 'function' ? lookup.call(model, field) : undefined;
}

export function getPersistedRelationField(
  model: Pick<typeof Model, 'schema' | '_getDbFieldName'> | null,
  field: string
) {
  if (!model || !Object.hasOwn(model.schema, field)) return undefined;
  const definition = model.schema[field];
  if (definition.isVirtual) return undefined;
  return { definition, column: model._getDbFieldName(field) };
}
