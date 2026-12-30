import type { EngineInterface, Register } from 'claude-code'
import {
  baseOf,
  folderOf,
  join,
  type Entry,
  type Trashed,
  type View,
} from './domain'
import {
  purgeEntry,
  readProject,
  readTrash,
  restoreEntry,
  trashEntry,
  type FsAdapter,
  type OperationResult,
} from './repository'

const PANE = 'session-history'
const COMMAND = 'session-history'
const REFRESH_MS = 20_000

let view: View = 'list'
let entries: Entry[] = []
let trashed: Trashed[] = []
let currentId = ''
let projectsRoot = ''
let trashRoot = ''
let isBusy = false
let switchingTo = ''
let lastError = ''

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Binds the repository's narrow filesystem surface to the engine. `$.fs`
 * moves/removes only regular files, so directory moves and recursive removal
 * (session sidecars) fall back to `$.process.run`; that surface is isolated
 * here so Task 4 can make it platform-aware in one place.
 */
function makeFsAdapter($: EngineInterface): FsAdapter {
  return {
    list: path => $.fs.list(path),
    read: (path, opts) => $.fs.read(path, opts ?? {}),
    exists: path => $.fs.exists(path),
    isSymlink: path => $.fs.stat(path).then(stat => stat.isLink).catch(() => false),
    ensureDir: async path => {
      await $.process.run(['mkdir', '-p', path])
    },
    move: async (src, dst, opts) => {
      if (opts?.noClobber) {
        // Claim the destination atomically only while absent, then move over it.
        const claim = await $.fs.write(dst, '', { ifVersion: 0 })
        if (!claim.isSet) return false
        try {
          await $.fs.rename(src, dst)
        } catch (error) {
          await $.fs.remove(dst).catch(() => undefined)
          throw error
        }
        return true
      }
      await $.fs.rename(src, dst)
      return true
    },
    moveTree: async (src, dst) => {
      await $.process.run(['mv', src, dst])
    },
    removeTree: async path => {
      await $.process.run(['rm', '-rf', path])
    },
  }
}

async function projectsRootOf($: EngineInterface): Promise<string> {
  const { transcriptPath } = await $.session.info()
  if (transcriptPath !== '') return folderOf(folderOf(transcriptPath))
  const home = await $.env.get('HOME').catch(() => undefined)
  return home === undefined ? '' : join(home, '.claude', 'projects')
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
      const adapter = makeFsAdapter($)
      entries = pinCurrent(
        await readProject(adapter, folderOf(transcriptPath), baseOf(folderOf(transcriptPath))),
        currentId,
      )
    }
    lastError = ''
  } catch (error) {
    lastError = messageOf(error)
  } finally {
    isBusy = false
    $.ui.invalidate('ui.render')
  }
}

async function loadTrash($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    if (projectsRoot === '') projectsRoot = await projectsRootOf($)
    trashRoot = projectsRoot === '' ? '' : join(folderOf(projectsRoot), 'session-history-trash')
    trashed = await readTrash(makeFsAdapter($), trashRoot)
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

/** Surfaces an operation result; only a hard failure gets the failure prefix. */
function report($: EngineInterface, result: OperationResult): void {
  $.ui.toast(result.status === 'failed' ? `操作失败：${result.message}` : result.message)
}

/** Refresh after an operation that actually changed something on disk. */
async function refreshAfter($: EngineInterface, result: OperationResult): Promise<void> {
  if (result.status === 'completed' || result.status === 'partial') {
    await refreshCurrentView($)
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
  const result = await trashEntry(makeFsAdapter($), entry, trashRoot)
  report($, result)
  await refreshAfter($, result)
}

async function restoreTrashed($: EngineInterface, item: Trashed): Promise<void> {
  if (projectsRoot === '') return
  const result = await restoreEntry(makeFsAdapter($), item, projectsRoot, trashRoot)
  report($, result)
  await refreshAfter($, result)
}

async function purgeTrashed($: EngineInterface, item: Trashed): Promise<void> {
  const name = item.title === '' ? '（无标题）' : item.title
  if (!(await confirm($, `彻底删除「${name}」？不可恢复。`, '彻底删除'))) return
  const result = await purgeEntry(makeFsAdapter($), item, trashRoot)
  report($, result)
  await refreshAfter($, result)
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
