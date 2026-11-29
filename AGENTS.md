# Local agent instructions

## Documentation maintenance

Keep documentation up to date in the same change as the implementation. When
changing public APIs, behavior, configuration, or development workflows, update
the relevant documentation:

- `README.md`: overview, requirements, installation, quick start, and links.
- `docs/models.md`: bootstrap, manifests, model methods, typing, cross-model
  references, logging, database grants, and runtime architecture.
- `docs/queries.md`: filtering, projections, aggregates, joins, deletion, and
  relation loading and writes.
- `docs/revisions.md`: revision workflows, edit conflicts, and transactions.
- `docs/multilingual-text.md`: schemas, language providers, escaping, cleanup,
  and rendering responsibilities.
- `CONTRIBUTING.md`: development setup, test database configuration, checks,
  and the source directory map.

Keep the README concise and link to the topic guides for details. Give each
behavior one authoritative explanation and link to it instead of duplicating
the contract across pages. Distinguish guarantees made by rev-dal from
conventions or helpers supplied by consuming applications.

Check examples against the implementation and types. Verify affected relative
links and heading anchors after moving or renaming documentation. Keep new
documentation included in the package through `package.json`'s `files` list.
Update `TODO.md` when implementing an item listed there.

## Reviewing query changes

- Use stable, database-enforced keys to identify rows across stages of a write. For
  concurrency changes, exercise the relevant transaction interleavings on
  PostgreSQL with explicit synchronization.
- Reuse shared query planning and identifier resolution. Keep TypeScript's
  accepted inputs aligned with runtime behavior, and test composition with
  existing builder methods when they share query state.
- Check new builder methods and options against
  [Proposing query features](CONTRIBUTING.md#proposing-query-features): at least
  two call sites, a guarantee preserved or added, and composition with existing
  builder state. Do not accept SQL fragments in builder calls; queries outside
  the builder's scope use `dal.query()` as described in
  [When to use SQL](docs/queries.md#when-to-use-sql).
- Verify changes at the affected boundary. Use
  [PostgreSQL integration tests](CONTRIBUTING.md#test-database-setup) for
  database behavior and type tests for TypeScript contracts.

## Releases

Release automation lives in this repository and uses our own scripts, official
`actions/*` GitHub actions, and the standard `npm`, `git`, and `gh` CLIs. Do not
introduce Release Please, semantic-release, Changesets, or third-party release
actions. Use `mise exec --` for local Node/npm commands.

### Publishing setup

The unscoped npm package `rev-dal` is owned by npm maintainer `eloquence`.
GitHub Actions trusted publishing is configured for owner `permacommons`,
repository `rev-dal`, workflow `publish.yml`, no environment, with direct
`npm publish` allowed. Publication uses OIDC and requires no stored npm credential
or per-release interactive authentication.

Start with [Prepare and release](#prepare-and-release). Keep the workflow's
`id-token: write` permission and npm trusted-publisher settings aligned when
changing publication configuration.

### Version and API policy

- Release stable versions only.
- Before 1.0, compatible fixes and additions increment the patch version;
  breaking changes increment the minor version. Choose `1.0.0` explicitly when
  committing to a stable API. Afterwards use normal major/minor/patch semantics.
- Compatibility includes runtime behavior, TypeScript declarations, all exported
  `rev-dal/lib/*` subpaths (`rev-dal/lib/query/*` is internal and not exported), the SQL setup export, and database requirements.
- Record changes and migration instructions in `releases/<version>.md`. Explain
  database or grant changes explicitly; declaring models does not migrate tables.
- Versions, released notes, and `v<version>` tags are immutable. Fix an already
  published package with a new release. Never force a tag or unpublish to retry.
- Keep the Git-install `prepare` build until consumers have migrated. Registry
  packages contain built JavaScript and declarations and require no consumer build.

### Prepare and release

Run from this repository, or supply `--repo permacommons/rev-dal` to `gh`:

```bash
gh workflow run prepare-release.yml --ref main \
  -f version=patch \
  -f notes='Describe the changes in this release and any migration instructions.'
```

`version` accepts `patch`, `minor`, `major`, or an explicit increasing `X.Y.Z`.
Choose the bump based on the policy above; no commit-message parser decides it.
The `notes` input accepts multiline Markdown and must describe the actual release.
Review changes since the last published release tag before writing the notes; do
not submit the placeholder text above.

`prepare-release.yml` reads current `main`, updates package.json and package-lock.json
without lifecycle scripts, writes release notes, pushes `release/v<version>`, and
opens a PR. It explicitly dispatches `lint.yml` and `tests.yml` on that branch.
This avoids relying on PR events generated by `GITHUB_TOKEN`. The dispatched runs
attach to the branch's current commit; verify the checks refer to the PR head SHA.

The release PR also lists `lint` and `Tests` runs from its `pull_request` event.
GitHub does not execute them for a PR opened with `GITHUB_TOKEN`. They show as
"action required" or failed and have no jobs. They are not check results: judge
the release by the `workflow_dispatch` runs alone. The PR body links to them.

Inspect the diff, notes, workflow results, and any migration instructions, then
merge the passing PR when authorized to release. `publish.yml` detects a version
change on `main` and validates the exact merged commit before publishing. Non-version
package metadata changes do not publish. Both workflows only start on `main`.

### Changelog and release notes

`releases/<version>.md` files are the changelog; there is no combined `CHANGELOG.md`.
The person or agent preparing the release supplies the Markdown notes explicitly.
The workflow does not generate them from commit messages. It adds the version
heading and includes the file in the release PR for review. Publication uses that
same file as the GitHub release description. Include meaningful changes and any
migration instructions, review them alongside the version bump, and leave released
notes unchanged.

### Validation and artifacts

`tests.yml` is both ordinary CI and a reusable release validation workflow:

1. Run rev-dal's runtime/PostgreSQL tests, type tests, release-tool tests, lint,
   typecheck, and build on Node 22.
2. Pack once with `npm pack --ignore-scripts`. Install the tarball in a clean
   temporary project with install scripts disabled; check runtime exports, SQL
   resolution, and declaration imports.
3. Upload `rev-dal-package` containing `rev-dal.tgz` (retained for 14 days), with a
   SHA-512 in the job summary.
4. Test that same tarball against lib.reviews and agpwiki `main` in disposable
   runner checkouts using Node 24 and PostgreSQL 16. Record each checkout SHA,
   run full typechecks and tests, and block publication if either fails.

The consumer jobs do not push changes, edit consumer repositories, or use local
consumer checkouts. Their temporary dependency install affects only the runner.
Consumer `main` is resolved per validation run; retries record any newly tested SHAs.
Their required database setup currently mirrors their own CI. Update this workflow
when consumer requirements change. A consumer CI failure is a release blocker;
do not bypass it or change consumer code as part of a release without authorization.

Resolve tarball paths to absolute paths before invoking npm; a bare relative
`directory/file.tgz` can be interpreted as a GitHub dependency.

Publication downloads the validated artifact, uses `npm publish` with OIDC and
provenance, verifies registry integrity, then creates the immutable tag and GitHub
release from the checked-in notes. The publish job does not rebuild the package.
The summary includes version, commit, integrity, and publication URLs. No consumer
dependency update or deployment happens automatically during a release.

npm can accept a publication and process it for several minutes before the version
becomes readable. The publish script waits up to five minutes for visibility before
verifying integrity; it does not resubmit the accepted package while polling.

### Recovery

Preparation and publication each serialize their runs. Different unpublished
release PRs can still exist: merge them in version order and close stale ones.

- If preparation fails after pushing its branch or opening the PR, preserve that
  work. Locate the existing `release/v<version>` branch/PR; do not force-push or
  blindly rerun preparation. Dispatch any missing checks on that branch:

  ```bash
  release_branch='release/v<version>'
  gh workflow run lint.yml --ref "$release_branch"
  gh workflow run tests.yml --ref "$release_branch"
  ```

- After editing a bot-created PR, dispatch both checks again at its new head.
  Never treat passing checks on an earlier SHA as sufficient.
- To retry publication, use the full SHA of the merged main commit that introduced
  the version, not the release branch head or current main after later changes:

  ```bash
  gh workflow run publish.yml --ref main -f commit=<40-character-merged-sha>
  gh run list --workflow publish.yml
  gh run watch <original-push-run-id> --exit-status
  ```

  Manual dispatch queues a complete rerun of the original push workflow for that
  commit; its summary links to that original run. Watch the original run after its
  new attempt starts, rather than only watching the short dispatch run. This
  preserves the original `GITHUB_SHA` for accurate npm provenance even if main
  has advanced. A checkout of an older commit in a new main run would attest the
  wrong source identity, so the publish script rejects such mismatches.

  The target must belong to main's first-parent history, introduce an increasing
  version, and have matching manifests and version-specific notes. Validation runs
  again. Existing tags must point to that exact commit; an existing registry package must match
  the tested tarball's SHA-512. Matching publication steps are skipped and missing
  steps are completed. Conflicting bytes or tags fail rather than overwrite.
  Revalidation replaces the earlier run artifact with the newly tested tarball.
  A retry cannot publish an absent older version over a newer npm `latest`.
- If the tarball cannot be reproduced, investigate the build inputs; never waive
  the integrity check. If publication failed before npm accepted the package and
  source changes are required, prepare a new version.
- If npm reports that it accepted the publication but visibility still times out,
  wait for the version to appear in the registry, then retry the original run to
  verify its bytes and finish the tag and GitHub release. Do not create a new
  version merely because an accepted publication is still processing.
- Consumer updates are deferred. When authorized, migrate each consumer to an
  exact published version and commit its lockfile; keep deployment on `npm ci`.

### Local checks

```bash
mise exec -- npm run test:release
mise exec -- npm run lint
mise exec -- npm run typecheck
mise exec -- npm run test:types
mise exec -- npm test
mise exec -- npm run build
artifact_dir=$(mktemp -d)
mise exec -- npm pack --ignore-scripts --pack-destination "$artifact_dir"
package_version=$(mise exec -- node -p "require('./package.json').version")
mise exec -- node scripts/check-package.mjs "$artifact_dir/rev-dal-$package_version.tgz"
```

The package smoke check installs runtime dependencies from npm into a temporary
directory, then removes it.
The runtime tests require the test database configuration in CONTRIBUTING.md.
