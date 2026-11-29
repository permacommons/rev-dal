import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { nextVersion, output, readJson, run } from './release.mjs';

const requested = process.argv[2];
const notes = process.env.RELEASE_NOTES?.trim();
if (!notes) throw new Error('Provide release notes in RELEASE_NOTES');
const version = nextVersion(readJson('package.json').version, requested);
const notesPath = `releases/${version}.md`;
if (existsSync(notesPath)) throw new Error(`Release notes already exist: ${notesPath}`);
run('npm', ['version', version, '--no-git-tag-version', '--ignore-scripts']);
mkdirSync('releases', { recursive: true });
writeFileSync(notesPath, `# ${version}\n\n${notes}\n`);
const branch = `release/v${version}`;
const repository = `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY ?? 'permacommons/rev-dal'}`;
const dispatchedRuns = workflow =>
  `${repository}/actions/workflows/${workflow}?query=${encodeURIComponent(`branch:${branch} event:workflow_dispatch`)}`;
writeFileSync(
  process.env.RUNNER_TEMP
    ? `${process.env.RUNNER_TEMP}/release-pr.md`
    : '/tmp/rev-dal-release-pr.md',
  `${readFileSync(notesPath, 'utf8')}
Merging this PR publishes rev-dal ${version} after release validation.

## Checks

The preparation workflow dispatches the release checks on \`${branch}\`: [lint](${dispatchedRuns('lint.yml')}) and [Tests](${dispatchedRuns('tests.yml')}). Before merging, confirm that both passed on this PR's head commit.

This PR also lists \`lint\` and \`Tests\` runs from its \`pull_request\` event. GitHub does not execute them for a PR opened with \`GITHUB_TOKEN\`, so they show as "action required" or failed with no jobs. Ignore them; they are not check results.
`
);
output({ version, branch });
