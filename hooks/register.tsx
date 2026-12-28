import type { EngineInterface, Register } from 'claude-code'

const PANE = 'session-history'
const COMMAND = 'session-history'
// `ai-title` rows are written near the top of a transcript, `custom-title`
// (/rename) and the newest `ai-title` can land anywhere, so read both ends.
const HEAD_BYTES = 256 * 1024
const TAIL_BYTES = 64 * 1024
const REFRESH_MS = 20_000
const SESSION_FILE = /^[0-9a-fA-F-]{36}\.jsonl$/
const TRASH_FILE = /^([0-9a-fA-F-]{36})\.(\d+)\.jsonl$/

type Entry = {
  id: string
  title: string
  mtimeMs: number
  slug: string
  path: string
}

type Trashed = {
  id: string
  title: string
  slug: string
  cwd: string
  path: string
  deletedAt: number
}

type Meta = { title: string; cwd: string }
type View = 'list' | 'trash'

let view: View = 'list'
let entries: Entry[] = []
let trashed: Trashed[] = []
let currentId = ''
let projectsRoot = ''
let trashRoot = ''
let isBusy = false
let switchingTo = ''
let lastError = ''
const metaCache = new Map<string, Meta>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function separatorOf(path: string): string {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/'
}

function folderOf(path: string): string {
  const separator = separatorOf(path)
  const at = path.lastIndexOf(separator)
  return at <= 0 ? path : path.slice(0, at)
}

function baseOf(path: string): string {
  const separator = separatorOf(path)
  const at = path.lastIndexOf(separator)
  return at < 0 ? path : path.slice(at + 1)
}

function join(first: string, ...rest: string[]): string {
  const separator = separatorOf(first)
  return [first.replace(/[\\/]$/, ''), ...rest].join(separator)
}

function userText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return undefined
  }
  if (content.some(block => isRecord(block) && block.type === 'tool_result')) {
    return undefined
  }
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      return block.text
    }
  }
  return undefined
}

type Found = { custom: string; ai: string; prompt: string; cwd: string }

function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Scans transcript lines; the last custom/ai title wins, the first prompt wins. */
function scan(text: string, found: Found): void {
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row)) continue
    if (found.cwd === '' && typeof row.cwd === 'string') {
      found.cwd = row.cwd
    }
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      const value = clean(row.customTitle)
      if (value !== '') found.custom = value
      continue
    }
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') {
      const value = clean(row.aiTitle)
      if (value !== '') found.ai = value
      continue
    }
    if (found.prompt !== '') continue
    if (row.type !== 'user' || row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true) {
      continue
    }
    const message = row.message
    if (!isRecord(message) || message.role !== 'user') continue
    const text = userText(message.content)
    if (text === undefined) continue
    const value = clean(text)
    if (value === '' || value.startsWith('<')) continue
    found.prompt = value
  }
}

async function readMeta($: EngineInterface, path: string, size: number): Promise<Meta> {
  const found: Found = { custom: '', ai: '', prompt: '', cwd: '' }
  scan(await $.fs.read(path, { length: HEAD_BYTES }), found)
  if (size > HEAD_BYTES) {
    const offset = Math.max(HEAD_BYTES, size - TAIL_BYTES)
    const tail = await $.fs.read(path, { offset, length: size - offset })
    // The first line of a tail read is cut mid-row: drop it.
    scan(tail.slice(tail.indexOf('\n') + 1), found)
  }
  return { title: (found.custom || found.ai || found.prompt).slice(0, 160), cwd: found.cwd }
}

/** Titles change with the transcript, so its mtime is the cache key. */
async function metaOf($: EngineInterface, path: string, size: number, mtimeMs: number): Promise<Meta> {
  const key = `${path}:${mtimeMs}`
  const cached = metaCache.get(key)
  if (cached !== undefined) return cached
  let meta: Meta = { title: '', cwd: '' }
  try {
    meta = await readMeta($, path, size)
  } catch {}
  metaCache.set(key, meta)
  return meta
}

async function projectsRootOf($: EngineInterface): Promise<string> {
  const { transcriptPath } = await $.session.info()
  if (transcriptPath !== '') return folderOf(folderOf(transcriptPath))
  const home = await $.env.get('HOME').catch(() => undefined)
  return home === undefined ? '' : join(home, '.claude', 'projects')
}

async function readProject($: EngineInterface, folder: string, slug: string): Promise<Entry[]> {
  const files = await $.fs.list(folder)
  const found: Entry[] = []
  for (const file of files) {
    if (file.kind !== 'file' || !SESSION_FILE.test(file.name)) continue
    const path = join(folder, file.name)
    const meta = await metaOf($, path, file.size, file.mtimeMs)
    found.push({
      id: file.name.slice(0, -'.jsonl'.length),
      title: meta.title,
      mtimeMs: file.mtimeMs,
      slug,
      path,
    })
  }
  found.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return found
}

/** The running conversation first, the rest by most recent change. */
function pinCurrent(list: Entry[], id: string): Entry[] {
  const current = list.find(entry => entry.id === id)
  return current === undefined ? list : [current, ...list.filter(entry => entry.id !== id)]
}

async function refresh($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    currentId = await $.session.id()
    const { transcriptPath } = await $.session.info()
    if (projectsRoot === '') projectsRoot = await projectsRootOf($)
    trashRoot = projectsRoot === '' ? '' : join(folderOf(projectsRoot), 'session-history-trash')
    if (transcriptPath === '') {
      entries = []
    } else {
      entries = pinCurrent(await readProject($, folderOf(transcriptPath), baseOf(folderOf(transcriptPath))), currentId)
    }
    lastError = ''
  } catch (error) {
    lastError = messageOf(error)
  } finally {
    isBusy = false
    $.ui.invalidate('ui.render')
  }
}

async function readTrash($: EngineInterface): Promise<Trashed[]> {
  const found: Trashed[] = []
  if (trashRoot === '') return found
  let slugs
  try {
    slugs = await $.fs.list(trashRoot)
  } catch {
    return found
  }
  for (const dir of slugs) {
    if (dir.kind !== 'dir' || dir.name.startsWith('.')) continue
    const folder = join(trashRoot, dir.name)
    let files
    try {
      files = await $.fs.list(folder)
    } catch {
      continue
    }
    for (const file of files) {
      if (file.kind !== 'file') continue
      const match = TRASH_FILE.exec(file.name)
      if (match === null) continue
      const path = join(folder, file.name)
      const meta = await metaOf($, path, file.size, file.mtimeMs)
      found.push({
        id: match[1] ?? '',
        title: meta.title,
        slug: dir.name,
        cwd: meta.cwd,
        path,
        deletedAt: Number(match[2]),
      })
    }
  }
  found.sort((left, right) => right.deletedAt - left.deletedAt)
  return found
}

async function loadTrash($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    if (projectsRoot === '') projectsRoot = await projectsRootOf($)
    trashRoot = projectsRoot === '' ? '' : join(folderOf(projectsRoot), 'session-history-trash')
    trashed = await readTrash($)
    view = 'trash'
    lastError = ''
  } catch (error) {
    lastError = messageOf(error)
  } finally {
    isBusy = false
    $.ui.invalidate('ui.render')
  }
}

async function refreshCurrentView($: EngineInterface): Promise<void> {
  if (view === 'trash') {
    await loadTrash($)
  } else {
    await refresh($)
  }
}

async function confirm($: EngineInterface, question: string, yes: string): Promise<boolean> {
  try {
    return (await $.ui.ask(question, [yes, '取消'])) === yes
  } catch {
    return false
  }
}

async function trashSession($: EngineInterface, entry: Entry): Promise<void> {
  if (entry.id === currentId) {
    $.ui.toast('不能删除当前会话')
    return
  }
  if (trashRoot === '') {
    $.ui.toast('找不到回收站位置')
    return
  }
  const name = entry.title === '' ? '（无标题）' : entry.title
  if (!(await confirm($, `删除「${name}」？移到回收站，可恢复。`, '删除'))) return
  try {
    const folder = join(trashRoot, entry.slug)
    await $.process.run(['mkdir', '-p', folder])
    const stamp = Date.now()
    await $.process.run(['mv', entry.path, join(folder, `${entry.id}.${stamp}.jsonl`)])
    const sidecar = join(folderOf(entry.path), entry.id)
    if (await $.fs.exists(sidecar).catch(() => false)) {
      await $.process.run(['mv', sidecar, join(folder, `${entry.id}.${stamp}`)])
    }
    $.ui.toast('已移到回收站')
    await refreshCurrentView($)
  } catch (error) {
    $.ui.toast(`删除失败：${messageOf(error)}`)
  }
}

async function restoreTrashed($: EngineInterface, item: Trashed): Promise<void> {
  if (projectsRoot === '') return
  try {
    const folder = join(projectsRoot, item.slug)
    const target = join(folder, `${item.id}.jsonl`)
    if (await $.fs.exists(target).catch(() => false)) {
      $.ui.toast('同名会话已经存在，恢复会覆盖它')
      return
    }
    await $.process.run(['mkdir', '-p', folder])
    await $.process.run(['mv', item.path, target])
    const sidecar = join(trashRoot, item.slug, `${item.id}.${item.deletedAt}`)
    if (await $.fs.exists(sidecar).catch(() => false)) {
      await $.process.run(['mv', sidecar, join(folder, item.id)])
    }
    $.ui.toast('已恢复')
    await loadTrash($)
  } catch (error) {
    $.ui.toast(`恢复失败：${messageOf(error)}`)
  }
}

async function purgeTrashed($: EngineInterface, item: Trashed): Promise<void> {
  const name = item.title === '' ? '（无标题）' : item.title
  if (!(await confirm($, `彻底删除「${name}」？不可恢复。`, '彻底删除'))) return
  try {
    await $.process.run(['rm', '-rf', item.path])
    const sidecar = join(trashRoot, item.slug, `${item.id}.${item.deletedAt}`)
    if (await $.fs.exists(sidecar).catch(() => false)) {
      await $.process.run(['rm', '-rf', sidecar])
    }
    $.ui.toast('已彻底删除')
    await loadTrash($)
  } catch (error) {
    $.ui.toast(`删除失败：${messageOf(error)}`)
  }
}

/** A failure stays in the panel and the transcript: a toast is gone in seconds. */
function fail($: EngineInterface, id: string, reason: string): void {
  lastError = `切换失败：${reason}`
  $.ui.log(`session-history: 切换到 ${id} 失败：${reason}`)
  $.ui.toast(lastError)
  $.ui.invalidate('ui.render')
}

/** The engine restores the model a resumed conversation ran with; keep the one in use instead. */
async function keepModel($: EngineInterface, model: string): Promise<void> {
  if (model === '') return
  try {
    if ((await $.session.model()) === model) return
  } catch {}
  try {
    await $.command.run({ command: 'model', args: model })
  } catch (error) {
    $.ui.toast(`会话已切换，但模型没能切回 ${model}：${messageOf(error)}`)
  }
}

async function openSession($: EngineInterface, id: string): Promise<void> {
  if (id === currentId) {
    $.ui.toast('已经是当前会话')
    return
  }
  // Show the press landing before the engine's swap, which is the slow part.
  switchingTo = id
  $.ui.invalidate('ui.render')
  const model = await $.session.model().catch(() => '')
  let result: Awaited<ReturnType<EngineInterface['session']['load']>>
  try {
    result = await $.session.load({ id })
  } catch (error) {
    switchingTo = ''
    fail($, id, messageOf(error))
    return
  } finally {
    switchingTo = ''
    $.ui.invalidate('ui.render')
  }
  if (result.skip !== undefined) {
    fail($, id, result.skip)
    return
  }
  // The swap has happened: whatever fails below is not a failed switch, and none of it blocks the press.
  lastError = ''
  void refresh($).catch(() => undefined)
  void keepModel($, model)
  $.ui.toast('已切换会话')
}

export const register: Register = on => {
  let timer: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: '历史对话：列出、删除并切换本项目的会话',
    })
    await refresh($)
    void $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    timer?.cancel()
    timer = $.clock.every(REFRESH_MS, () => {
      void (async () => {
        const panes = await $.ui.panes()
        if (!panes.some(pane => pane.id === PANE)) return
        if (view === 'list') await refresh($)
      })()
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && view === 'list') await refresh($)
    return next(e)
  })

  on('command.run', { command: COMMAND }, async $ => {
    view = 'list'
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    if (opened === undefined || !opened.isPlaced) {
      return { text: '历史对话面板没能打开；终端太窄时它会排在输入框上方。' }
    }
    return { text: '历史对话已打开：点击列表中的会话即可切换。' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const list = view === 'trash' ? [] : entries
    const title = view === 'trash' ? '回收站' : '历史对话'

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between" marginBottom={1}>
          <Text weight="semibold">
            {title} <Text dimColor>{view === 'trash' ? trashed.length : list.length}</Text>
          </Text>
          <Box>
            {view === 'list' && (
              <Button
                key="trash"
                plain
                dimColor
                onPress={() => {
                  void loadTrash($)
                }}
              >
                回收站{'  '}
              </Button>
            )}
            {view === 'trash' && (
              <Button
                key="back"
                plain
                dimColor
                onPress={() => {
                  view = 'list'
                  void refresh($)
                }}
              >
                返回{'  '}
              </Button>
            )}
            <Button
              key="refresh"
              plain
              dimColor
              onPress={() => {
                void refreshCurrentView($)
              }}
            >
              {isBusy ? '处理中…' : '刷新'}
            </Button>
          </Box>
        </Box>
        {lastError !== '' && <Text color="red">{lastError}</Text>}
        {view === 'list' && list.length === 0 && (
          <Text dimColor>{isBusy ? '读取中…' : '暂无历史会话'}</Text>
        )}
        {view === 'list' &&
          list.map(entry => {
            const isCurrent = entry.id === currentId
            return (
              <Box key={entry.id} flexDirection="row" justifyContent="space-between">
                <Box flexGrow={1}>
                  <Button
                    key={`open-${entry.id}`}
                    plain
                    onPress={() => {
                      void openSession($, entry.id)
                    }}
                  >
                    <Text
                      color={isCurrent ? 'claude' : undefined}
                      weight={isCurrent ? 'semibold' : undefined}
                      wrap="truncate-end"
                      maxLines={1}
                    >
                      {isCurrent ? '▸ ' : '  '}
                      {entry.title === '' ? '（无标题）' : entry.title}
                      {entry.id === switchingTo ? '  切换中…' : ''}
                    </Text>
                  </Button>
                </Box>
                <Button
                  key={`trash-${entry.id}`}
                  plain
                  dimColor
                  onPress={() => {
                    void trashSession($, entry)
                  }}
                >
                  ×
                </Button>
              </Box>
            )
          })}
        {view === 'trash' && trashed.length === 0 && <Text dimColor>回收站是空的</Text>}
        {view === 'trash' &&
          trashed.map(item => (
            <Box key={`${item.slug}-${item.id}-${item.deletedAt}`} flexDirection="row" justifyContent="space-between">
              <Box flexGrow={1}>
                <Text wrap="truncate-end" maxLines={1}>
                  {item.title === '' ? '（无标题）' : item.title}
                  <Text dimColor>{`  · ${baseOf(item.cwd)}`}</Text>
                </Text>
              </Box>
              <Box>
                <Button
                  key={`restore-${item.slug}-${item.id}`}
                  plain
                  dimColor
                  onPress={() => {
                    void restoreTrashed($, item)
                  }}
                >
                  恢复{'  '}
                </Button>
                <Button
                  key={`purge-${item.slug}-${item.id}`}
                  plain
                  dimColor
                  onPress={() => {
                    void purgeTrashed($, item)
                  }}
                >
                  彻底删除
                </Button>
              </Box>
            </Box>
          ))}
      </Box>
    )
  })
}
