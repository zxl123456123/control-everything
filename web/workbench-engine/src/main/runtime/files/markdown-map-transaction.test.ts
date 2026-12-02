import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { commitMarkdownMap, mapDigest, probeMarkdownMapVolume } from './markdown-map-transaction'
import { MARKDOWN_MAP_FILE, emptyMarkdownMap } from '../../../shared/workspace-markdown-map'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'markdown-map-test-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
function draft(name: string) {
  return { ...emptyMarkdownMap(), topics: [{ id: 'topic', name, members: [] }] }
}
async function race(root: string, baseline: string) {
  const [a, b] = await Promise.all(
    ['A', 'B'].map(async (name) => {
      const child = spawn(
        process.execPath,
        [
          '--require',
          'tsx/cjs',
          '-e',
          `
      const {commitMarkdownMap}=require(process.argv[1]);
      const root=process.argv[2];const draft=JSON.parse(process.argv[4]);
      process.stdout.write('ready\\n');
      process.stdin.once('data',async()=>{try{
        const result=await commitMarkdownMap(root,process.argv[3],draft,async()=>root);
        process.stdout.write(JSON.stringify(result));process.stdin.destroy();
      }catch(e){console.error(e);process.exit(1)}})
    `,
          resolve('src/main/runtime/files/markdown-map-transaction.ts'),
          root,
          baseline,
          JSON.stringify(draft(name))
        ],
        { stdio: 'pipe', windowsHide: true }
      )
      let output = '',
        errors = ''
      child.stderr.on('data', (d) => {
        errors += d
      })
      const done = new Promise<string>((ok, fail) => {
        child.on('error', fail)
        child.on('close', (code) =>
          code === 0 ? ok(output) : fail(new Error(errors || 'child exited ' + code))
        )
      })
      await Promise.race([
        new Promise<void>((ok) => child.stdout.once('data', () => ok())),
        done.then(() => {
          throw new Error('worker did not wait')
        })
      ])
      child.stdout.on('data', (d) => {
        output += d
      })
      return { child, done }
    })
  )
  a.child.stdin.end('go')
  b.child.stdin.end('go')
  return (await Promise.all([a.done, b.done])).map((row) => JSON.parse(row).status).sort()
}

it('probes the actual volume and publishes only one complete first save across processes', async () => {
  const root = await fixture()
  expect(await probeMarkdownMapVolume(root)).toBe(true)
  expect(await race(root, 'missing')).toEqual(['conflict', 'saved'])
  expect(['A', 'B']).toContain(
    JSON.parse(await readFile(join(root, MARKDOWN_MAP_FILE), 'utf8')).topics[0].name
  )
}, 20000)
it('refuses a second update from the same baseline across processes', async () => {
  const root = await fixture()
  const initial = await commitMarkdownMap(root, 'missing', draft('initial'), async () => root)
  expect(initial.status).toBe('saved')
  const file = join(root, MARKDOWN_MAP_FILE)
  expect(await race(root, mapDigest(await readFile(file)))).toEqual(['conflict', 'saved'])
  const winner = JSON.parse(await readFile(file, 'utf8'))
  expect(await commitMarkdownMap(root, 'missing', winner, async () => root)).toMatchObject({
    status: 'unchanged'
  })
}, 20000)
it('keeps the old bytes when ownership is lost after writing the temp file', async () => {
  const root = await fixture(),
    file = join(root, MARKDOWN_MAP_FILE)
  await writeFile(file, JSON.stringify(draft('initial')))
  const original = await readFile(file)
  let checks = 0
  expect(
    await commitMarkdownMap(root, mapDigest(original), draft('next'), async () =>
      ++checks === 1 ? root : 'elsewhere'
    )
  ).toEqual({ status: 'stale-target' })
  expect(await readFile(file)).toEqual(original)
})
it('keeps the original file and owned lock after a writer is terminated', async () => {
  const root = await fixture(),
    file = join(root, MARKDOWN_MAP_FILE)
  const original = Buffer.from(JSON.stringify(draft('unchanged')))
  await writeFile(file, original)
  const child = spawn(
    process.execPath,
    [
      '--require',
      'tsx/cjs',
      '-e',
      `
    const tx=require(process.argv[1]);let phase=0;const root=process.argv[2];
    tx.commitMarkdownMap(root,process.argv[3],JSON.parse(process.argv[4]),async()=>{
      if(++phase===2){process.stdout.write('locked');await new Promise(()=>setInterval(()=>{},1000))}
      return root;
    }).catch(e=>{console.error(e);process.exit(1)})
  `,
      resolve('src/main/runtime/files/markdown-map-transaction.ts'),
      root,
      mapDigest(original),
      JSON.stringify(draft('interrupted'))
    ],
    { stdio: 'pipe', windowsHide: true }
  )
  const stopped = new Promise<void>((ok, fail) => {
    child.once('error', fail)
    child.once('exit', () => ok())
  })
  try {
    await Promise.race([
      new Promise<void>((ok) => child.stdout.once('data', () => ok())),
      stopped.then(() => {
        throw new Error('writer stopped early')
      })
    ])
  } finally {
    child.kill()
    await stopped
  }
  expect(await readFile(file)).toEqual(original)
  expect(
    JSON.parse(await readFile(join(root, MARKDOWN_MAP_FILE + '.lock', 'owner.json'), 'utf8')).pid
  ).toBe(child.pid)
}, 20000)
it('reports a retained lock and leaves the owner record intact', async () => {
  const root = await fixture(),
    lock = join(root, MARKDOWN_MAP_FILE + '.lock')
  await mkdir(lock)
  await writeFile(join(lock, 'owner.json'), 'holder')
  expect(await commitMarkdownMap(root, 'missing', draft('busy'), async () => root)).toEqual({
    status: 'busy'
  })
  expect(await readFile(join(lock, 'owner.json'), 'utf8')).toBe('holder')
})
it('refuses a corrupt existing map even with matching signature', async () => {
  const root = await fixture(),
    file = join(root, MARKDOWN_MAP_FILE)
  await writeFile(file, 'bad')
  await expect(
    commitMarkdownMap(root, mapDigest(Buffer.from('bad')), draft('replace'), async () => root)
  ).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe('bad')
})
it.skipIf(process.platform === 'win32')('refuses a redirected map file', async () => {
  const root = await fixture(),
    other = await fixture(),
    path = join(other, 'file')
  await writeFile(path, 'unchanged')
  await symlink(path, join(root, MARKDOWN_MAP_FILE))
  await expect(
    commitMarkdownMap(root, 'missing', draft('link'), async () => root)
  ).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe('unchanged')
})
