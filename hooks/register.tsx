import type { EngineInterface, Register } from 'claude-code'

const PANE = 'session-history'
const COMMAND = 'session-history'
// `ai-title` rows are written near the top of a transcript, `custom-title`
// (/rename) and the newest `ai-title` can land anywhere, so read both ends.
const HEAD_BYTES = 256 * 1024
const TAIL_BYTES = 64 * 1024
const REFRESH_MS = 20_000
const SESSION_FILE = /^[0-9a-fA-F-]{36}\.jsonl$/

type Entry = {
  id: string
  title: string
  mtimeMs: number
}

let entries: Entry[] = []
let currentId = ''
let isRefreshing = false
let lastError = ''
const titles = new Map<string, string>()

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

type Found = { custom: string; ai: string; prompt: string }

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

async function titleOf($: EngineInterface, path: string, size: number): Promise<string> {
  const found: Found = { custom: '', ai: '', prompt: '' }
  scan(await $.fs.read(path, { length: HEAD_BYTES }), found)
  if (size > HEAD_BYTES) {
    const offset = Math.max(HEAD_BYTES, size - TAIL_BYTES)
    const tail = await $.fs.read(path, { offset, length: size - offset })
    // The first line of a tail read is cut mid-row: drop it.
    scan(tail.slice(tail.indexOf('\n') + 1), found)
  }
  return (found.custom || found.ai || found.prompt).slice(0, 160)
}

async function readEntries($: EngineInterface, transcriptPath: string): Promise<Entry[]> {
  const folder = folderOf(transcriptPath)
  const separator = separatorOf(transcriptPath)
  const files = await $.fs.list(folder)
  const found: Entry[] = []
  for (const file of files) {
    if (file.kind !== 'file' || !SESSION_FILE.test(file.name)) continue
    const id = file.name.slice(0, -'.jsonl'.length)
    // A transcript grows with its turn, so its mtime is the cache key.
    const cacheKey = `${file.name}:${file.mtimeMs}`
    let title = titles.get(cacheKey)
    if (title === undefined) {
      try {
        title = await titleOf($, `${folder}${separator}${file.name}`, file.size)
      } catch {
        title = ''
      }
      titles.set(cacheKey, title)
    }
    found.push({ id, title, mtimeMs: file.mtimeMs })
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
  if (isRefreshing) return
  isRefreshing = true
  try {
    currentId = await $.session.id()
    const { transcriptPath } = await $.session.info()
    entries = transcriptPath === '' ? [] : pinCurrent(await readEntries($, transcriptPath), currentId)
    lastError = ''
  } catch (error) {
    lastError = messageOf(error)
  } finally {
    isRefreshing = false
    $.ui.invalidate('ui.render')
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
  const model = await $.session.model().catch(() => '')
  let result: Awaited<ReturnType<EngineInterface['session']['load']>>
  try {
    result = await $.session.load({ id })
  } catch (error) {
    fail($, id, messageOf(error))
    return
  }
  if (result.skip !== undefined) {
    fail($, id, result.skip)
    return
  }
  // The swap has happened: whatever fails below is not a failed switch.
  lastError = ''
  await refresh($).catch(() => undefined)
  await keepModel($, model)
  $.ui.toast('已切换会话')
}

export const register: Register = on => {
  let timer: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: '历史对话：列出本项目的会话，点击切换',
    })
    await refresh($)
    void $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    timer?.cancel()
    timer = $.clock.every(REFRESH_MS, () => {
      void (async () => {
        const panes = await $.ui.panes()
        if (panes.some(pane => pane.id === PANE)) await refresh($)
      })()
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) await refresh($)
    return next(e)
  })

  on('command.run', { command: COMMAND }, async $ => {
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    if (opened === undefined || !opened.isPlaced) {
      return { text: '历史对话面板没能打开；终端太窄时它会排在输入框上方。' }
    }
    return { text: '历史对话已打开：点击列表中的会话即可切换。' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between" marginBottom={1}>
          <Text weight="semibold">
            历史对话 <Text dimColor>{entries.length}</Text>
          </Text>
          <Button
            key="refresh"
            plain
            dimColor
            onPress={() => {
              void refresh($)
            }}
          >
            {isRefreshing ? '刷新中…' : '刷新'}
          </Button>
        </Box>
        {lastError !== '' && <Text color="red">{lastError}</Text>}
        {entries.length === 0 && (
          <Text dimColor>{isRefreshing ? '读取中…' : '暂无历史会话'}</Text>
        )}
        {entries.map(entry => {
          const isCurrent = entry.id === currentId
          return (
            <Button
              key={entry.id}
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
              </Text>
            </Button>
          )
        })}
      </Box>
    )
  })
}
