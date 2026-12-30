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
} from './repository'

export type SessionInfo = {
  transcriptPath: string
  platform: string
  isHosted: boolean
  isWorkspaceRemote: boolean
}

export type SessionCapabilities = {
  platform: string
  isHosted: boolean
  isWorkspaceRemote: boolean
  hasLocalTranscript: boolean
}

/**
 * The session seam the store drives through. Task 4 builds the real adapter;
 * tests substitute a mock. `loadSession` resolves to the engine's
 * `SessionLoadResult`-shaped value (`skip` set when the engine refused).
 */
export interface SessionAdapter {
  getSessionId(): Promise<string>
  getSessionInfo(): Promise<SessionInfo>
  getModel(): Promise<string>
  loadSession(id: string): Promise<{ skip?: string; id?: string }>
  restoreModel(model: string): Promise<void>
}

export type StoreState = {
  view: View
  entries: Entry[]
  trashed: Trashed[]
  currentId: string
  projectsRoot: string
  trashRoot: string
  capabilities: SessionCapabilities
  switchingTo: string
  lastError: string
  refreshing: boolean
  busy: Record<string, boolean>
  selected: Record<string, boolean>
}

export type ActionResult =
  | { status: 'done'; message: string }
  | { status: 'blocked'; message: string }
  | { status: 'stale' }

export interface StoreDeps {
  adapter: FsAdapter
  session: SessionAdapter
  home(): Promise<string | undefined>
  notify(): void
}

export interface Store {
  getState(): StoreState
  refresh(): Promise<void>
  loadTrash(): Promise<void>
  showList(): Promise<void>
  refreshCurrentView(): Promise<void>
  openSession(id: string): Promise<ActionResult>
  trashSession(entry: Entry): Promise<ActionResult>
  toggleSelect(id: string): void
  selectAll(ids: string[]): void
  clearSelection(): void
  trashSessions(entries: Entry[]): Promise<ActionResult>
  restoreTrashed(item: Trashed): Promise<ActionResult>
  purgeTrashed(item: Trashed): Promise<ActionResult>
  restoreTrasheds(items: Trashed[]): Promise<ActionResult>
  purgeTrasheds(items: Trashed[]): Promise<ActionResult>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pinCurrent(list: Entry[], id: string): Entry[] {
  const current = list.find(entry => entry.id === id)
  return current === undefined ? list : [current, ...list.filter(entry => entry.id !== id)]
}

export function detectCapabilities(info: SessionInfo): SessionCapabilities {
  return {
    platform: info.platform,
    isHosted: info.isHosted,
    isWorkspaceRemote: info.isWorkspaceRemote,
    hasLocalTranscript: info.transcriptPath !== '',
  }
}

export function createStore(deps: StoreDeps): Store {
  const { adapter, session } = deps

  const state: StoreState = {
    view: 'list',
    entries: [],
    trashed: [],
    currentId: '',
    projectsRoot: '',
    trashRoot: '',
    capabilities: { platform: '', isHosted: false, isWorkspaceRemote: false, hasLocalTranscript: false },
    switchingTo: '',
    lastError: '',
    refreshing: false,
    busy: {},
    selected: {},
  }

  let refreshingList = false
  let pendingList = false
  let refreshingTrash = false
  let pendingTrash = false
  let switchToken = 0

  function notify(): void {
    state.refreshing = refreshingList || refreshingTrash
    deps.notify()
  }

  async function computeRoots(info: SessionInfo): Promise<void> {
    state.capabilities = detectCapabilities(info)
    // No guessed fallback for the project root: without a local transcript the
    // list is simply unavailable (a hosted/remote session has none).
    state.projectsRoot = info.transcriptPath === '' ? '' : folderOf(folderOf(info.transcriptPath))
    if (state.projectsRoot !== '') {
      state.trashRoot = join(folderOf(state.projectsRoot), 'session-history-trash')
    } else {
      // The recycle bin is global under ~/.claude, so it still resolves by HOME.
      const h = await deps.home()
      state.trashRoot = h === undefined ? '' : join(h, '.claude', 'session-history-trash')
    }
  }

  async function doRefreshList(): Promise<void> {
    const info = await session.getSessionInfo()
    state.currentId = await session.getSessionId()
    await computeRoots(info)
    if (info.transcriptPath === '') {
      state.entries = []
    } else {
      state.entries = pinCurrent(
        await readProject(adapter, folderOf(info.transcriptPath), baseOf(folderOf(info.transcriptPath))),
        state.currentId,
      )
    }
    state.lastError = ''
  }

  async function doRefreshTrash(): Promise<void> {
    const info = await session.getSessionInfo()
    await computeRoots(info)
    state.trashed = await readTrash(adapter, state.trashRoot)
    state.lastError = ''
  }

  async function refresh(): Promise<void> {
    if (refreshingList) {
      pendingList = true
      return
    }
    refreshingList = true
    notify()
    try {
      do {
        pendingList = false
        try {
          await doRefreshList()
        } catch (error) {
          state.lastError = messageOf(error)
        }
      } while (pendingList)
    } finally {
      refreshingList = false
      notify()
    }
  }

  async function loadTrash(): Promise<void> {
    if (refreshingTrash) {
      pendingTrash = true
      return
    }
    refreshingTrash = true
    notify()
    try {
      do {
        pendingTrash = false
        try {
          await doRefreshTrash()
        } catch (error) {
          state.lastError = messageOf(error)
        }
      } while (pendingTrash)
      state.selected = {}
      state.view = 'trash'
    } finally {
      refreshingTrash = false
      notify()
    }
  }

  async function showList(): Promise<void> {
    state.view = 'list'
    notify()
    await refresh()
  }

  async function refreshCurrentView(): Promise<void> {
    if (state.view === 'trash') await loadTrash()
    else await refresh()
  }

  async function openSession(id: string): Promise<ActionResult> {
    if (id === state.currentId) return { status: 'blocked', message: '已经是当前会话' }
    const token = ++switchToken
    state.switchingTo = id
    notify()
    const model = await session.getModel().catch(() => '')
    let result: Awaited<ReturnType<SessionAdapter['loadSession']>>
    try {
      result = await session.loadSession(id)
    } catch (error) {
      if (token !== switchToken) return { status: 'stale' }
      state.switchingTo = ''
      state.lastError = `切换失败：${messageOf(error)}`
      notify()
      return { status: 'blocked', message: `切换失败：${messageOf(error)}` }
    }
    if (token !== switchToken) return { status: 'stale' }
    state.switchingTo = ''
    if (result.skip !== undefined) {
      state.lastError = `切换失败：${result.skip}`
      notify()
      return { status: 'blocked', message: `切换失败：${result.skip}` }
    }
    state.lastError = ''
    void refresh()
    void session.restoreModel(model).catch(() => undefined)
    notify()
    return { status: 'done', message: '已切换会话' }
  }

  async function withItemLock(key: string, run: () => Promise<ActionResult>): Promise<ActionResult> {
    if (state.busy[key]) return { status: 'blocked', message: '操作进行中' }
    state.busy[key] = true
    notify()
    try {
      return await run()
    } finally {
      delete state.busy[key]
      notify()
    }
  }

  async function trashSession(entry: Entry): Promise<ActionResult> {
    return withItemLock(`trash:${entry.id}`, async () => {
      // The active session is read at delete time, never from a render snapshot.
      const freshId = await session.getSessionId().catch(() => '')
      if (entry.id === freshId) return { status: 'blocked', message: '不能删除当前会话' }
      if (state.trashRoot === '') return { status: 'blocked', message: '找不到回收站位置' }
      const result = await trashEntry(adapter, entry, state.trashRoot)
      if (result.status === 'completed' || result.status === 'partial') await refresh()
      return { status: 'done', message: result.message }
    })
  }

  function toggleSelect(id: string): void {
    if (state.selected[id]) delete state.selected[id]
    else state.selected[id] = true
    notify()
  }

  function selectAll(ids: string[]): void {
    const allSelected = ids.length > 0 && ids.every(id => state.selected[id])
    if (allSelected) state.selected = {}
    else for (const id of ids) state.selected[id] = true
    notify()
  }

  function clearSelection(): void {
    state.selected = {}
    notify()
  }

  async function trashSessions(entries: Entry[]): Promise<ActionResult> {
    return withItemLock('trash:batch', async () => {
      // The active session is read at delete time, never from a render snapshot.
      const freshId = await session.getSessionId().catch(() => '')
      const targets = entries.filter(entry => entry.id !== freshId)
      const skipped = entries.length - targets.length
      if (targets.length === 0) {
        return { status: 'blocked', message: '所选的是当前会话，不能删除' }
      }
      if (state.trashRoot === '') return { status: 'blocked', message: '找不到回收站位置' }

      let done = 0
      let failed = 0
      for (const entry of targets) {
        const result = await trashEntry(adapter, entry, state.trashRoot)
        if (result.status === 'completed' || result.status === 'partial') done++
        else failed++
      }

      state.selected = {}
      await refresh()
      notify()

      let message = `已删除 ${done} 个会话`
      if (failed > 0) message += `，${failed} 个失败`
      if (skipped > 0) message += '，已跳过当前会话'
      return { status: 'done', message }
    })
  }

  async function restoreTrashed(item: Trashed): Promise<ActionResult> {
    return withItemLock(`restore:${item.slug}:${item.id}`, async () => {
      const result = await restoreEntry(adapter, item, state.projectsRoot, state.trashRoot)
      if (result.status === 'completed' || result.status === 'partial') await loadTrash()
      return { status: 'done', message: result.message }
    })
  }

  async function purgeTrashed(item: Trashed): Promise<ActionResult> {
    return withItemLock(`purge:${item.slug}:${item.id}`, async () => {
      const result = await purgeEntry(adapter, item, state.trashRoot)
      if (result.status === 'completed' || result.status === 'partial') await loadTrash()
      return { status: 'done', message: result.message }
    })
  }

  async function restoreTrasheds(items: Trashed[]): Promise<ActionResult> {
    return withItemLock('restore:batch', async () => {
      let done = 0
      let failed = 0
      for (const item of items) {
        const result = await restoreEntry(adapter, item, state.projectsRoot, state.trashRoot)
        if (result.status === 'completed' || result.status === 'partial') done++
        else failed++
      }
      state.selected = {}
      await loadTrash()
      notify()
      let message = `已恢复 ${done} 个会话`
      if (failed > 0) message += `，${failed} 个失败`
      return { status: 'done', message }
    })
  }

  async function purgeTrasheds(items: Trashed[]): Promise<ActionResult> {
    return withItemLock('purge:batch', async () => {
      let done = 0
      let failed = 0
      for (const item of items) {
        const result = await purgeEntry(adapter, item, state.trashRoot)
        if (result.status === 'completed' || result.status === 'partial') done++
        else failed++
      }
      state.selected = {}
      await loadTrash()
      notify()
      let message = `已彻底删除 ${done} 个会话`
      if (failed > 0) message += `，${failed} 个失败`
      return { status: 'done', message }
    })
  }

  return {
    getState: () => state,
    refresh,
    loadTrash,
    showList,
    refreshCurrentView,
    openSession,
    trashSession,
    toggleSelect,
    selectAll,
    clearSelection,
    trashSessions,
    restoreTrashed,
    purgeTrashed,
    restoreTrasheds,
    purgeTrasheds,
  }
}
