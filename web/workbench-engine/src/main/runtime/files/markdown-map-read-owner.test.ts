import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { listMarkdownDocuments } from '../../ipc/markdown-documents'
import { assertMarkdownMapReadOwner, markdownMapCanonicalFile } from './markdown-map-read-owner'
import type { ResolvedRuntimeFileTarget } from './file-target'

it('lists real Markdown paths and refuses mismatched list and file owners', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-markdown-map-'))
  try {
    const root = join(directory, 'A')
    await mkdir(root)
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'README.md'), 'Root')
    await writeFile(join(root, 'docs', 'guide.MD'), '文档')
    await writeFile(join(root, 'docs', 'skip.txt'), 'text')
    await writeFile(join(directory, 'elsewhere.md'), 'Other')
    const target = {
      worktree: { path: root },
      executionHostId: 'local'
    } as ResolvedRuntimeFileTarget
    const owner = { expectedExecutionHostId: 'local', expectedRoot: root }
    assertMarkdownMapReadOwner(target, owner)
    const docs = await listMarkdownDocuments(root)
    expect(docs.map((doc) => doc.relativePath).sort()).toEqual(['README.md', 'docs/guide.MD'])
    await expect(markdownMapCanonicalFile(root, join(root, 'README.md'))).resolves.toBe(
      await realpath(join(root, 'README.md'))
    )
    await expect(markdownMapCanonicalFile(root, join(directory, 'elsewhere.md'))).rejects.toThrow(
      'outside'
    )
    expect(() =>
      assertMarkdownMapReadOwner(target, { ...owner, expectedRoot: join(directory, 'B') })
    ).toThrow('root changed')
    expect(() =>
      assertMarkdownMapReadOwner(target, { ...owner, expectedExecutionHostId: 'ssh:B' })
    ).toThrow('host changed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
