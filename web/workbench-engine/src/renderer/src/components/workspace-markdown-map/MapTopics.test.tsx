// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { MarkdownMapClient } from '@/runtime/markdown-map-client'
import {
  serializeMarkdownMap,
  emptyMarkdownMap,
  MARKDOWN_MAP_COMMIT,
  type MarkdownMapFile
} from '../../../../shared/workspace-markdown-map'
import WorkspaceMarkdownMap from './WorkspaceMarkdownMap'
import { openMarkdownMapClient } from '@/runtime/markdown-map-client'
vi.mock('@/runtime/markdown-map-client', () => ({ openMarkdownMapClient: vi.fn() }))
vi.mock('@/store', () => ({ useAppStore: { getState: vi.fn() } }))
vi.mock('../editor/MarkdownPreview', () => ({
  default: ({ content }: { content: string }) => <article>{content}</article>
}))

afterEach(cleanup)
function fixture() {
  let file: MarkdownMapFile | null = null
  let status = 'saved'
  const call = vi.fn(async (method: string, params: { map: MarkdownMapFile }) => {
    if (method === 'files.markdownMapWriteCapability') return { capability: MARKDOWN_MAP_COMMIT }
    if (status === 'receipt-lost') {
      file = params.map
      throw new Error('连接已断开')
    }
    if (status === 'saved') file = params.map
    return status === 'saved' ? { status, digest: 'signature' } : { status }
  })
  const client = {
    scopeKey: crypto.randomUUID(),
    treeLabel: '当前树',
    context: { target: { kind: 'local' } },
    list: async () => docs,
    read: async () => '原文内容',
    call,
    readBytes: vi.fn(async () => {
      if (!file) throw new Error('ENOENT: no such file or directory')
      return new TextEncoder().encode(serializeMarkdownMap(file))
    })
  } as unknown as MarkdownMapClient
  const docs = [
    {
      relativePath: 'docs/memo.md',
      filePath: 'C:/example/docs/memo.md',
      basename: 'memo.md',
      name: 'memo'
    }
  ]
  const props = { client, documents: docs, selected: 'docs/memo.md', onSelect: vi.fn() }
  return {
    props,
    call,
    file: () => file,
    loseReceipt: () => {
      status = 'receipt-lost'
    },
    conflict: () => {
      status = 'conflict'
      file = emptyMarkdownMap()
    }
  }
}
function mount(f: ReturnType<typeof fixture>) {
  vi.mocked(openMarkdownMapClient).mockResolvedValue(f.props.client)
  return render(<WorkspaceMarkdownMap worktreeId={f.props.client.scopeKey} onClose={vi.fn()} />)
}
async function menu(label: string) {
  fireEvent.click(await screen.findByRole('button', { name: label + '的更多操作' }))
  return within(screen.getByRole('menu'))
}
async function addTopic(name: string) {
  const options = await menu('当前树')
  await waitFor(() =>
    expect((options.getByText('新建主题') as HTMLButtonElement).disabled).toBe(false)
  )
  fireEvent.click(options.getByText('新建主题'))
  fireEvent.change(options.getByLabelText('新主题'), { target: { value: name } })
  fireEvent.click(options.getByText('创建主题'))
}
it('keeps shared targets, independent menu notes, order and removal after save', async () => {
  const f = fixture()
  mount(f)
  await addTopic('设计')
  await addTopic('验收')
  expect(screen.queryByLabelText('新主题')).toBeNull()
  const original = screen.getByRole('button', { name: 'docs/memo.md' })
  fireEvent.click(original)
  await screen.findByText('原文内容')
  fireEvent.click(screen.getByLabelText('全屏阅读'))
  fireEvent.keyDown(screen.getByLabelText('退出全屏'), { key: 'Escape' })
  expect(screen.getByLabelText('全屏阅读')).toBeTruthy()
  fireEvent.keyDown(screen.getByLabelText('关闭预览'), { key: 'Escape' })
  expect(document.activeElement).toBe(original)
  for (const [index, name] of ['设计', '验收'].entries()) {
    fireEvent.click((await menu(name)).getByText('将所选文档加入主题'))
    fireEvent.click((await menu(name)).getByText('将所选文档加入主题'))
    const ref = document.querySelectorAll<HTMLButtonElement>('[data-map-member]')[index]
    fireEvent.keyDown(ref, { key: 'F10', shiftKey: true })
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑用途备注' }))
    fireEvent.change(screen.getByLabelText('用途备注'), {
      target: { value: index ? '核对' : '参考' }
    })
    fireEvent.click(screen.getByText('确定'))
  }
  fireEvent.click((await menu('验收')).getByText('上移主题'))
  fireEvent.click(screen.getByText('保存归类'))
  await waitFor(() => expect(f.file()?.targets).toHaveLength(1))
  expect(f.file()?.topics.map((t) => [t.name, t.members.length, t.members[0].note])).toEqual([
    ['验收', 1, '核对'],
    ['设计', 1, '参考']
  ])
  await waitFor(() => expect(screen.queryByText('保存归类')).toBeNull())
  fireEvent.contextMenu(document.querySelectorAll<HTMLButtonElement>('[data-map-member]')[1])
  fireEvent.click(screen.getByText('移除引用'))
  fireEvent.click(screen.getByText('保存归类'))
  await waitFor(() => expect(f.file()?.topics[1].members).toHaveLength(0))
  expect(f.file()?.targets).toHaveLength(1)
})

it('pans a clipped file into the resized split once, without stealing focus or losing the previous camera', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.classList.contains('md-map-stage') && document.querySelector('.md-map-preview')
      ? 460
      : 1158
  })
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(780)
  let resize = () => {}
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(notify: () => void) {
        resize = notify
      }
      observe() {}
      disconnect() {}
    }
  )
  try {
    const { container } = mount(fixture())
    await addTopic('参考')
    const file = screen.getByRole('button', { name: 'docs/memo.md' })
    const node = file.parentElement!
    const world = container.querySelector<HTMLElement>('.md-map-world')!
    const before = world.style.transform
    fireEvent.click(file)
    await screen.findByText('原文内容')
    act(() => resize())
    const transform = /translate\(([-.\d]+)px,.*?scale\(([-.\d]+)\)/.exec(world.style.transform)!
    const left = Number(transform[1]) + parseFloat(node.style.left) * Number(transform[2])
    const right = left + parseFloat(node.style.width) * Number(transform[2])
    expect(left).toBeGreaterThanOrEqual(19)
    expect(right).toBeLessThanOrEqual(441)
    expect(document.activeElement).toBe(screen.getByLabelText('关闭预览'))
    fireEvent.click(screen.getByRole('button', { name: '放大' }))
    const manual = world.style.transform
    act(() => resize())
    expect(world.style.transform).toBe(manual)
    fireEvent.click(screen.getByLabelText('关闭预览'))
    act(() => resize())
    expect(world.style.transform).toBe(before)
    expect(document.activeElement).toBe(file)
  } finally {
    width.mockRestore()
    height.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('returns to the tree root and its home camera when the previously focused folder was renamed', async () => {
  const original = fixture()
  const first = mount(original)
  await addTopic('参考')
  const rootTransform = first.container.querySelector<HTMLElement>('.md-map-world')!.style.transform
  fireEvent.click((await menu('docs')).getByText('聚焦目录'))
  expect(screen.getByRole('heading', { name: 'docs' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '放大' }))
  first.unmount()
  const other = mount(fixture())
  await screen.findByText('当前树')
  other.unmount()
  original.props.documents[0].relativePath = 'renamed/memo.md'
  const restored = mount(original)
  await screen.findByRole('button', { name: '参考' })
  expect(screen.getByRole('heading', { name: '工作树文件' })).toBeTruthy()
  expect(screen.getByText('1 篇文档')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'renamed' })).toBeTruthy()
  expect(restored.container.querySelector<HTMLElement>('.md-map-world')!.style.transform).toBe(
    rootTransform
  )
})

it('accepts a local file drag and rejects another worktree drag with the same path', async () => {
  const a = mount(fixture())
  const foreign = new DataTransfer()
  fireEvent.dragStart(await screen.findByRole('button', { name: 'docs/memo.md' }), {
    dataTransfer: foreign
  })
  a.unmount()
  const b = fixture()
  mount(b)
  await addTopic('资料')
  const topic = document.querySelector<HTMLElement>('[data-map-topic-id]')!
  fireEvent.drop(topic, { dataTransfer: foreign })
  expect(document.querySelector('[data-map-member]')).toBeNull()
  const local = new DataTransfer()
  fireEvent.dragStart(screen.getByRole('button', { name: 'docs/memo.md' }), { dataTransfer: local })
  fireEvent.drop(topic, { dataTransfer: local })
  expect(document.querySelector('[data-map-member]')?.getAttribute('data-map-member')).toBe(
    'docs/memo.md'
  )
  fireEvent.click(screen.getByText('保存归类'))
  await waitFor(() => expect(b.file()?.targets).toHaveLength(1))
})
it('keeps a conflict draft on its original worktree and preserves it after reload', async () => {
  const a = fixture(),
    b = fixture()
  const first = mount(a)
  await addTopic('未保存草稿')
  a.conflict()
  fireEvent.click(screen.getByText('保存归类'))
  await screen.findByRole('alert')
  first.unmount()
  const other = mount(b)
  await screen.findByText('当前树')
  expect(screen.queryByText('未保存草稿')).toBeNull()
  other.unmount()
  mount(a)
  await screen.findByRole('alert')
  expect(screen.getByText('未保存草稿')).toBeTruthy()
  fireEvent.click(screen.getByText('重新读取归类'))
  await screen.findByText('上次冲突的草稿')
  expect(screen.getByText(/"name": "未保存草稿"/)).toBeTruthy()
})
it('recovers a published map after losing its save response', async () => {
  const f = fixture()
  const first = mount(f)
  await addTopic('已写入')
  f.loseReceipt()
  fireEvent.click(screen.getByText('保存归类'))
  await screen.findByRole('alert')
  first.unmount()
  mount(f)
  await screen.findByText('已写入')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('保存归类')).toBeNull()
  expect(f.call.mock.calls.filter(([method]) => method === 'files.commitMarkdownMap')).toHaveLength(
    1
  )
})
