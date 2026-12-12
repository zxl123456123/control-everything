import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { rgPath } from '@vscode/ripgrep-universal'
import { expect, it } from 'vitest'
import { MARKDOWN_MAP_LISTING_ARGS } from './markdown-map-discovery'
import { MARKDOWN_DOCUMENT_LISTING_ARGS } from './node-markdown-document-listing'
import { buildRgArgs, createAccumulator, finalize, ingestRgJsonLine } from './text-search'

it('respects worktree ignore rules in map discovery and search while preserving editor inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'markdown-map-discovery-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: root })
    writeFileSync(join(root, '.gitignore'), 'docs/current/\nsecret.md\nignored-gh/\n')
    const visible = ['.github/public.md', 'docs/guide.MDX', 'readme.MARKDOWN']
    for (const path of [
      ...visible, 'secret.md', 'docs/current/private.md', 'ignored-gh/.github/private.md',
      '.private/unlisted.md', 'node_modules/pkg/unlisted.md', 'public.txt'
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), 'needle')
    }
    const list = (args: string[]) => execFileSync(rgPath, args, { cwd: root, encoding: 'utf8' })
      .split('\0').filter(Boolean).map((name) => name.replace(/^\.\//, '')).sort()
    expect(list(MARKDOWN_MAP_LISTING_ARGS)).toEqual(visible)
    expect(list(MARKDOWN_DOCUMENT_LISTING_ARGS)).toContain('docs/current/private.md')
    const args = buildRgArgs('needle', '.', { markdownMap: true, includePattern: '*.md' })
    const output = execFileSync(rgPath, args, { cwd: root, encoding: 'utf8' })
    const found = createAccumulator()
    for (const line of output.split('\n')) ingestRgJsonLine(line, root, found, 100)
    expect(finalize(found).files.map((file) => file.relativePath).sort()).toEqual(visible)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
