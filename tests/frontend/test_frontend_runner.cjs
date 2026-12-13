'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { selectTests } = require('../../tools/scripts/test_frontend.cjs');

const daily = 'tests/frontend/test_sample.cjs';
const distribution = ['tests/frontend/test_distribution_cross_tool.cjs', 'tests/frontend/test_distribution_record.cjs'];
const helpers = ['tests/frontend/news_reader_fixture.cjs', 'tests/frontend/package-lock.json', 'tests/frontend/package.json'];
const files = [daily, ...distribution, ...helpers];

test('daily includes every new direct test and keeps helpers and distribution separate', () => {
  const extra = 'tests/frontend/test_extra.cjs';
  assert.deepEqual(selectTests([...files, extra]), { daily: [extra, daily], distribution, helpers });
});

test('frontend classification rejects omissions, unknown paths, duplicates and stale entries', () => {
  for (const name of ['unknown.cjs', 'new.js', 'nested/test_more.cjs']) {
    assert.throws(() => selectTests([...files, 'tests/frontend/' + name]), /Unclassified frontend file/);
  }
  assert.throws(() => selectTests([]), /Missing distribution test/);
  assert.throws(() => selectTests(files.slice(1)), /No daily frontend tests/);
  assert.throws(() => selectTests([...files, daily]), /Duplicate frontend file/);
  assert.throws(() => selectTests(files, [...distribution, distribution[0]]), /Duplicate distribution test/);
  assert.throws(() => selectTests(files.filter(file => file !== distribution[0])), /Missing distribution test/);
  assert.throws(() => selectTests(files.filter(file => file !== helpers[0])), /Missing frontend helper/);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend runner '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  write('.gitignore', 'node_modules/\n');
  const runner = 'tools/scripts/test_frontend.cjs';
  write(runner, fs.readFileSync(path.resolve(__dirname, '../..', runner)));
  write(daily, "require('node:test')('daily probe', () => {});");
  for (const file of distribution) write(file, "require('node:test')('distribution probe', () => {});");
  for (const file of helpers) write(file, '{}');
  function dependencies(dir, names) {
    const devDependencies = {};
    for (const name of names) {
      devDependencies[name] = '1.0.0';
      write(dir + '/node_modules/' + name + '/package.json', JSON.stringify({ name, version: '1.0.0' }));
    }
    write(dir + '/package.json', JSON.stringify({ devDependencies }));
  }
  function run(...args) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [path.join(root, runner), ...args],
      { cwd: path.join(root, 'tests'), env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  return { write, dependencies, run, remove(file) { fs.unlinkSync(path.join(root, file)); } };
}

test('list needs no packages and rejects extra arguments, unclassified files and deleted tests', t => {
  const { write, run, remove } = fixture(t);
  const result = run('list');
  assert.equal(result.status, 0, result.stderr);
  for (const file of files) assert.ok(result.stdout.includes(file));
  assert.doesNotMatch(result.stdout, /daily probe|distribution probe/);
  for (const args of [[], ['other'], ['daily', '--test']]) assert.equal(run(...args).status, 1);
  write('tests/frontend/unknown.cjs', '');
  const unknown = run('list');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unclassified frontend file/);
  remove('tests/frontend/unknown.cjs');
  remove(distribution[0]);
  const deleted = run('list');
  assert.equal(deleted.status, 1);
  assert.match(deleted.stderr, /Missing distribution test/);
});

test('daily requires local dependencies, runs newly discovered tests and passes their failure through', t => {
  const { write, dependencies, run } = fixture(t);
  const missing = run('daily');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /tests\/frontend\/node_modules/);
  dependencies('tests/frontend', ['happy-dom']);
  assert.match(run('daily').stderr, /yaml/);
  dependencies('tests/frontend', ['happy-dom', 'yaml']);
  assert.match(run('daily').stderr, /tools\/typescript\/node_modules/);
  dependencies('tools/typescript', ['typescript']);
  const passed = run('daily');
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /daily probe/);
  assert.doesNotMatch(passed.stdout, /distribution probe/);
  assert.match(passed.stdout, /Distribution tests not run/);
  write('tests/frontend/test_new probe.cjs', "require('node:test')('failure probe', () => { throw Error('fixture failure'); });");
  const failed = run('daily');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /fixture failure/);
});

test('distribution runs only its two tests and requires engine and mobile installs, not the daily tools', t => {
  const { write, run } = fixture(t);
  const missing = run('distribution');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /workbench-engine\/node_modules/);
  write('web/workbench-engine/node_modules/.pnpm/fixture', '');
  assert.match(run('distribution').stderr, /mobile\/node_modules/);
  write('web/workbench-engine/mobile/node_modules/fixture', '');
  const result = run('distribution');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/distribution probe/g).length, 2);
  assert.doesNotMatch(result.stdout, /daily probe/);
});
