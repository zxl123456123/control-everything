import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile
} from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { isENOENT } from '../../ipc/filesystem-path-containment'
import {
  openLocalRegularFile,
  readLocalFileBounded
} from '../../ipc/filesystem/local-regular-file-read'
import {
  MARKDOWN_MAP_FILE,
  MARKDOWN_MAP_LIMIT,
  serializeMarkdownMap,
  markdownMapSchema,
  type MarkdownMapFile,
  type MapCommitResult
} from '../../../shared/workspace-markdown-map'

const processStarted = new Date(Date.now() - process.uptime() * 1000).toISOString()

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}

async function removeOwned(path: string) {
  await unlink(path).catch((error) => {
    if (!isENOENT(error)) throw error
  })
}

export async function probeMarkdownMapVolume(root: string): Promise<boolean> {
  let dir: string
  try {
    dir = await mkdtemp(join(root, MARKDOWN_MAP_FILE + '.probe-'))
  } catch {
    return false
  }
  const first = join(dir, 'new')
  const dest = join(dir, 'published')
  const next = join(dir, 'next')
  try {
    await writeFile(first, 'first', { flag: 'wx' })
    await link(first, dest)
    try {
      await link(first, dest)
      return false
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
    }
    await writeFile(next, 'next', { flag: 'wx' })
    await rename(next, dest)
    return (await readFile(dest, 'utf8')) === 'next'
  } catch {
    return false
  } finally {
    await Promise.all([first, dest, next].map(removeOwned))
    await rmdir(dir)
  }
}

async function currentBytes(path: string): Promise<Buffer | null> {
  try {
    const stats = await lstat(path)
    if (!stats.isFile() || stats.isSymbolicLink() || (await realpath(path)) !== path) {
      throw new Error('归类目标不是工作树内的普通文件')
    }
    const { handle, stats: actual } = await openLocalRegularFile(path)
    try {
      return await readLocalFileBounded(handle, MARKDOWN_MAP_LIMIT, actual.size)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (isENOENT(error)) return null
    throw error
  }
}

export function mapDigest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function commitMarkdownMap(
  root: string,
  baseline: string,
  map: MarkdownMapFile,
  recheckRoot: () => Promise<string>
): Promise<MapCommitResult> {
  const data = Buffer.from(serializeMarkdownMap(map))
  if (data.length > MARKDOWN_MAP_LIMIT) throw new Error('归类文件超过容量上限')
  const dest = join(root, MARKDOWN_MAP_FILE)
  const lock = dest + '.lock'
  const id = randomUUID()
  const deadline = Date.now() + 2500
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 })
      break
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
      if (Date.now() >= deadline) return { status: 'busy' }
      await delay(40)
    }
  }
  const owner = join(lock, 'owner.json')
  const tmp = dest + '.' + id + '.tmp'
  let tempCreated = false
  try {
    await writeFile(
      owner,
      JSON.stringify({ host: hostname(), pid: process.pid, processStarted, id }),
      { flag: 'wx', mode: 0o600 }
    )
    if ((await recheckRoot()) !== root) return { status: 'stale-target' }
    const before = await currentBytes(dest)
    const digest = mapDigest(data)
    if (before?.equals(data)) return { status: 'unchanged', digest }
    if ((before === null ? 'missing' : mapDigest(before)) !== baseline)
      return { status: 'conflict' }
    if (before !== null)
      markdownMapSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(before)))
    const fh = await open(tmp, 'wx', 0o600)
    tempCreated = true
    try {
      await fh.writeFile(data)
      await fh.sync()
    } finally {
      await fh.close()
    }
    if ((await recheckRoot()) !== root) return { status: 'stale-target' }
    if (before === null) {
      try {
        await link(tmp, dest)
      } catch (error) {
        if (hasCode(error, 'EEXIST')) return { status: 'conflict' }
        throw error
      }
    } else {
      await rename(tmp, dest)
      tempCreated = false
    }
    return { status: 'saved', digest }
  } finally {
    try {
      if (tempCreated) await removeOwned(tmp)
    } finally {
      await removeOwned(owner)
      await rmdir(lock)
    }
  }
}
