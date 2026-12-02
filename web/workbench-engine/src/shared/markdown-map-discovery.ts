// A file type narrows results without overriding Git ignore rules like a positive --glob does.
export const MARKDOWN_DOCUMENT_GLOB = '*.{[mM][dD],[mM][dD][xX],[mM][aA][rR][kK][dD][oO][wW][nN]}'

// Exclude hidden directories except .github using only negative globs. A positive
// .github override can reopen a directory that the worktree explicitly ignores.
const visibleDotDirectory = '.github'
const hiddenNames = Array.from(visibleDotDirectory.slice(1), (letter, offset) => {
  const prefix = visibleDotDirectory.slice(0, offset + 1)
  return [prefix, prefix + '[!' + letter + ']*']
}).flat()
hiddenNames.push(visibleDotDirectory + '?*')

export const MARKDOWN_MAP_DISCOVERY_ARGS = [
  '--hidden',
  '--no-require-git',
  '--type-add',
  'mapdoc:' + MARKDOWN_DOCUMENT_GLOB,
  '--type',
  'mapdoc',
  '--glob',
  '!**/{' + hiddenNames.join(',') + ',node_modules}/**'
]

export const MARKDOWN_MAP_LISTING_ARGS = [
  '--files', '--no-config', '--null', '--path-separator', '/', ...MARKDOWN_MAP_DISCOVERY_ARGS, '.'
]
