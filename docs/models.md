# Models and bootstrap

[README](../README.md) · [Queries](queries.md) · [Revisions](revisions.md)

## Bootstrap & Lifecycle

```ts
import createDataAccessLayer from 'rev-dal';
import { initializeManifestModels } from 'rev-dal/lib/create-model';
import { setBootstrapResolver } from 'rev-dal/lib/model-handle';

// Import every runtime model module so defineModel() registers its manifest.
import './models/user.js';
import './models/team.js';

const dal = createDataAccessLayer();
setBootstrapResolver(() => ({
  getModel: name => dal.modelRegistry.get(name),
}));
await dal.connect();
initializeManifestModels(dal);
```

Importing a plain manifest alone does not register it; import the module that calls
`defineModel()`. Include related models such as `user_metas` in your application's
imports as well. Configure the resolver before initializing models so lazy relation
targets can resolve through the registry. Call model methods after initialization.

The DAL is initialised once at startup. Tests and fixtures may spin up isolated instances; disconnecting a DAL clears its registry so cached constructors do not leak across runs. Model proxies and references use the globally configured bootstrap resolver; when switching DAL instances, update that resolver to point at the intended instance, or resolve models from the instance itself as described below.

### Resolving Models from a DAL Instance

Each DAL keeps its own registry of constructors. `dal.getModel()` reads only that
registry, so code that receives a DAL can use it without touching the global
resolver:

```ts
import type { DataAccessLayer } from 'rev-dal/lib/model-types';
import User from './models/user.js';

export async function getDisplayNames(dal: DataAccessLayer, userIds: string[]) {
  const Users = dal.getModel(User);
  return Users.filterWhere({}).whereIn('id', userIds).select('id', 'displayName');
}
```

`getModel()` accepts:

| Argument | Result type |
| --- | --- |
| `defineModel()` or `referenceModel()` handle, including one cast to a model type (such as `referenceModel(manifest) as UserModel`) | This DAL's constructor for the handle's manifest, typed like the handle. A `defineModel()` handle's type includes methods passed in its options. |
| Model manifest | `InferConstructor<typeof manifest>`, including methods declared inside the manifest. Methods passed separately to `defineModel()` are attached at runtime but missing from the type; pass the handle to get them. |
| Model constructor registered on another DAL | This DAL's constructor for the same model, found by the registry key the argument was registered under, and typed like the argument. |
| Table name or registry key | Untyped `ModelConstructor`, or the record types you pass as type arguments. |

What rev-dal guarantees:

- The returned value is the constructor registered on that DAL, the same one
  `dal.getModel(manifest.tableName)` returns. Its queries, writes, revision helpers
  and relation loading use that DAL.
- Lookup is synchronous. It does not query the database, register models, or call
  the bootstrap resolver. Register models first (for example with
  `initializeManifestModels(dal)`).
- A model missing from the DAL throws `Model '<tableName>' not found`, even if
  another DAL or the global resolver has it. After `disconnect()`, lookups fail
  until models are registered again.
- Handles and manifests resolve by their manifest `tableName`; on a DAL with a
  `schemaNamespace`, that is the registry key. Anything that is not a name,
  handle, registered constructor or manifest with a non-empty `tableName` throws
  a `TypeError`.

What it does not do:

- Check that a manifest matches the registered model. The manifest only supplies
  types, so pass the manifest the model was defined with.
- Change what your custom methods call. A method that uses another model through
  its global handle or `referenceModel()` still resolves that model globally; use
  `this.dal.getModel(...)` inside the method to stay on the same DAL.
- Copy handle-only values. `defineModel()`'s `statics` and the fallback methods
  passed to `referenceModel()` live only on the global handle. Because the result
  is typed like the handle, its type still lists them; read them from the handle.
- Run queries inside a transaction. Pass a transaction client as described in
  [Saving revisions and edit conflicts](revisions.md#saving-revisions-and-edit-conflicts).

## Defining Models

Models are split across two directories to avoid circular imports:

- **`models/manifests/`** – Schema declarations, types, validation helpers, and cross-model reference functions
- **`models/`** – Runtime behavior (complex static/instance methods that depend on other models)

### Basic Structure

```ts
// models/manifests/user.ts - Schema, types, validation helpers
import dal from 'rev-dal';
import type { ManifestInstance, ManifestModel } from 'rev-dal/lib/create-model';
import { referenceModel } from 'rev-dal/lib/model-handle';
import type { ModelManifest } from 'rev-dal/lib/model-manifest';
import type { ModelInstance } from 'rev-dal/lib/model-types';
import type { TeamInstance } from './team.js';

const { types } = dal;

// Model-specific options and helpers
const userOptions = {
  maxChars: 128,
  illegalChars: /[<>;"&?!./_]/,
  minPasswordLength: 6,
};

export function canonicalize(name: string): string {
  return name.toUpperCase();
}

function containsOnlyLegalCharacters(name: string): true {
  if (userOptions.illegalChars.test(name)) {
    throw new Error(`Username ${name} contains invalid characters.`);
  }
  return true;
}

const userManifest = {
  tableName: 'users',
  hasRevisions: false as const,
  schema: {
    id: types.string().uuid(4),
    email: types.string(),
    userMetaID: types.string().uuid(4),
    displayName: types
      .string()
      .max(userOptions.maxChars)
      .validator(containsOnlyLegalCharacters)
      .required(),
    suppressedNotices: types.array(types.string()),
    urlName: types
      .virtual()
      .returns<string | undefined>()
      .default(function (this: ModelInstance) {
        const displayName = this.getValue('displayName');
        return displayName ? encodeURIComponent(String(displayName).replace(/ /g, '_')) : undefined;
      }),
  },
  camelToSnake: {
    displayName: 'display_name',
    suppressedNotices: 'suppressed_notices',
    userMetaID: 'user_meta_id',
  },
  relations: [
    {
      name: 'meta',
      targetTable: 'user_metas',
      sourceKey: 'userMetaID',
      targetKey: 'id',
      hasRevisions: true,
      cardinality: 'one',
    },
    {
      name: 'teams',
      targetTable: 'teams',
      sourceKey: 'id',
      targetKey: 'id',
      hasRevisions: true,
      cardinality: 'many',
      through: {
        table: 'team_members',
        sourceForeignKey: 'user_id',
        targetForeignKey: 'team_id',
      },
    },
  ] as const,
} as const satisfies ModelManifest;

export type UserInstance = ManifestInstance<typeof userManifest> & {
  teams?: TeamInstance[];
};
export type UserModel = ManifestModel<typeof userManifest>;

// For models WITH relations, use intersection pattern for strong typing:
// export type UserInstance = ManifestInstance<typeof userManifest> & {
//   meta?: UserMetaInstance;
//   teams?: TeamInstance[];
// };

// Export reference helper for other models to use
export function referenceUser(): UserModel {
  return referenceModel(userManifest) as UserModel;
}

export { userOptions };
export default userManifest;
```

### Relation Definition

Relations are defined as plain objects in the manifest's `relations` array:

```ts
interface RelationDefinition {
  name: string;                     // Field name on the instance
  targetTable?: string;             // Target table name, OR use target()
  target?: () => unknown;           // Lazy model reference (has tableName)
  sourceKey?: string;               // Field on this model (default: 'id')
  targetKey?: string;               // Field on the target model (default: 'id')
  cardinality?: 'one' | 'many';     // Affects join strategy when using `true`
  hasRevisions?: boolean;           // Revision guards on the target (default below)
  through?: {                       // For many-to-many via junction table
    table: string;
    sourceForeignKey?: string;
    targetForeignKey?: string;
  };
}
```

A `target()` callback can return a handle from `referenceModel()` or
`defineModel()`. The source manifest can initialize before the target model is
registered. When supplied, `targetTable` provides the table name directly.

`sourceKey` names a field of this model, or a key of its `camelToSnake`
mapping, and resolves to that field's column. With a `target()`, `targetKey`
names a field of the target model, `id` when omitted, and resolves through the
target's mapping;
`defineModel()` and `referenceModel()` reject unknown keys at compile time.
Relations given only `targetTable`, or a `through` junction, are not checked,
and their `targetKey` is the target's column name.

`hasRevisions` controls whether queries through the relation see only current
target rows: `_old_rev_of IS NULL` and not deleted. It applies to inline joins,
`whereRelated()`, `relation.field` paths in `orderBy()` and `distinctOn()`,
`getJoin()` batch loads, and `loadManyRelated()`.

- A relation declared with `target()` defaults it from the target manifest, so
  a relation to a revisioned model is guarded unless it sets
  `hasRevisions: false` to join all revisions.
- Declaring `hasRevisions: true` for a target manifest without revisions throws
  when the model initializes.
- A relation given `targetTable` has no manifest to default from, so it is
  guarded only when it declares `hasRevisions: true`.

Example with a many-to-many relation:

```ts
relations: [
  {
    name: 'teams',
    targetTable: 'teams',
    sourceKey: 'id',
    targetKey: 'id',
    hasRevisions: true,
    through: {
      table: 'team_members',
      sourceForeignKey: 'user_id',
      targetForeignKey: 'team_id',
    },
    cardinality: 'many',
  },
]
```

```ts
// models/user.ts - Runtime behavior
import { defineModel, defineStaticMethods } from 'rev-dal/lib/create-model';
import userManifest, { type UserInstance, type UserModel } from './manifests/user.ts';
import type { TeamInstance } from './manifests/team.ts';

const userStaticMethods = defineStaticMethods(userManifest, {
  async findByEmail(this: UserModel, email: string) {
    return this.filterWhere({ email }).run();
  },

  async getWithTeams(this: UserModel, id: string) {
    const user = await this.get(id);
    if (user) {
      const teamsByUser = await this.loadManyRelated('teams', [id]);
      (user as UserInstance).teams = (teamsByUser.get(id) ?? []) as TeamInstance[];
    }
    return user;
  }
});

export default defineModel(userManifest, { staticMethods: userStaticMethods });
```

### Column reference conventions

Query operations interpret mapped column names using PostgreSQL identifier
rules: unquoted `LegacyCode` refers to `legacycode`, while `"LegacyCode"`
refers to the exact mixed-case identifier. Ordinary reads, projections, batch
filters, correlated predicates, counters, filtered updates, and instance saves
use this convention. When a batch filter names a declared field that has no
mapping, the field name itself is the SQL column name. On UTF-8 databases, folding changes
ASCII `A`–`Z` only:
unquoted `ÄCode` refers to `Äcode`. Projection results use the requested model
property names. Inline joined models decode to their configured storage keys so
public accessors retain mapped values, independent of SQL result-name folding.

For compatibility, `upsert()` and `insertIfAbsent()` treat mapped names as exact
database identifiers and quote them as literal names. A mapping of `LegacyCode`
therefore targets `"LegacyCode"` in those APIs. Use lowercase snake_case mappings
for models shared across all query and conflict-write operations. Defining a
mapping never renames or migrates a database column.

### Atomic upsert

Non-revisioned models expose `upsert(data, options)` to insert or update a row
in one PostgreSQL statement:

```typescript
const override = await EditorOverride.upsert(
  { userId, status, reason, actorId, decidedAt: new Date() },
  {
    conflictFields: ['userId'],
    updateFields: ['status', 'reason', 'actorId', 'decidedAt'],
    transaction, // optional existing transaction handle
  }
);
```

`conflictFields` must match a database unique constraint/index; composite keys
are supported. Both field lists must be non-empty and contain distinct persisted
schema field names. Field mappings, defaults and validators apply. Each update
field needs an explicit, defined value in `data`; only listed fields change on
conflict. The method returns the persisted model instance, including database
defaults, and rejects unknown and virtual fields. Conflict key values must be
non-null. Concurrent calls use PostgreSQL's atomic conflict handling.

Sensitive values may be inserted as with `create()`. Updating a sensitive field
requires listing it in `updateSensitive`; sensitive fields are omitted from the
returned instance unless listed in `includeSensitive`. Revisioned models reject
upsert to preserve revision history. `save()` keeps its existing behavior.

### Insert if absent

On non-revisioned models, `insertIfAbsent(data, { conflictFields, transaction })`
inserts a row and returns `true`. If a row conflicts on the specified unique
key, the method returns `false` and leaves that row intact. Use persisted schema
field names for the conflict target, including every field of a composite key.
Conflict values must be non-null. Defaults and validation apply, and
`transaction` is optional.

### Type Inference

Manifests drive all type inference. With TypeScript's `strictNullChecks`
enabled, a field's type depends on how it is declared:

| Declaration | Read (instances, projections, `returning`) | Create and update data |
| --- | --- | --- |
| `types.date()` | `Date \| null \| undefined` | optional, may be `null` |
| `types.date().required()` | `Date` | must not be `null` |
| `types.date().notNull()` | `Date` | optional, must not be `null` |
| `id` (any type) | always present | optional, must not be `null` |

Use `notNull()` for columns that are `NOT NULL` in the database but may be
omitted on create, because a `default()` or a database default fills them:

```ts
schema: {
  id: types.string().uuid(4), // UUID PRIMARY KEY DEFAULT gen_random_uuid()
  availableAt: types.date().notNull().default(() => new Date()),
  createdAt: types.date().notNull(), // NOT NULL DEFAULT NOW()
},
```

`notNull()` is a declaration about the table, like `hasRevisions`; it does not
add a database constraint. Validation rejects `null` for such fields, and
`create()` and `save()` return the values the database filled in. A
`default()` alone does not make a field present on reads, since an explicit
`null` or a row written by SQL can still store `NULL`. rev-dal treats `id` as
the primary key, so every row read back has one. An unsaved instance from
`new Model(data)` has no database-filled values, such as a generated `id` or
`createdAt`, until it is saved.

`types.string().enum(values)` restricts a field to the listed values at
runtime. Pass the values as a literal tuple to narrow the field's type to their
union, which then applies to instances, `filterWhere()` literals and operators,
projections, defaults, and create, update and `returning` data:

```ts
const jobStatuses = ['pending', 'processing', 'processed', 'failed'] as const;

schema: {
  status: types.string().enum(jobStatuses).required(),
  // status: 'pending' | 'processing' | 'processed' | 'failed'
},
```

Without `as const`, or with a single value (`enum('value')`), the field stays
typed as `string`.

Fields in a manifest's `expressions` section are SQL expressions evaluated by
PostgreSQL, typed by their declaration and present only in query results that
name them; see [Expression fields](queries.md#expression-fields). Virtual
fields, declared with `types.virtual()`, are computed in JavaScript when an
instance is created or saved and cannot be used in queries.

The following helpers derive model types from manifests:

- **Low-level helpers** (internal):
  - `InferData` and `InferVirtual` extract stored and virtual fields from schema builders
  - `InferInstance` switches between `ModelInstance` and `VersionedModelInstance` based on `hasRevisions`
  - `InferConstructor` produces the typed model constructor with CRUD methods
- **Convenience helpers** (recommended for manifest files):
  - `ManifestInstance<Manifest, InstanceMethods>` - cleaner than `InferInstance<MergeManifestMethods<...>>`
  - `ManifestModel<Manifest, StaticMethods, InstanceMethods>` - cleaner than `InferConstructor<MergeManifestMethods<...>>`
- **Bundle helpers for manifests**:
  - `ManifestTypes<Manifest, StaticMethods, InstanceMethods, Relations>` packages the data, virtual, instance, and model types
    into a single object.
  - `ManifestBundle<Manifest, Relations, StaticMethods, InstanceMethods>` builds on `ManifestTypes` and additionally returns
    typed `StaticMethods`/`InstanceMethods` mappings. Use this to keep manifest exports short without circular aliases.
- **Method mapping helpers**:
  - `StaticMethodsFrom`/`InstanceMethodsFrom` map plain method signatures to manifest-aware `this` types so authors don't need
    to annotate every method with `this: ModelType` or `this: InstanceType`. The generics are ordered as manifest, method map,
    then relation fields (plus instance methods for static methods) to match the call graph.
- Enable TypeScript's `noImplicitThis` (also enabled by `strict`) and use
  `defineStaticMethods(manifest, methods)` or `defineInstanceMethods(manifest, methods)`
  to infer `this` from the concrete manifest. For inline methods on an object
  declared with `satisfies ModelManifest`, use an explicit `this` parameter or
  move the methods into these helpers.

Example using `ManifestBundle` to keep manifests terse:

```ts
type ThingRelations = { files?: FileInstance[] };

type ThingTypes = ManifestBundle<
  typeof thingManifest,
  ThingRelations,
  { getWithData(id: string): Promise<ThingTypes['Instance']> },
  { populateUserInfo(user: UserAccessContext | null | undefined): void }
>;

type ThingInstance = ThingTypes['Instance'];
type ThingStaticMethods = ThingTypes['StaticMethods'];
type ThingInstanceMethods = ThingTypes['InstanceMethods'];
```

Method implementations can then omit explicit `this` annotations while still receiving the fully-typed model/instance context in the body.

**Relation Field Typing**: Use the intersection pattern to add strongly-typed relation fields:

```ts
// If you have static/instance methods, define base types first
type UserInstanceBase = ManifestInstance<typeof userManifest, UserInstanceMethods>;

// Add relation types via intersection - fields are optional since they're
// only populated when explicitly loaded via getJoin() or custom queries
export type UserInstance = UserInstanceBase & {
  meta?: UserMetaInstance;
  teams?: TeamInstance[];
};
```

This pattern avoids circular type errors when two models reference each other (e.g., Thing ↔ Review).

### Cross-Model References

Use `referenceModel()` to safely import other models without circular dependencies:

```ts
// In models/thing.ts
import { referenceReview, type ReviewInstance } from './manifests/review.ts';

const Review = referenceReview();

// Can now call Review.filterWhere(...) safely
const reviews = await Review.filterWhere({ thingID: thing.id }).run();
```

The manifest exports a typed reference function that returns a lazy proxy. The actual model is resolved at runtime after bootstrap completes.

Relations may target each other in both directions, for example a thread's `comments` and a comment's `thread`, with each reference function returning its `ManifestModel` type. Both relations keep their target's field types for joins, `whereRelated()` and relation aggregates.

### What Goes Where?

**Manifests** (`models/manifests/`) contain:
- Schema definitions as plain objects with `as const satisfies ModelManifest`
- Type exports (`UserInstance`, `UserModel`, etc.)
- Validation functions used in schema validators
- Model-specific constants and options
- Cross-model reference functions (`referenceUser()`, etc.)
- Simple helper functions with no external model dependencies

**Runtime models** (`models/`) contain:
- Complex static methods that query other models
- Instance methods that interact with related models
- Business logic that requires calling multiple models
- Methods that need fully-initialized DAL helpers

**Rule of thumb**: If it needs to call another model's methods, put it in `models/`. If it's pure validation, types, or schema, put it in `models/manifests/`.

## Debug Logger

`setDebugLogger` wires DAL logs into your app's logging system. The logger must
expose `db` and `error` functions and may expose `sql`. For example, with the
`debug` package:

```ts
import createDebug from 'debug';
import { setDebugLogger } from 'rev-dal';

setDebugLogger({
  db: createDebug('app:db'),
  error: createDebug('app:error'),
  sql: createDebug('app:db:sql'),
});
```

- **`db`** receives connection and migration messages and one short line per
  successful statement: its duration and the first 100 characters of its text.
- **`sql`** receives the full text of each successful statement and a
  description of its parameters, such as `2 (string, date)`. rev-dal formats
  these messages only when `sql` is present and, if it has an `enabled`
  property as `debug` loggers do, when that is true. Leaving it out, or
  disabled, costs nothing.
- **`error`** receives a failed statement's error, full text and parameter
  description.

Parameter values are never logged on any channel, since they can include
password hashes, tokens and personal data.

Statements sent by a query builder call are prefixed with a label naming the
model and method, and an ID shared by every statement of that call:

```
[notifications.chronologicalFeed #4f] Query executed in 2ms: SELECT ...
```

One call can send several statements: internal checks, the main statement, and
batch relation loads. Matching IDs group them even when concurrent requests
interleave. The ID is unique within the process; it is not meant to correlate
across processes. Labels cover the `filterWhere()` terminal methods (`run()`,
awaiting the query, `first()`, `count()`, `average()`, `aggregateGrouped()`,
`increment()`, `decrement()`, `update()`, `delete()`, `deleteById()`,
`chronologicalFeed()`, `sample()`) and projections from `select()` and
`selectRelated()`, and [`dal.sql`](queries.md#when-to-use-sql) queries, labeled
`sql` or `sql.<name>` with `label(name)`. Statements run through `dal.query()`
directly, or sent directly by model methods such as `get()` and `save()`, are
not labeled.
Revision helpers that query through `filterWhere()` carry the label of the
builder method they use, such as `pages.first`.

## SQL Grants Script

`setup-db-grants.sql` is parameterized. Example:

```bash
psql -v app_db=libreviews -v app_user=libreviews_user \
     -v test_db=libreviews_test -v test_user=libreviews_user \
     -f setup-db-grants.sql
```

## Core Building Blocks

- **DataAccessLayer (`src/lib/data-access-layer.ts`)** – Owns the shared `pg.Pool`, manages migrations, and keeps a per-instance `ModelRegistry` so constructors are isolated between DALs (useful for fixtures/tests). `getModel()` resolves names, handles and manifests in that registry; see [Resolving Models from a DAL Instance](#resolving-models-from-a-dal-instance).
- **Model runtime (`src/lib/model.ts`)** – Implements camelCase ↔︎ snake_case mapping, validation/default handling, change tracking, and persistence primitives consumed by every manifest-driven model.
- **Manifest system (`src/lib/create-model.ts`, `src/lib/model-manifest.ts`)** – Declarative manifests define schema, relations, revision support, and custom methods. `defineModel` returns a lazy proxy constructor whose types are inferred from the manifest.
- **Query builder (`src/lib/query-builder.ts`)** – Builds SQL fragments for predicates, joins, ordering, pagination, and deletes. `filterWhere` wraps it with typed predicates for day-to-day usage. The existing `rev-dal/lib/query-builder` subpath is supported. Modules under `src/lib/query/` are internal: the package does not export `rev-dal/lib/query/*`.
  - Chainables include `orderBy/limit/offset`, `whereIn`, `getJoin` (auto-selects inline or batch join based on cardinality; a to-one relation whose table is already in the query, such as a second relation to the same table, is batch-loaded). A relation's `_apply: qb => …` callback can filter (`filterWhere`), sort (`orderBy`/`asc`/`desc`), drop fields (`without`) and `limit` the related records per parent row, `whereRelated` (predicate on a related table via manifest metadata), and `chronologicalFeed` for date-backed limit+1 pagination.
- **Revision helpers (`src/lib/revision.ts`)** – Adds static/instance helpers (`createFirstRevision`, `newRevision`, etc.) to models flagged with `hasRevisions: true`.
- **Type helpers (`src/lib/type.ts`)** – Fluent schema builders that feed manifest inference, including virtual field descriptors and multilingual string support via `mlString`.
