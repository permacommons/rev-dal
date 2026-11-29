import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInfo, run } from './release.mjs';

const tarball = resolve(process.argv[2]);
const directory = mkdtempSync(join(tmpdir(), 'rev-dal-package-'));
try {
  writeFileSync(join(directory, 'package.json'), '{"private":true,"type":"module"}\n');
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], {
    cwd: directory,
    stdio: 'inherit',
  });
  const pkgDirectory = join(directory, 'node_modules/rev-dal');
  const pkg = JSON.parse(readFileSync(join(pkgDirectory, 'package.json'), 'utf8'));
  const source = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.version, source.version);
  assert.equal(pkg.name, source.name);
  assert.equal(pkg.exports['./setup-db-grants.sql'], './setup-db-grants.sql');
  const modules = readdirSync(join(pkgDirectory, 'dist/lib'))
    .filter(name => name.endsWith('.js'))
    .map(name => name.slice(0, -3));
  assert.ok(modules.length > 0);
  assert.ok(existsSync(join(pkgDirectory, 'dist/index.d.ts')));
  for (const name of modules) {
    assert.ok(existsSync(join(pkgDirectory, `dist/lib/${name}.d.ts`)), `Missing types for ${name}`);
  }
  const imports = ['rev-dal', ...modules.map(name => `rev-dal/lib/${name}`)];
  const internalModules = readdirSync(join(pkgDirectory, 'dist/lib/query'))
    .filter(name => name.endsWith('.js'))
    .map(name => `rev-dal/lib/query/${name.slice(0, -3)}`);
  assert.ok(internalModules.length > 0);
  writeFileSync(
    join(directory, 'smoke.mjs'),
    `for (const name of ${JSON.stringify(imports)}) await import(name);\n` +
      `import { readFileSync } from 'node:fs';\n` +
      `readFileSync(new URL(import.meta.resolve('rev-dal/setup-db-grants.sql')));\n` +
      // Internal query modules ship in dist/ but are not part of the public API.
      `for (const name of ${JSON.stringify(internalModules)}) {
  await import(name).then(
    () => { throw new Error(name + ' must not be exported'); },
    error => { if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error; }
  );
}
`
  );
  run('node', ['smoke.mjs'], { cwd: directory, stdio: 'inherit' });
  writeFileSync(
    join(directory, 'smoke.mts'),
    `import createDal from 'rev-dal';\n` +
      `import type { DataAccessLayer } from 'rev-dal/lib/data-access-layer';\n` +
      modules.map(name => `import 'rev-dal/lib/${name}';\n`).join('') +
      `import { defineInstanceMethods } from 'rev-dal/lib/create-model';
import types from 'rev-dal/lib/type';
const dal: DataAccessLayer = createDal();
void dal;
const manifest = {
  tableName: 'items',
  hasRevisions: false,
  schema: { label: types.string().required() },
} as const;
const methods = defineInstanceMethods(manifest, {
  inspect(value) {
    // @ts-expect-error Unannotated parameters are unknown.
    const text: string = value;
    return this.label + typeof value;
  },
  format(value: number): string {
    return this.inspect(value);
  },
});
const result: string = methods.format(42);
void result;
type ExpectString<T extends string> = T;
type _InspectReturn = ExpectString<ReturnType<typeof methods.inspect>>;
// @ts-expect-error The declared number parameter remains part of the signature.
methods.format('42');
// @ts-expect-error The helper accepts only callable values.
defineInstanceMethods(manifest, { inspect: 'text' });
`
  );
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  run(
    'node',
    [
      tsc,
      '--noEmit',
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      '--strict',
      '--skipLibCheck',
      'smoke.mts',
    ],
    { cwd: directory, stdio: 'inherit' }
  );
  // Ordinary commits need no release notes; a prepared version must have valid notes.
  if (readdirSync('releases').includes(`${pkg.version}.md`)) releaseInfo();
  console.log(
    `Validated ${pkg.name}@${pkg.version}: ${imports.length} module exports and SQL export`
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
