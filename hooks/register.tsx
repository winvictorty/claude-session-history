import type { EngineInterface, Register } from 'claude-code'
import { baseOf, type Entry, type Trashed } from './domain'
import { type FsAdapter } from './repository'
import { canLoadSession, capabilitiesMessage, createSessionAdapter } from './session-adapter'
import { createStore, type ActionResult, type Store } from './store'

const PANE = 'session-history'
const COMMAND = 'session-history'
const REFRESH_MS = 20_000

/**
 * The argv arrays for directory operations `$.fs` cannot express (it moves and
 * removes only regular files). Windows has no `mkdir -p`/`mv`/`rm`; its
 * equivalents live in `cmd.exe`, so the commands differ per platform.
 */
export function dirCommands(platform: string): {
  ensureDir: (path: string) => string[]
  moveTree: (src: string, dst: string) => string[]
  removeTree: (path: string) => string[]
} {
  if (platform === 'windows') {
    return {
      ensureDir: path => ['cmd', '/d', '/c', 'mkdir', path],
      moveTree: (src, dst) => ['cmd', '/d', '/c', 'move', '/y', src, dst],
      removeTree: path => ['cmd', '/d', '/c', 'rmdir', '/s', '/q', path],
    }
  }
  return {
    ensureDir: path => ['mkdir', '-p', path],
    moveTree: (src, dst) => ['mv', src, dst],
    removeTree: path => ['rm', '-rf', path],
  }
}

/**
 * Binds the repository's narrow filesystem surface to the engine. `$.fs`
 * moves/removes only regular files, so directory moves and recursive removal
 * (session sidecars) fall back to `$.process.run` with the right commands for
 * the platform, resolved lazily from `$.session.info()`.
 */
function makeFsAdapter($: EngineInterface): FsAdapter {
  let platform: string | undefined
  const platformOf = async (): Promise<string> => {
    if (platform !== undefined) return platform
    try {
      platform = (await $.session.info()).platform ?? 'unknown'
    } catch {
      platform = 'unknown'
    }
    return platform
  }
  return {
    list: path => $.fs.list(path),
    read: (path, opts) => $.fs.read(path, opts ?? {}),
    exists: path => $.fs.exists(path),
    isSymlink: path => $.fs.stat(path).then(stat => stat.isLink).catch(() => false),
    ensureDir: async path => {
      await $.process.run(dirCommands(await platformOf()).ensureDir(path))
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
      await $.process.run(dirCommands(await platformOf()).moveTree(src, dst))
    },
    removeTree: async path => {
      await $.process.run(dirCommands(await platformOf()).removeTree(path))
    },
  }
}

let store: Store | undefined

/** Creates the store once per module load, from the first `$` it sees. */
function getStore($: EngineInterface): Store {
  if (store === undefined) {
    store = createStore({
      adapter: makeFsAdapter($),
      session: createSessionAdapter($),
      home: () => $.env.get('HOME').catch(() => undefined),
      notify: () => $.ui.invalidate('ui.render'),
    })
  }
  return store
}

async function registerCommand($: EngineInterface): Promise<void> {
  try {
    await $.command.register({
      name: COMMAND,
      description: '历史对话：列出、删除并切换本项目的会话',
    })
  } catch (error) {
    // Idempotent/non-fatal: a duplicate registration or a transient failure
    // must not block session start — the pane auto-opens regardless.
    $.ui.log(
      `session-history: /${COMMAND} 注册失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function confirm($: EngineInterface, question: string, yes: string): Promise<boolean> {
  try {
    return (await $.ui.ask(question, [yes, '取消'])) === yes
  } catch {
    return false
  }
}

function toast($: EngineInterface, result: ActionResult): void {
  if (result.status === 'done' || result.status === 'blocked') $.ui.toast(result.message)
}

async function openHandler($: EngineInterface, store: Store, id: string): Promise<void> {
  const result = await store.openSession(id)
  if (result.status === 'blocked' && result.message.startsWith('切换失败')) {
    $.ui.log(`session-history: 切换到 ${id} 失败：${result.message.slice('切换失败：'.length)}`)
  }
  toast($, result)
}

async function deleteHandler($: EngineInterface, store: Store, list: Entry[]): Promise<void> {
  const selected = list.filter(entry => store.getState().selected[entry.id])
  if (selected.length === 0) return
  const first = selected[0]
  const target =
    selected.length === 1 && first !== undefined
      ? `「${first.title === '' ? '（无标题）' : first.title}」`
      : `选中的 ${selected.length} 个会话`
  if (!(await confirm($, `删除${target}？移到回收站，可恢复。`, '删除'))) return
  toast($, await store.trashSessions(selected))
}

function trashKey(item: Trashed): string {
  return `${item.slug}:${item.id}:${item.deletedAt}`
}

async function restoreSelectedHandler($: EngineInterface, store: Store, trashed: Trashed[]): Promise<void> {
  const selected = trashed.filter(item => store.getState().selected[trashKey(item)])
  if (selected.length === 0) return
  if (!(await confirm($, `恢复选中的 ${selected.length} 个会话？`, '恢复'))) return
  toast($, await store.restoreTrasheds(selected))
}

async function purgeSelectedHandler($: EngineInterface, store: Store, trashed: Trashed[]): Promise<void> {
  const selected = trashed.filter(item => store.getState().selected[trashKey(item)])
  if (selected.length === 0) return
  if (!(await confirm($, `彻底删除选中的 ${selected.length} 个会话？不可恢复。`, '彻底删除'))) return
  toast($, await store.purgeTrasheds(selected))
}

export const register: Register = on => {
  let timer: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    const s = getStore($)
    await registerCommand($)
    try {
      await s.refresh()
    } catch {
      // A failed initial refresh must not block session start; the pane still
      // renders and the refresh button recovers.
    }
    void $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    timer?.cancel()
    timer = $.clock.every(REFRESH_MS, () => {
      void (async () => {
        try {
          const panes = await $.ui.panes()
          if (!panes.some(pane => pane.id === PANE)) return
          if (s.getState().view === 'list') await s.refresh()
        } catch {
          // A transient timer failure is ignored; the next tick retries.
        }
      })()
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const s = getStore($)
    if (e.agentId === undefined && s.getState().view === 'list') await s.refresh()
    return next(e)
  })

  on('command.run', { command: COMMAND }, async $ => {
    const s = getStore($)
    await s.showList()
    const opened = await $.ui.open({ id: PANE, title: '历史对话', columns: 42 }).catch(() => undefined)
    if (opened === undefined || !opened.isPlaced) {
      return { text: '历史对话面板没能打开；终端太窄时它会排在输入框上方。' }
    }
    return { text: '历史对话已打开：点击列表中的会话即可切换。' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const s = getStore($)
    const { Box, Button, Text } = $.ui.resolve(e)
    const state = s.getState()
    const list = state.view === 'trash' ? [] : state.entries
    const title = state.view === 'trash' ? '回收站' : '历史对话'
    const surface = e.surface ?? 'terminal'
    const canLoad = canLoadSession(state.capabilities, surface)
    const unavailable = capabilitiesMessage(state.capabilities)
    const selectedCount = state.view === 'list' ? list.filter(entry => state.selected[entry.id]).length : 0
    const selectedTrashCount = state.view === 'trash' ? state.trashed.filter(item => state.selected[trashKey(item)]).length : 0

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between" marginBottom={1}>
          <Text weight="semibold">
            {title} <Text dimColor>{state.view === 'trash' ? state.trashed.length : list.length}</Text>
          </Text>
          <Box>
            {state.view === 'list' && (
              <Button key="select-all" plain dimColor onPress={() => void s.selectAll(list.map(entry => entry.id))}>
                {list.length > 0 && selectedCount === list.length ? '取消全选' : '全选'}
                {'  '}
              </Button>
            )}
            {state.view === 'list' && selectedCount > 0 && (
              <Button key="delete" plain onPress={() => void deleteHandler($, s, list)}>
                <Text color="red">删除({selectedCount}){'  '}</Text>
              </Button>
            )}
            {state.view === 'list' && (
              <Button key="trash" plain dimColor onPress={() => void s.loadTrash()}>
                回收站{'  '}
              </Button>
            )}
            {state.view === 'trash' && (
              <Button key="select-all-trash" plain dimColor onPress={() => void s.selectAll(state.trashed.map(trashKey))}>
                {state.trashed.length > 0 && selectedTrashCount === state.trashed.length ? '取消全选' : '全选'}
                {'  '}
              </Button>
            )}
            {state.view === 'trash' && selectedTrashCount > 0 && (
              <Button key="restore-selected" plain onPress={() => void restoreSelectedHandler($, s, state.trashed)}>
                恢复({selectedTrashCount}){'  '}
              </Button>
            )}
            {state.view === 'trash' && selectedTrashCount > 0 && (
              <Button key="purge-selected" plain onPress={() => void purgeSelectedHandler($, s, state.trashed)}>
                <Text color="red">彻底删除({selectedTrashCount}){'  '}</Text>
              </Button>
            )}
            {state.view === 'trash' && (
              <Button key="back" plain dimColor onPress={() => void s.showList()}>
                返回{'  '}
              </Button>
            )}
            <Button key="refresh" plain dimColor onPress={() => void s.refreshCurrentView()}>
              {state.refreshing ? '处理中…' : '刷新'}
            </Button>
          </Box>
        </Box>
        {state.lastError !== '' && <Text color="red">{state.lastError}</Text>}
        {state.view === 'list' && unavailable !== undefined && (
          <Text dimColor>{unavailable}</Text>
        )}
        {state.view === 'list' && unavailable === undefined && list.length === 0 && (
          <Text dimColor>{state.refreshing ? '读取中…' : '暂无历史会话'}</Text>
        )}
        {state.view === 'list' &&
          list.map(entry => {
            const isCurrent = entry.id === state.currentId
            return (
              <Box key={entry.id} flexDirection="row" justifyContent="space-between">
                <Button
                  key={`select-${entry.id}`}
                  plain
                  dimColor
                  onPress={() => void s.toggleSelect(entry.id)}
                >
                  {state.selected[entry.id] ? '☑ ' : '☐ '}
                </Button>
                <Box flexGrow={1}>
                  {canLoad ? (
                    <Button
                      key={`open-${entry.id}`}
                      plain
                      onPress={() => void openHandler($, s, entry.id)}
                    >
                      <Text
                        color={isCurrent ? 'claude' : undefined}
                        weight={isCurrent ? 'semibold' : undefined}
                        wrap="truncate-end"
                        maxLines={1}
                      >
                        {isCurrent ? '▸ ' : '  '}
                        {entry.title === '' ? '（无标题）' : entry.title}
                        {entry.id === state.switchingTo ? '  切换中…' : ''}
                      </Text>
                    </Button>
                  ) : (
                    <Text dimColor wrap="truncate-end" maxLines={1}>
                      {isCurrent ? '▸ ' : '  '}
                      {entry.title === '' ? '（无标题）' : entry.title}
                    </Text>
                  )}
                </Box>
              </Box>
            )
          })}
        {state.view === 'trash' && state.trashed.length === 0 && <Text dimColor>回收站是空的</Text>}
        {state.view === 'trash' &&
          state.trashed.map(item => (
            <Box key={`${item.slug}-${item.id}-${item.deletedAt}`} flexDirection="row" justifyContent="space-between">
              <Button
                key={`select-trash-${item.slug}-${item.id}-${item.deletedAt}`}
                plain
                dimColor
                onPress={() => void s.toggleSelect(trashKey(item))}
              >
                {state.selected[trashKey(item)] ? '☑ ' : '☐ '}
              </Button>
              <Box flexGrow={1}>
                <Text wrap="truncate-end" maxLines={1}>
                  {item.title === '' ? '（无标题）' : item.title}
                  <Text dimColor>{`  · ${baseOf(item.cwd)}`}</Text>
                </Text>
              </Box>
            </Box>
          ))}
      </Box>
    )
  })
}
