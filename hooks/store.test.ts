import { expect, test } from 'claude-code/testing'

import { createStore, type SessionAdapter, type SessionInfo } from './store'
import { type FsAdapter, type FsEntry } from './repository'
import { type Entry, type Trashed } from './domain'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class MockFs implements FsAdapter {
  listCalls = 0
  entries: FsEntry[] = []
  moveImpl: ((src: string, dst: string) => Promise<boolean>) | undefined

  async list(_path: string): Promise<FsEntry[]> {
    this.listCalls++
    return this.entries
  }
  async read(_path: string): Promise<string> {
    return ''
  }
  async exists(_path: string): Promise<boolean> {
    return false
  }
  async isSymlink(_path: string): Promise<boolean> {
    return false
  }
  async ensureDir(_path: string): Promise<void> {}
  async move(src: string, dst: string): Promise<boolean> {
    return this.moveImpl ? this.moveImpl(src, dst) : true
  }
  async moveTree(_src: string, _dst: string): Promise<void> {}
  async removeTree(_path: string): Promise<void> {}
}

class MockSession implements SessionAdapter {
  id = 'current'
  transcriptPath = '/proj/slug/session.jsonl'
  model = 'm'
  loadImpl: (id: string) => Promise<{ skip?: string; id?: string }> = async id => ({ id })

  async getSessionId(): Promise<string> {
    return this.id
  }
  async getSessionInfo(): Promise<SessionInfo> {
    return {
      transcriptPath: this.transcriptPath,
      platform: 'macos',
      isHosted: false,
      isWorkspaceRemote: false,
    }
  }
  async getModel(): Promise<string> {
    return this.model
  }
  async loadSession(id: string): Promise<{ skip?: string; id?: string }> {
    return this.loadImpl(id)
  }
  async restoreModel(_model: string): Promise<void> {}
}

function makeStore(fs: MockFs, session: MockSession) {
  return createStore({ adapter: fs, session, home: async () => '/home', notify: () => {} })
}

test('coalesces concurrent refreshes into a single follow-up', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  const store = makeStore(fs, session)

  const p1 = store.refresh()
  const p2 = store.refresh()
  const p3 = store.refresh()
  await Promise.all([p1, p2, p3])

  expect(fs.listCalls).toBe(2)
  expect(store.getState().currentId).toBe('current')
})

test('only the latest switch completes; earlier ones are stale', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  const dA = deferred<{ skip?: string; id?: string }>()
  const dB = deferred<{ skip?: string; id?: string }>()
  session.loadImpl = id => (id === 'A' ? dA.promise : dB.promise)
  const store = makeStore(fs, session)

  const pA = store.openSession('A')
  const pB = store.openSession('B')

  dB.resolve({ id: 'B' })
  dA.resolve({ id: 'A' })

  const rB = await pB
  const rA = await pA

  expect(rB.status).toBe('done')
  expect(rA.status).toBe('stale')
  expect(store.getState().switchingTo).toBe('')
})

test('a switch that the engine refuses is blocked with the reason', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  session.loadImpl = async () => ({ skip: 'turn running' })
  const store = makeStore(fs, session)

  const r = await store.openSession('other')

  expect(r.status).toBe('blocked')
  if (r.status === 'blocked') expect(r.message).toContain('turn running')
})

test('blocks deleting the active session using a fresh session id', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  session.id = 'first'
  const store = makeStore(fs, session)

  await store.refresh()
  expect(store.getState().currentId).toBe('first')

  // The session has since changed: a stale render snapshot would still say
  // "first", but the delete check must ask again.
  session.id = 'second'
  const entry: Entry = { id: 'second', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/second.jsonl' }

  const r = await store.trashSession(entry)

  expect(r.status).toBe('blocked')
})

test('locks a per-item operation against a concurrent duplicate', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  session.id = 'other'
  const gate = deferred<boolean>()
  fs.moveImpl = async () => gate.promise
  const store = makeStore(fs, session)
  await store.refresh()

  const entry: Entry = { id: 'x', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/x.jsonl' }

  const p1 = store.trashSession(entry)
  const p2 = store.trashSession(entry)

  const r2 = await p2
  expect(r2.status).toBe('blocked')

  gate.resolve(true)
  const r1 = await p1
  expect(r1.status).toBe('done')
})

test('toggleSelect and selectAll manage the selection set', () => {
  const fs = new MockFs()
  const session = new MockSession()
  const store = makeStore(fs, session)

  store.toggleSelect('a')
  expect(store.getState().selected.a).toBe(true)
  store.toggleSelect('a')
  expect(store.getState().selected.a).toBeUndefined()

  store.selectAll(['a', 'b'])
  expect(store.getState().selected.a).toBe(true)
  expect(store.getState().selected.b).toBe(true)

  store.selectAll(['a', 'b']) // already all selected → deselect all
  expect(store.getState().selected.a).toBeUndefined()
  expect(store.getState().selected.b).toBeUndefined()
})

test('batch trash deletes selected sessions and skips the current one', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  session.id = 'current'
  const store = makeStore(fs, session)
  await store.refresh()

  const a: Entry = { id: 'aaaa', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/aaaa.jsonl' }
  const b: Entry = { id: 'bbbb', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/bbbb.jsonl' }
  const current: Entry = { id: 'current', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/current.jsonl' }

  const r = await store.trashSessions([a, b, current])

  expect(r.status).toBe('done')
  if (r.status !== 'stale') {
    expect(r.message).toContain('已删除 2 个会话')
    expect(r.message).toContain('已跳过当前会话')
  }
  expect(Object.keys(store.getState().selected).length).toBe(0)
})

test('batch trash blocks when only the current session is selected', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  session.id = 'current'
  const store = makeStore(fs, session)
  await store.refresh()

  const current: Entry = { id: 'current', title: '', mtimeMs: 0, slug: 'slug', path: '/proj/slug/current.jsonl' }

  const r = await store.trashSessions([current])

  expect(r.status).toBe('blocked')
})

test('batch restore restores selected trash items', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  const store = makeStore(fs, session)
  await store.refresh()

  const a: Trashed = { id: 'aaaa', title: '', slug: 'slug', cwd: '/proj/slug', path: '/session-history-trash/slug/aaaa.jsonl', deletedAt: 1 }
  const b: Trashed = { id: 'bbbb', title: '', slug: 'slug', cwd: '/proj/slug', path: '/session-history-trash/slug/bbbb.jsonl', deletedAt: 2 }

  const r = await store.restoreTrasheds([a, b])

  expect(r.status).toBe('done')
  if (r.status === 'done') expect(r.message).toContain('已恢复 2 个会话')
  expect(Object.keys(store.getState().selected).length).toBe(0)
})

test('batch purge permanently deletes selected trash items', async () => {
  const fs = new MockFs()
  const session = new MockSession()
  const store = makeStore(fs, session)
  await store.refresh()

  const a: Trashed = { id: 'aaaa', title: '', slug: 'slug', cwd: '/proj/slug', path: '/session-history-trash/slug/aaaa.jsonl', deletedAt: 1 }
  const b: Trashed = { id: 'bbbb', title: '', slug: 'slug', cwd: '/proj/slug', path: '/session-history-trash/slug/bbbb.jsonl', deletedAt: 2 }

  const r = await store.purgeTrasheds([a, b])

  expect(r.status).toBe('done')
  if (r.status === 'done') expect(r.message).toContain('已彻底删除 2 个会话')
  expect(Object.keys(store.getState().selected).length).toBe(0)
})
