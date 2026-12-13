'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const distributionTests = [
  'tests/frontend/test_distribution_cross_tool.cjs',
  'tests/frontend/test_distribution_record.cjs',
];
const helpers = [
  'tests/frontend/news_reader_fixture.cjs',
  'tests/frontend/package.json',
  'tests/frontend/package-lock.json',
];

function selectTests(files, distribution = distributionTests) {
  const groups = { daily: [], distribution: [], helpers: [] };
  const seen = new Set();
  if (new Set(distribution).size !== distribution.length) throw new Error('Duplicate distribution test');
  for (const file of [...files].sort()) {
    if (seen.has(file)) throw new Error('Duplicate frontend file: ' + file);
    seen.add(file);
    if (helpers.includes(file)) groups.helpers.push(file);
    else if (!/^tests\/frontend\/test_[^/]+\.cjs$/.test(file)) throw new Error('Unclassified frontend file: ' + file);
    else if (distribution.includes(file)) groups.distribution.push(file);
    else groups.daily.push(file);
  }
  for (const file of distribution) {
    if (!groups.distribution.includes(file)) throw new Error('Missing distribution test: ' + file);
  }
  for (const file of helpers) {
    if (!seen.has(file)) throw new Error('Missing frontend helper: ' + file);
  }
  if (!groups.daily.length) throw new Error('No daily frontend tests');
  return groups;
}

function discoverTests() {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'tests/frontend'],
    { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const groups = selectTests(files);
  // The index also lists tracked files deleted from the working tree.
  for (const file of files) {
    if (!fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Missing or invalid frontend file: ' + file);
    }
  }
  return groups;
}

function checkDependencies(group) {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('Frontend tests require Node 24');
  const directories = group === 'daily' ? ['tests/frontend', 'tools/typescript']
    : ['web/workbench-engine', 'web/workbench-engine/mobile'];
  for (const dir of directories) {
    const modules = path.join(root, dir, 'node_modules');
    if (!fs.lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Missing or linked dependency directory: ' + dir + '/node_modules');
    }
    if (group === 'daily') {
      const { devDependencies } = require(path.join(root, dir, 'package.json'));
      for (const name of dir === 'tests/frontend' ? ['happy-dom', 'yaml'] : ['typescript']) {
        const file = path.join(modules, name, 'package.json');
        if (!fs.existsSync(file) || fs.realpathSync(file) !== file || require(file).version !== devDependencies[name]) {
          throw new Error('Missing or incorrect ' + name + ' in ' + dir + '/node_modules');
        }
      }
    }
  }
}

function main(args) {
  const [group] = args;
  if (args.length !== 1 || !['list', 'daily', 'distribution'].includes(group)) {
    throw new Error('Usage: node tools/scripts/test_frontend.cjs list|daily|distribution');
  }
  const groups = discoverTests();
  for (const [name, files] of Object.entries(groups)) {
    console.log(name + ' (' + files.length + ')');
    if (group === 'list' || group === name) for (const file of files) console.log('  ' + file);
  }
  if (group !== 'distribution') console.log('Distribution tests not run. Use the distribution command separately.');
  if (group === 'list') return 0;
  checkDependencies(group);
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=' + (group === 'daily' ? 4 : 1), ...groups[group]],
    { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error('Frontend tests terminated: ' + result.signal);
  return result.status;
}

module.exports = { selectTests };
if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
