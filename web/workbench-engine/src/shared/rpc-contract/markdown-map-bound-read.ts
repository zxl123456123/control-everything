import { z } from 'zod'
import { FileOpen, WorktreeSelector } from './files-target-params'

export const MarkdownMapReadOwner = z
  .object({
    expectedRoot: z.string().min(1),
    expectedExecutionHostId: z.string().min(1),
    expectedSshTargetId: z.string().min(1).optional(),
    expectedSshConnectionGeneration: z.number().int().nonnegative().optional()
  })
  .strict()
export type MarkdownMapReadOwner = z.infer<typeof MarkdownMapReadOwner>
export const MarkdownMapDocumentList = WorktreeSelector.extend({
  mapOwner: MarkdownMapReadOwner.optional()
})
export const MarkdownMapFileOpen = FileOpen.extend({
  mapOwner: MarkdownMapReadOwner.optional()
})
