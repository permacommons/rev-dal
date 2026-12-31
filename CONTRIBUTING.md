# Contributing

See the [README](README.md) for an introduction and the [model guide](docs/models.md)
for bootstrap and runtime architecture.

## Development setup

Use Node.js 22 or later and PostgreSQL for integration tests. Install dependencies
and build the library:

```bash
npm install
npm run build
```

Before submitting changes, run:

```bash
npm run lint
npm run typecheck
npm run test:types
npm run test:release
npm test
```

## Testing

rev-dal uses Node's built-in test runner with `tsx` to execute TypeScript tests.

```bash
npm test
```

### Test Database Setup

Integration tests require PostgreSQL with the `pgcrypto` extension available. The test harness
creates a fresh schema per run and cleans it up afterwards.

Provide a connection string via `REV_DAL_TEST_DATABASE_URL`:

```bash
export REV_DAL_TEST_DATABASE_URL="postgres://rev_dal_test_user:rev_dal_password@localhost:5432/rev_dal_test"
npm test
```

If your test user cannot create extensions, run this once as a superuser:

```bash
psql -d rev_dal_test -c 'CREATE EXTENSION IF NOT EXISTS "pgcrypto";'
```

### Revision Tests

The shared `revisions` fixture in `test/helpers/revision-helpers.ts` includes JSONB,
array and timestamp columns, and `createTestDocumentWithRevisions()` edits them in
place the way applications do. When changing how rows are read, written or copied,
check history with `assertArchivedRevisionMatches()`, which compares an archived
revision with the stored row from before the edit.

### Type Tests

The source, declaration build, and type tests enable `strictNullChecks`,
`strictFunctionTypes` and `noImplicitThis`.

Type-level checks live under `test/types/`. A few live under
`test/types-nonstrict/`, compiled without `strict` or `strictNullChecks`, as
some consuming applications are. `test:types` compiles both:

```bash
npm run test:types
```

## Proposing query features

The query builder deliberately does not cover all of SQL. Its scope and the
alternative for everything else are described in
[When to use SQL](docs/queries.md#when-to-use-sql). Before adding a builder
method or option, check that all of these hold:

1. **At least two independent call sites need it**, across consuming
   applications or within one. A single query belongs in SQL.
2. **It cannot be expressed as an
   [expression field](docs/queries.md#expression-fields).** An expression
   with a name in the manifest is preferred over a new method.
3. **It preserves or adds a guarantee**: revision guards, sensitive-field
   handling, typed results, or rejection of misuse. A feature that only gives
   a SQL construct a method name does not qualify.
4. **It composes with existing builder state**, or rejects incompatible
   combinations at runtime and, where practical, in the types.

Issues requesting a query feature are labeled `query-builder` and should name
the call sites, the SQL they replace, and the guarantee they gain. Requests
outside the builder's scope are closed with a pointer to
[When to use SQL](docs/queries.md#when-to-use-sql) rather than as `wontfix`, so
the reasoning stays searchable under the label.

Every query feature ships with type tests for its accepted inputs and
PostgreSQL tests of its composition with relation joins, revision guards, and
projections. The SQL it generates should be easy to read in
[`toSQL()`](docs/queries.md#inspecting-generated-sql) output; SQL that is hard
to follow suggests the feature is too complex. Features that are rarely
used or no longer meet these criteria are deprecated in a minor release under
the [version policy](AGENTS.md#version-and-api-policy).

## Directory Reference

- `src/index.ts` – Public entry point that re-exports constructors, types, and helpers.
- `src/lib/` – Core implementation (connection management, manifests, query builder, filters, revision system, schema types).
- `src/lib/query/` – Query builder internals for SQL aliases, predicates, join planning and execution, projections, feeds, and statement capture for `toSQL()`.
- `setup-db-grants.sql` – Grants applied to shared environments.

## Releases

Use the repository's own GitHub Actions workflows to prepare a release PR, test
the packed library against both consumers, and publish through npm trusted
publishing. See the [release runbook](AGENTS.md#releases) for the version policy,
one-time npm setup, dispatch commands, and retry procedures. Release-tool tests
run with `npm run test:release` and do not require PostgreSQL.
