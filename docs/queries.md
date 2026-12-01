# Queries and relations

[README](../README.md) · [Models](models.md) · [Revisions](revisions.md)

## Querying Data

Define and initialize your models as described in [Models and bootstrap](models.md).
Every manifest-based model ships a typed query entry point:

- **`Model.filterWhere(literal)`** – Typed builder defined in `rev-dal/lib/filter-where`. Features include:
  - Typed predicate literals keyed by manifest fields.
  - Operator helpers exposed via `Model.ops` (`neq`, `gt/gte/lt/lte`, `in/notIn`, `between/notBetween`, `containsAll`, `containsAny`, `jsonContains`, `not`, `like/ilike/notLike/notIlike`).
  - Automatic revision guards (`_old_rev_of IS NULL`, `_rev_deleted = false`) with opt-outs (`includeDeleted()`, `includeStale()`).
  - Revision history helpers: `getAllRevisions(documentId)` returns all revisions (current + archived), `getRevisionByRevId(revId, documentId)` finds a specific revision.
  - Fluent chaining (`and`, `or`, `revisionData`, `orderBy`, `orderByRelation`, `limit`, `offset`, `getJoin`, `whereRelated`, `whereIn`, `chronologicalFeed`, `delete`, `count`, `average`, `groupBy`, `aggregateGrouped`).
  - [`toSQL()`](#inspecting-generated-sql) returns the statement a query would send, without sending it, and `explain()` returns its plan.
  - Promise-like behaviour so `await Model.filterWhere({ ... })` works without `.run()`.
  - Input safety: `limit`/`offset` accept only non-negative integers and sort directions only `ASC`/`DESC` (case-insensitive); anything else throws a `TypeError`. An empty `whereIn(field, [])` or `ops.containsAny([])` matches no rows rather than dropping the filter.

Example:

```ts
const { containsAll, neq } = Thing.ops;
const things = await Thing.filterWhere({ urls: containsAll(targetUrls) })
  .and({ createdBy: neq(blockedUserId) })
  .orderBy('createdOn', 'DESC')
  .limit(25)
  .run();

// Aggregates reuse the same revision-safe predicates
const averageRating = await Review.filterWhere({ thingID }).average('starRating');
const reviewCount = await Review.filterWhere({ thingID }).count();

// Atomic counters for numeric schema fields (throws on non-numeric columns)
const { rows } = await User.filterWhere({ id: someUser }).increment('inviteLinkCount', {
  by: 1,
  returning: ['inviteLinkCount'],
});

// Or decrement the same field atomically
await User.filterWhere({ id: someUser }).decrement('inviteLinkCount', { by: 1 });

// Average rating per category
const avgPrices = await Product.filterWhere({})
  .groupBy('category')
  .aggregateGrouped('AVG', { aggregateField: 'price' });
// Returns: Map<string, number> { 'electronics' => 299.99, 'books' => 19.99, ... }

// String pattern matching with LIKE/ILIKE operators
const { ilike, notLike } = WikiPage.ops;
const searchResults = await WikiPage.filterWhere({ slug: ilike(`%${query}%`) }).run();
const nonMetaPages = await WikiPage.filterWhere({ slug: notLike('meta/%') }).count();

// Revision history lookups
const allRevisions = await WikiPage.filterWhere({})
  .getAllRevisions(page.id)
  .orderBy('_revDate', 'DESC')
  .run();

const specificRevision = await WikiPage.filterWhere({})
  .getRevisionByRevId(revId, page.id)
  .first();
```

### Field names

Builder methods take model field names, never database column names or SQL.
Each name is checked against the manifest in TypeScript and again at runtime,
where anything else throws a `TypeError` before a statement is built:

- `filterWhere()`, `and()`, `or()`, `whereIn()`, `orderBy()`, `distinctOn()`,
  `groupBy()`, `average()`, `aggregateGrouped()`'s `aggregateField`, counters,
  and `chronologicalFeed()` accept persisted schema fields, and revision fields
  such as `_revDate` on revisioned models. All but counters and
  `chronologicalFeed()` also accept [expression fields](#expression-fields).
  `AVG` and `SUM` require a numeric field.
- `orderBy()` and `distinctOn()` also accept `relation.field` paths on declared
  to-one relations. A dotted name always names a relation, even one named after
  the root table. `groupBy()` does not accept paths.
- `whereRelated(relation, field, value, operator?)` and
  `orderByRelation(relation, field)` accept persisted fields of the relation's
  target. With the default `=` comparison, `whereRelated()`'s value has that
  field's type, and `null` matches rows where the field is null. The operator
  must be one of `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `LIKE`, `NOT LIKE`,
  `ILIKE`, `NOT ILIKE`, `IS` or `IS NOT`; the value is always a bound
  parameter.
- A through relation's `orderByRelation()` orders by a junction column, which
  the manifest does not describe. Name it like a field (`joinedOn` for
  `joined_on`) or as the column; it must be a plain identifier. For a through
  relation declared with `cardinality: 'one'`, pass `{ source: 'junction' }`.
- `id` is accepted even when the manifest does not declare it, since rev-dal
  treats it as the primary key.
- A relation to a table without a registered model has no schema to check.
  `whereRelated()` and `orderByRelation()` accept a plain column name for it,
  converted from camelCase like junction columns.

Unknown relations throw rather than being ignored. Queries that need a column
outside the manifest, or an expression, belong in
[SQL](#when-to-use-sql).

### Expression fields

An expression field is a SQL expression over a model's own columns, declared
once under a name in the manifest's `expressions` section and used by that
name in queries:

```ts
const userManifest = {
  tableName: 'users',
  hasRevisions: false,
  schema: {
    id: types.string().uuid(4),
    username: types.string().required(),
    properties: types.object(),
  },
  expressions: {
    usernameLength: types.expression<number>(({ sql, col }) => sql`length(${col('username')})`),
    wikidataId: types.expression<string | null>(
      ({ sql, col }) => sql`${col('properties')}->>'wikidata'`
    ),
  },
} as const satisfies ModelManifest;

await User.filterWhere({ username: User.ops.like(pattern) })
  .orderBy('usernameLength')
  .orderBy('username');
await WikiPage.filterWhere({ wikidataId: null }).select('slug', 'title', 'wikidataId');
```

PostgreSQL evaluates an expression field wherever a query names it: in
`filterWhere()` literals and operators, `whereIn()`, `orderBy()`,
`distinctOn()`, `groupBy()`, `average()` and `aggregateGrouped()`, `select()`
and `selectRelated()`, `relation.field` paths, `whereRelated()`,
`orderByRelation()`, and a batch join's `fields`. The type argument of
`types.expression<T>()` is the field's type in all of them. This is the
difference from [virtual fields](models.md#type-inference), which JavaScript
computes after a row is loaded and which queries cannot use.

- **Only when named.** Instances loaded without a projection do not include
  expression fields; select them with `select()` or `selectRelated()`.
- **Read-only.** Create and update data, counters and `returning` lists reject
  expression fields.
- **Columns through `col()` only.** `col()` names a persisted schema field of
  the same model and renders its column qualified for wherever the query uses
  the expression, including joined relations. The `sql` tag accepts only
  `col()` references as interpolations; write constants in the SQL text.
  Naming one of the model's columns directly in the text throws, since only
  `col()` lets rev-dal qualify the column and know whether it is sensitive.
  An expression cannot reference another expression field.
- **No query-time values.** The text cannot contain `$n` placeholders. An
  expression that needs a value chosen at query time belongs in
  [SQL](#when-to-use-sql).
- **Sensitive by inheritance.** An expression referencing a sensitive field
  requires `includeSensitive()` (or a relation's `includeSensitive`) to be
  selected, and batch joins do not load it. Filtering and ordering by it are
  allowed, as for sensitive fields.

Declarations are checked when the model initializes: unknown or virtual
fields in `col()`, columns named directly, placeholders, other interpolations
and names that clash with a schema field or relation throw. `toSQL()` shows each expression where it is
used, wrapped in parentheses.

#### Relation aggregates

An expression field can also aggregate each row's related rows through a
declared to-many relation:

```ts
expressions: {
  commentCount: types.count('comments'),             // number
  lastCommentAt: types.max('comments', 'createdAt'), // Date | null
  firstCommentAt: types.min('comments', 'createdAt'),
  totalScore: types.sum('comments', 'score'),        // number | null
  averageScore: types.avg('comments', 'score'),
},

await Thread.filterWhere({ category })
  .orderBy('lastCommentAt', 'DESC')
  .limit(20)
  .select('id', 'title', 'commentCount', 'lastCommentAt');
```

Each aggregate is a correlated subquery in the same statement, so it composes
like any expression field. The target's revision guards apply inside it.
A parent without related rows gets `0` for `count()` and `null` otherwise.
`count()` returns a number, `sum()` and `avg()` numbers or `null`, and `min()`
and `max()` the related field's type or `null`. The aggregated field may be a
persisted or expression field of the target; an aggregate over a sensitive
field is sensitive. Through relations are supported; relations with a custom
join condition are not. The relation and field are checked in the types and
when the aggregate is first used.

### Selecting fields without loading models

Use `select(...fields)` as the final query-building step to fetch only the
persisted fields you need. It returns a promise-like query with `run()` and
`first()`. Results are plain objects with exactly the selected properties, typed
as read-only and shallowly frozen at runtime. They have no model methods such as
`save()`. Nested JSON values are not frozen.

```ts
const accounts = await Account.filterWhere({ isActive: true })
  .orderBy('id')
  .limit(25)
  .select('id', 'displayName');
// Only id and displayName are selected in SQL; other fields are unavailable.

const revisionIds = [currentRevId, ...sourceRevisionIds];
const counters = await WikiPage.filterWhere({})
  .getAllRevisions(page.id)
  .revisionData({ _revID: WikiPage.ops.in(revisionIds) })
  .select('_revID', 'bodyEditCounts');
// Fetches revision IDs and counters without transferring historical bodies.

const account = await Account.filterWhere({ id: accountId })
  .includeSensitive('email') // Required if email is marked sensitive
  .select('id', 'email')
  .first(); // Selected row or null
```

Selections use public model field names, including camelCase mappings and, on
revision-enabled models, metadata such as `_revID` and `_revDate`. Returned names
and value types follow those fields; SQL columns are aliased to the public names.
Values come from the PostgreSQL driver without model defaults, virtual-field
calculation, or hydration hooks. Unknown fields and virtual fields are rejected.
Selecting a sensitive field without an explicit `includeSensitive()` opt-in
throws; opting in does not add that field unless it is also selected.

Apply filters, revision-history helpers, sorting, pagination, and sensitive-field
opt-ins before `select()`. The projection captures the query and parameter values
at that point; later changes to the original builder do not affect it. Normal
revision guards still apply unless disabled with the existing revision helpers.
`first()` returns `null` when no row matches. It limits the query to one row and
preserves `limit(0)`. In contrast, `Model.get(id)` returns an instance or throws
`DocumentNotFound` when the record does not exist.

An empty selection is rejected. Projection cannot be combined with `getJoin()`,
`whereRelated()` (which currently creates a join), or `groupBy()`; no identity
or grouping columns are added implicitly. Use
`aggregateGrouped()` for grouped aggregates. Existing `defineView()` / `fetchView()`
views continue to project hydrated models in JavaScript and do not reduce SQL
result columns.

SQL result aliases used for projections, filtered updates, inline hydration,
batch metadata, and relation loaders are internal and short. Only allocated metadata is
removed during decoding; persisted fields keep their PostgreSQL result names.
When a relation falls back to selecting all columns without schema metadata,
a metadata-only query discovers result names before allocating internal aliases.

Requested model property names are restored when decoding projections and filtered-update return values, including
names longer than PostgreSQL’s identifier limit.

Typed revisioned targets can project revision fields such as `_revID` and
`_revDate`, just as root projections can. `orderBy()` on a root model field
uses the root column even when a joined model maps a field to the same column name.

Projection column references follow the [column reference conventions](models.md#column-reference-conventions),
including PostgreSQL folding for unquoted names. Result property names retain
the requested model field spelling.

### Selecting fields from to-one relations

Use `selectRelated()` to select fields from the root model and its declared
to-one relations. Declare a typed `target: () => RelatedModel` in the manifest
to infer its persisted field names and types. Relations declared with only
`targetTable` also support projection, with untyped selected field values.
Register the target model on the DAL instance that runs the query. If
cardinality is omitted or `undefined`, direct relations whose mapped source
column differs from `id` default to to-one. A supplied `sourceColumn` takes
precedence over `sourceKey`. If any possible source resolves to `id`, specify
`cardinality: 'one'` to use the relation in a projection. An omitted or `undefined`
`through` setting makes a relation direct. Through relations require explicit
`cardinality: 'one'` for projection.

Relations with custom target or junction conditions can be projected only when
no alias is needed. Repeated tables and self-relations require aliases;
selecting a custom-condition relation in those cases throws. Use a separate
relation read when that combination is needed.

```typescript
const rows = await Notification.filterWhere({ recipientId })
  .orderBy('id')
  .limit(25)
  .selectRelated({
    fields: ['id', 'createdAt'],
    relations: { actor: { fields: ['displayName'] } },
  });
```

Conditional root field lists in both `select(...fields)` and `selectRelated()`
preserve their alternatives in the result type, including union-valued selectors
inside a field list. Unconditionally selected fields remain present. To keep
type checking bounded, the type tracks up to 16 combinations of union-valued
selectors in a field list. Remaining conditional fields become optional when
expanding another selector would exceed that budget. Dynamic field arrays are
also conservative about field presence. Fixed fields on either side of a
variable-length spread stay required.
Narrow the returned object before accessing a field selected by only one branch.

Undefined relation selections are skipped. A selection that may be undefined
produces an optional relation property; a definitely undefined selection adds
no property to the result. When the entire `relations` object is conditional,
narrow the result by checking which relation property is present.

The root ordering and pagination apply to the projected result. Each requested
relation is a plain object containing only its selected fields, or `null` if
the left join has no match. Sensitive fields require `includeSensitive()` on
the root or the `includeSensitive` list in the relevant relation selection.

### Selecting the first row in each group

Use `distinctOn(...fields)` to select one row per combination of persisted field
values. Start the ordering with the grouping fields, then add the sort order
that picks a winner in each group. Finish with a unique field to break ties.
Grouping fields can be omitted from the projection.

```typescript
const latest = await ForumComment.filterWhere({})
  .distinctOn('thread.category')
  .orderBy('thread.category')
  .orderBy('createdAt', 'DESC')
  .orderBy('id', 'DESC')
  .selectRelated({
    fields: ['id', 'createdAt'],
    relations: { thread: { fields: ['category'] } },
  });
```

A declared to-one relation can supply a grouping field using `relation.field`
in `distinctOn()`. Use the same path in `orderBy()` or pass the relation and
field separately to `orderByRelation()`. For a through relation,
`orderByRelation()` defaults to the junction column. Pass
`{ source: 'target' }` as the fourth argument to order by a modeled field on
the to-one target. The left join gives
missing relations a null grouping key. You can add a `whereRelated()` filter
on the same relation before or after grouping.
For revision history across documents, see
[selecting one revision per document](revisions.md#selecting-one-revision-per-document).

### Composite chronological cursors

For feeds whose timestamps can tie or have microseconds, pass a persisted,
unique tie-breaker such as `id`. Supported PostgreSQL tie-breaker types are
`text`, `varchar`, `char`, `uuid`, `smallint`, `integer`, `bigint`, `numeric`,
and `boolean`. Floating-point and other database types are rejected. The DAL
checks the database type with a metadata query on each composite-feed page;
model field declarations alone do not establish cursor precision. The database orders by the timestamp and
tie-breaker in the same direction and excludes rows with null cursor fields.
Pass the returned cursor object unchanged to the next page. Its timestamp
and tie-breaker are lossless strings taken directly from PostgreSQL.

```typescript
const page = await Change.filterWhere({}).chronologicalFeed({
  cursorField: 'createdAt',
  tieBreaker: 'id',
  direction: 'DESC',
  limit: 25,
  cursor: previousPage?.nextCursor,
});
```

`nextCursor` is available while more rows exist in the requested direction.
Every non-empty composite page also provides `lastCursor`, including the
final page. For an ascending feed, save it and pass it back as `cursor` to poll
for new rows. An empty page has no cursor, so keep the previous one.

Omitting `tieBreaker` uses the original single-field cursor API.

Composite feeds reject all inline joins, including those introduced by
`whereRelated()`: declared cardinality does not prove database uniqueness,
and duplicate root rows cannot be traversed with a root cursor. Use `whereExists()` to
filter roots by matching children, and batch joins to load child collections.

### Transaction-bound reads

Locking reads require an active transaction at execution time, including when
rerunning a compiled projection. A checked-out client alone is insufficient;
use `dal.transaction()` or explicitly issue `BEGIN`. Before executing a locking
read, the DAL verifies the transaction block with a temporary savepoint.

Use `withTransaction(transaction)` on a query builder before executing or
projecting the query. Model rows, projections, aggregates, and batch joins
use that client and see writes already made in the same transaction.
`Model.get(id, { transaction })` and `Model.getAll({ transaction }, ...ids)`
also accept a client.
If a relation is named `transaction` or `forUpdate`, pass read settings as the
third argument to `get()`, for example `Model.get(id, { transaction: true },
{ transaction })`.

`increment()` and `decrement()` use the client bound with `withTransaction()`,
so the counter change commits or rolls back with the transaction.

To lock matching root rows until the transaction ends, chain `forUpdate()`
or pass `forUpdate: true` to `get()` or `getAll()`. A locking read requires a
client from an active transaction and works with projections. Chain
`forUpdate({ skipLocked: true })` to omit rows another transaction holds.

### Atomic filtered updates

On non-revisioned models, chain `update(assignments, options)` after an explicit
`filterWhere()` predicate. PostgreSQL checks the predicate and writes the literal
values in one statement. The result contains `rowCount` and, if you specify
`returning: ['field']`, plain rows with the selected fields. Returning lists use
the same [selection typing](#selecting-fields-from-to-one-relations) as projections:
conditional selectors require narrowing, and dynamic arrays make potentially
omitted fields optional.

```typescript
const claim = await ResetToken.filterWhere({ id, usedAt: null })
  .update({ usedAt: new Date() }, { returning: ['userId'], transaction });
```

Field mappings and schema validators apply. List sensitive assignments in
`updateSensitive` and opt into sensitive return fields with `includeSensitive()`.
You can supply a transaction through the update options or `withTransaction()`.
Updates operate on the root table. Pair `orderBy()` with `limit()` to select
and update a batch in one statement. Limited updates identify the selected rows
by the model's mapped `id` column. rev-dal checks the database catalog and
rejects the update unless that column is `NOT NULL` and has a single-column,
non-partial, non-deferrable unique constraint or primary key. A passing check
is remembered for the DAL instance. Keep the key stable: rev-dal cannot detect an application that
changes `id` values while claims run.
The statement locks the selected rows automatically. Add `forUpdate({ skipLocked: true })` to let competing workers
take different batches without waiting on each other's row locks.

```typescript
const claim = await Job.filterWhere({ status: 'pending', availableAt: Job.ops.lte(now) })
  .orderBy('availableAt')
  .orderBy('id')
  .limit(10)
  .forUpdate({ skipLocked: true })
  .update({ status: 'processing' }, { returning: ['id'] });
```

The returned rows follow the locking query’s selection order, including when
a concurrent write changes a sort key. Add a unique tie-breaker for
deterministic ordering. A claim can run directly on the pool
or participate in an explicit transaction. Joins, grouping, and offsets are
unsupported for filtered updates.

### Deleting records

See [Revisions](revisions.md) for soft deletion and transaction behavior.

- `delete()` requires at least one predicate; an unfiltered builder throws instead of emptying the table. `deleteById(id)` on a `filterWhere` builder also respects the builder's predicates.
- Pass `{ transaction }` with a checked-out client from `dal.transaction()` to run a model, instance, or filtered delete in that transaction.
- A filtered delete also uses the client bound with `withTransaction()`. An explicit client in the delete options takes precedence.
- On models with revision tracking, the normal delete is the soft `deleteAllRevisions(user)`. Hard deletes (`filterWhere(...).delete()`, `deleteById()`, `Model.delete(id)`, `instance.delete()`) throw unless you pass `{ purge: true }`. A purge permanently removes the matched documents **and** their archived revisions:

```ts
await doc.deleteAllRevisions(user);                // soft delete (keeps history)
await Thing.delete(thingId, { purge: true });      // permanent, removes all revisions
```

### Grouped Aggregations

Use `groupBy()` and `aggregateGrouped()` for batched aggregations. Pass exactly one grouping column to `aggregateGrouped()`, which returns a map keyed by that column.

```ts
// Batch fetch review counts for multiple things in a single query
const { in: inOp } = Review.ops;
const counts = await Review.filterWhere({ thingID: inOp(thingIds) })
  .groupBy('thingID')
  .aggregateGrouped('COUNT');

things.forEach(thing => {
  thing.reviewCount = counts.get(thing.id) ?? 0;
});
```

Supports `COUNT`, `AVG`, `SUM`, `MIN`, `MAX`. Returns `Map<string, number>` keyed by the first `groupBy` field. For aggregates other than COUNT, specify `aggregateField` option.

Relation filters such as `whereRelated()` join their relation into the
aggregate query. A join to a to-many relation would repeat rows and skew the
results, so `average()` and `aggregateGrouped()` reject it; filter such
relations with `whereExists()` instead.

Grouping keys and aggregated values are returned to the caller, so a sensitive
field or expression used as either requires `includeSensitive()`, as for
`select()`. The same applies to `average()`. Filtering and ordering by
sensitive fields need no opt-in.

### Inspecting generated SQL

`toSQL()` returns the statement a query would send, as `{ text, params }`,
without sending it. Without an argument it describes `run()`. To describe
another terminal method, pass a callback that calls it on the query it
receives and returns its result:

```ts
const query = ForumComment.filterWhere({})
  .whereRelated('thread', 'attachedType', null)
  .distinctOn('thread.category')
  .orderBy('thread.category')
  .orderBy('createdAt', 'DESC');

const { text, params } = await query.toSQL();
await query.toSQL(q => q.count());
await query.toSQL(q => q.selectRelated({ fields: ['id'], relations: { thread: { fields: ['title'] } } }));
await Job.filterWhere({ status: 'pending' }).toSQL(q => q.update({ status: 'claimed' }));
```

The callback receives a copy, so `toSQL()` leaves the original query
unchanged. The returned text is exactly what execution sends, including
revision guards, joins, `DISTINCT ON`, locking clauses, and the extra row a
chronological feed requests to detect another page. It works for row queries
and projections, aggregates, filtered updates, counters, deletes, and feeds.

What `toSQL()` does not cover:

- **Database checks.** Execution queries the database before some statements:
  a composite feed checks its tie-breaker's column type, a limited filtered
  update checks the table's key, and a locking read checks that its
  transaction is active. `toSQL()` skips these checks, so it needs no
  connection. A locking read still requires `withTransaction()`.
- **Batch relation loads.** Relations loaded with `getJoin({ relation: {} })`
  run in separate statements that depend on the root query's results. Only the
  root statement is returned.

Validation errors that execution raises before sending a statement, such as an
inline join in a composite feed or an offset in a filtered update, are raised
by `toSQL()` too. A terminal method that sends no statement, such as a feed
with `limit: 0`, makes `toSQL()` throw.

`params` holds the actual bound values. Treat it like the data it contains
before logging it.

`explain()` runs PostgreSQL's `EXPLAIN` on the statement `toSQL()` would
return and returns the plan, so you can check index use without copying SQL
out. It takes the same optional callback, followed by options:

```ts
const plan = await query.explain();                                  // text plan
const [json] = await query.explain({ format: 'json' });              // PostgreSQL's JSON plan
await query.explain(q => q.count(), { analyze: true });              // executes the count
await Job.filterWhere({ status: 'pending' }).orderBy('availableAt').limit(10)
  .explain(q => q.update({ status: 'claimed' }), { analyze: true }); // rolled back
```

The plan runs on the query's transaction client, if it has one, and is
returned rather than logged. Like `toSQL()`, it covers the root statement
only, not batch relation loads.

`analyze: true` executes the statement to report actual times and row counts.
For filtered updates, counters, deletes, claims, and locking reads, rev-dal
runs the statement inside a savepoint and rolls back to it afterwards: within
the query's transaction when it has one, otherwise within a new transaction.
Rolling back undoes the rows written and releases the locks taken, but not
effects outside the transaction, such as sequence values the statement
consumed. Analyzed writes on the same transaction client run one at a time.
Do not send other statements on that client while one runs: the rollback
would undo them too.
Analyzing a read executes it normally.

## Batch Loading Relations

The DAL provides `Model.loadManyRelated()` for efficiently loading direct relations
and many-to-many associations through junction tables. This is especially useful
when hydrating lists of records with their related data (the "N+1 query" problem).

### Loading relations with getJoin()

`getJoin({ relation: true })` joins a to-one relation inline and batch-loads a
to-many relation; `getJoin({ relation: {} })` always batch-loads it. Either way,
a to-one relation is its target model instance or `null`, and a to-many
relation is an array of instances. For relations declared with a typed
`target()`, the returned instances' types include these properties.

Pass `fields` to batch-load only some of the target's fields:

```typescript
const page = await Notification.filterWhere({ userId })
  .getJoin({ actor: { fields: ['displayName'] } })
  .chronologicalFeed({ cursorField: 'createdAt', tieBreaker: 'id', limit: 20 });

page.rows[0].actor; // Readonly<{ id: string; displayName: string }> | null
```

The relation is then a plain read-only row of the listed fields and the target
field the relation joins on, not a model instance. Fields must be persisted or
expression fields and not sensitive, and the field the relation joins on must
not be sensitive either. The list is read when `getJoin()` is called. A query
loads each relation in one shape, so a later `getJoin()` cannot switch a
relation between instances and `fields`. `fields` composes with an `_apply` callback's filters, ordering
and limit, but not with `without()`. Revision guards on the target still
apply, and feed cursors and pagination are unaffected.

### Filtering relation history

In a `getJoin()` relation's `_apply` callback, use `filterWhere()` for
persisted fields and `revisionData()` for revision metadata. The callback's
`ops` provides the same comparison operators as a root query. Declare a typed
relation target in the manifest to check field names and predicate values.
Relations to revisioned targets apply revision guards (see
[Relation Definition](models.md#relation-definition)). `includeStale()` includes
archived rows and `includeDeleted()` includes deleted rows. Each option
controls its own guard.

```typescript
const authors = await Author.filterWhere({}).getJoin({
  edits: {
    _apply: qb => qb.includeStale()
      .revisionData({ _revDate: qb.ops.lte(cutoff) })
      .whereExists(Revert, {
        not: true,
        filterWhere: { confirmed: true },
        correlate: [
          ['pageId', '=', 'pageId'],
          ['revertedAt', '>', '_revDate'],
          ['restoredBefore', '<', '_revDate'],
        ],
      })
      .asc('_revDate')
      .limit(5, { strategy: 'lateral' }),
  },
});
```

`whereExists()` also works on root `filterWhere()` queries. Each comparison
lists the inner model's field, a comparison operator, and the outer model's
field. Use `{ coalesce: ['_oldRevOf', 'id'] }` on either side when current and
archived rows need a shared document key. Each operand must be a persisted field
of its model. Revision metadata is available on models with revision tracking.
The inner model's own revision
guards apply unless you opt out through `includeStale` or `includeDeleted`.
Handles resolve through the query's DAL. Correlated filters compare ordinary
values, including arrays and JSON objects, for equality. Use `ops.in()` for
membership. Inside an `_apply` callback's own `filterWhere()`, a bare array
is an equality value for a field declared with `types.array()`. For scalar
fields, a bare array remains membership shorthand. If no target model is
registered, batch filters use the membership shorthand for bare arrays.

Membership casts supplied to `whereIn()`, `ops.in()`, or `ops.notIn()` must be
PostgreSQL type names, such as `uuid[]`, `app.status[]`, or
`character varying(12)[]`. SQL expressions and comments outside quoted
identifiers are rejected before execution.

Filters and existence checks run before the related-row limit. By default,
the DAL ranks related rows per parent in a single set-based query. Use
`limit(count, { strategy: 'lateral' })` on an indexed relation to give PostgreSQL
the option to stop scanning each parent's rows once it has enough matches.
An index starting with the relation key and then the order column supports
that plan.

### Basic Usage

```ts
// Load teams for multiple reviews in a single query
const reviewIds = reviews.map(r => r.id);
const reviewTeamMap = await Review.loadManyRelated('teams', reviewIds);

// Populate each review with its teams
reviews.forEach(review => {
  review.teams = reviewTeamMap.get(review.id) || [];
});
```

### How It Works

`loadManyRelated()` uses the relation metadata defined in your manifest to:

1. Build a single SQL query that filters the target column directly or joins through a junction table
2. Apply revision system guards (`_old_rev_of IS NULL`, `_rev_deleted = false`) when needed
3. Group results by source ID
4. Return a `Map<sourceId, TargetInstance[]>` for easy assignment

**Before** (manual SQL):
```ts
const query = `
  SELECT rt.review_id, t.* FROM teams t
  JOIN review_teams rt ON t.id = rt.team_id
  WHERE rt.review_id IN (${placeholders})
    AND (t._old_rev_of IS NULL)
    AND (t._rev_deleted IS NULL OR t._rev_deleted = false)
`;
const result = await dal.query(query, reviewIds);
// Manual grouping logic...
```

**After** (DAL helper):
```ts
const reviewTeamMap = await Review.loadManyRelated('teams', reviewIds);
```

### Requirements

The relation must be defined in your model's manifest with a target model registered
on the DAL. For many-to-many relations, provide a `through` object specifying the
junction table and its `sourceForeignKey` and `targetForeignKey` columns. For direct
relations, `targetKey` identifies the target field matched against the supplied
source values. Revision guards follow the relation's `hasRevisions` setting, as
described in [Relation Definition](models.md#relation-definition).

For example, a user's direct `posts` relation can use `sourceKey: 'id'` and
`targetKey: 'authorID'`. Calling `User.loadManyRelated('posts', userIds)` returns
posts grouped by author ID. The helper uses the values you supply; it does not
fetch source rows to resolve a different `sourceKey`.

Example manifest configuration:
```ts
const reviewManifest = {
  tableName: 'reviews',
  hasRevisions: true as const,
  schema: { /* ... */ },
  relations: [
    {
      name: 'teams',
      targetTable: 'teams',
      sourceKey: 'id',
      targetKey: 'id',
      hasRevisions: true,
      through: {
        table: 'review_teams',
        sourceForeignKey: 'review_id',
        targetForeignKey: 'team_id',
      },
      cardinality: 'many',
    },
  ] as const,
} as const satisfies ModelManifest;
```

### Edge Cases

- **Empty input**: Returns empty `Map` when given `[]`
- **No matches**: Returns empty `Map` when no associations exist
- **Deleted records**: Excludes archived and deleted related records when the relation applies revision guards
- **Sensitive fields**: Excluded from loaded records, as with inline joins
- **Type safety**: Results are typed as `Map<string, ModelInstance<JsonObject, JsonObject>[]>`, requiring a cast to the specific target type when needed

## Writing Many-to-Many Associations

The DAL provides `Model.addManyRelated()` for batch-inserting associations into many-to-many junction tables. This complements `loadManyRelated()` by handling the write side of many-to-many relationships.

### Basic Usage

```ts
// Associate a thing with multiple files
const Thing = dalFixture.getModel('things');
await Thing.addManyRelated('files', thingId, [file1.id, file2.id]);

// Associate a review with teams
const Review = dalFixture.getModel('reviews');
await Review.addManyRelated('teams', reviewId, teamIds);
```

### How It Works

`addManyRelated()` uses the relation metadata defined in your manifest to:

1. Build a parameterized INSERT query for the junction table
2. Apply schema namespace prefixing for test isolation
3. Handle duplicate associations gracefully via `ON CONFLICT DO NOTHING` (default)
4. Validate inputs and provide helpful error messages

**Before** (manual SQL):
```ts
const runtime = this.constructor as Record<string, any>;
const dalInstance = runtime.dal as Record<string, any>;
const junctionTable = dalInstance.schemaNamespace
  ? `${dalInstance.schemaNamespace}thing_files`
  : 'thing_files';
const insertValues: Array<string | undefined> = [];
const valueClauses: string[] = [];
let paramIndex = 1;

validFiles.forEach(file => {
  valueClauses.push(`($${paramIndex}, $${paramIndex + 1})`);
  insertValues.push(this.id, file.id);
  paramIndex += 2;
});

if (valueClauses.length) {
  const insertQuery = `
    INSERT INTO ${junctionTable} (thing_id, file_id)
    VALUES ${valueClauses.join(', ')}
    ON CONFLICT DO NOTHING
  `;
  await dalInstance.query(insertQuery, insertValues);
}
```

**After** (DAL helper):
```ts
const Thing = this.constructor as ThingModel;
await Thing.addManyRelated('files', this.id!, validFiles.map(f => f.id!));
```

### Requirements

The relation must be defined in your model's manifest with:
- A `through` object specifying the junction table
- Proper `sourceForeignKey` and `targetForeignKey` columns
- `cardinality: 'many'`

Example manifest configuration:
```ts
const thingManifest = {
  hasRevisions: true as const,
  tableName: 'things',
  relations: [
    {
      name: 'files',
      targetTable: 'files',
      sourceKey: 'id',
      targetKey: 'id',
      hasRevisions: true,
      through: {
        table: 'thing_files',
        sourceForeignKey: 'thing_id',
        targetForeignKey: 'file_id',
      },
      cardinality: 'many',
    },
  ] as const,
} as const satisfies ModelManifest;
```

### Conflict Handling

By default, duplicate associations are silently ignored:

```ts
// Associate once
await Review.addManyRelated('teams', reviewId, [teamId]);

// Associate again - no error, no duplicate row
await Review.addManyRelated('teams', reviewId, [teamId]);
```

For strict validation, use `{ onConflict: 'error' }`:

```ts
await Review.addManyRelated('teams', reviewId, [teamId], { onConflict: 'error' });
// Throws if association already exists
```

### Edge Cases

- **Empty input**: Returns immediately when given `[]` with no database query
- **Invalid relation**: Throws helpful error listing available relations
- **Non-junction relation**: Throws error if relation doesn't have a `through` table
- **Invalid source ID**: Throws error for empty or non-string source IDs
- **Schema isolation**: Automatically handles test namespace prefixing

### Instance Method Pattern

When writing instance methods that create associations, follow this pattern:

```ts
async addFilesByIDsAndSave(this: ThingInstance, fileIDs: string[]): Promise<ThingInstance> {
  // 1. Validate and fetch related records
  const { in: inOp } = File.ops;
  const validFiles = await File.filterWhere({ id: inOp(fileIDs as [string, ...string[]]) }).run();

  if (!validFiles.length) {
    return this;
  }

  // 2. Insert associations using static helper
  const Thing = this.constructor as ThingModel;
  await Thing.addManyRelated('files', this.id!, validFiles.map(f => f.id!));

  // 3. Update in-memory representation
  this.files = [...(this.files ?? []), ...validFiles];

  return this;
}
```

## When to use SQL

rev-dal's query builder covers queries rooted in one model: filters and
operators, declared relations, ordering, grouping and aggregates, pagination,
chronological feeds, row locking, and filtered updates and deletes. The
builder applies revision guards, keeps sensitive fields out of results unless
requested, types its results from the manifest, and rejects combinations it
cannot run correctly. Write queries with the builder whenever it can express
them.

Write queries that combine tables in ways the builder does not model with
`dal.sql`:

- `UNION`s across models
- `LATERAL` joins and scalar subqueries over several tables
- recursive CTEs
- expressions that need a value chosen at query time
- one-off reports and maintenance statements

`dal.sql` is a tagged template. Every interpolated value is bound as a `$n`
parameter, so values never become SQL text. Table and column names come from
models through `dal.sql.table(model, alias)`, which takes a handle, manifest,
constructor or table name:

```typescript
const t = dal.sql.table(ForumThread, 't');
const c = dal.sql.table(ForumComment, 'c');
const rows = await dal.sql<{ id: string; comments: number }>`
  SELECT ${t.col('id')} AS id, COUNT(${c.col('id')})::int AS comments
  FROM ${t} LEFT JOIN ${c} ON ${c.col('threadId')} = ${t.col('id')} AND ${c.current()}
  WHERE ${t.current()} AND ${t.col('category')} = ${category}
  GROUP BY 1
  ORDER BY ${t.col('title')} = ${preferredTitle} DESC, 2 DESC`;
```

- `${t}` renders the model's table (with any schema namespace) and its alias.
- `t.col(field)` renders a persisted or [expression field](#expression-fields)
  qualified with the alias; in TypeScript, `field` is checked against the
  model. Naming a sensitive field selects it, so name only what the query
  needs.
- `t.current()` renders the revision guard for current, non-deleted rows of a
  revisioned model. rev-dal adds no guards on its own here.
- `t.columns()` renders the model's non-sensitive persisted columns, so rows
  can be passed to `Model.createFromRow()` to get instances.
- The row type argument is an assertion, not a check.

A `dal.sql` query is sent when awaited or when `run()` or `first()` is called.
`toSQL()` returns its statement, `withTransaction(client)` runs it on a
transaction client, and `label(name)` labels its log lines `[sql.name #id]`
(default `sql`) on the same [debug channels](models.md#debug-logger) as
builder queries.

`dal.query(text, params)` remains available and runs a statement exactly as
written, without a call label. Unlike `dal.sql`, it leaves names, value
binding and revision guards entirely to the caller:

- **Revision guards.** Add `_old_rev_of IS NULL AND _rev_deleted = false` for
  each revisioned table whose current rows you want.
- **Sensitive fields.** Select columns explicitly rather than `*` from tables
  with sensitive fields.
- **Names.** Use database column names, not manifest field names. A model's
  `tableName` gives its table.
- **Values.** Pass every value as a `$n` parameter; never interpolate it into
  the text.
- **Result types.** The `TRecord` type parameter is an assertion, not a
  check. To get model instances from full rows, pass each row to the model's
  `createFromRow()`.

Builder methods do not accept SQL fragments. An expression with domain
meaning that several queries need, such as a JSON key or a computed length,
can be declared once as an [expression field](#expression-fields) and used by
name. A query that needs any other expression, or a value chosen at query time
inside one, is written entirely in SQL, so that SQL text stays in places where
it is expected and reviewed. To propose a builder feature
instead, see [Proposing query features](../CONTRIBUTING.md#proposing-query-features).
