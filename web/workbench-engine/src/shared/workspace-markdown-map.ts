import { z } from 'zod'

export const MARKDOWN_MAP_FILE = '.workspace-markdown-map.json'
export const MARKDOWN_MAP_COMMIT = 'workspace.markdownMap.commit.v1'
export const MARKDOWN_MAP_LIMIT = 10 * 1024 * 1024
export type MapCommitResult =
  | { status: 'saved' | 'unchanged'; digest: string }
  | { status: 'conflict' | 'busy' | 'unsupported' | 'stale-target' }
export const MARKDOWN_MAP_VISIBLE_DISCOVERY = 'workspace.markdownMap.visibleDiscovery.v1'
export const MARKDOWN_MAP_BOUND_READ = 'workspace.markdownMap.boundRead.v1'

export function isMarkdownMapPath(path: string): boolean {
  return (
    !/[\\:\0]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..') &&
    /\.(md|markdown|mdx)$/i.test(path)
  )
}

const id = z.string().min(1)
const member = z.object({ targetId: id, note: z.string() }).strict()
export const markdownMapSchema = z
  .object({
    schemaVersion: z.literal(1),
    targets: z.array(z.object({ id, relativePath: z.string().refine(isMarkdownMapPath) }).strict()),
    topics: z.array(
      z.object({ id, name: z.string().trim().min(1), members: z.array(member) }).strict()
    )
  })
  .strict()
  .superRefine((map, ctx) => {
    const targets = new Set(map.targets.map((entry) => entry.id))
    if (
      targets.size !== map.targets.length ||
      new Set(map.targets.map((entry) => entry.relativePath)).size !== map.targets.length ||
      new Set(map.topics.map((topic) => topic.id)).size !== map.topics.length
    ) {
      ctx.addIssue({ code: 'custom', message: '归类文件含重复的主题或文档' })
    }
    for (const topic of map.topics) {
      const ids = new Set(topic.members.map((entry) => entry.targetId))
      if (
        ids.size !== topic.members.length ||
        topic.members.some((entry) => !targets.has(entry.targetId))
      ) {
        ctx.addIssue({ code: 'custom', message: '主题中的文档引用无效' })
      }
    }
  })
export type MarkdownMapFile = z.infer<typeof markdownMapSchema>
/** The exact UTF-8 text published by the host and checked after a lost save receipt. */
export function serializeMarkdownMap(map: MarkdownMapFile): string {
  return JSON.stringify(markdownMapSchema.parse(map), null, 2) + '\n'
}
export function emptyMarkdownMap(): MarkdownMapFile {
  return { schemaVersion: 1, targets: [], topics: [] }
}
