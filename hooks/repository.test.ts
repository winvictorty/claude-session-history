import { expect, test } from 'claude-code/testing'

import {
  purgeEntry,
  readProject,
  readTrash,
  restoreEntry,
  trashEntry,
  type FsAdapter,
  type FsEntry,
} from './repository'
import { type Entry, type Trashed } from './domain'

type Node = { kind: 'file' | 'dir' | 'link'; content?: string; size?: number; mtimeMs?: number }

class MockFs implements FsAdapter {
  nodes = new Map<string, Node>()
  failNextMoveTree = false
  failNextRemoveTree = false

  private parent(p: string): string {
    return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
  }

  private async ensureParents(p: string): Promise<void> {
    const parts = p.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur = `${cur}/${part}`
      if (!this.nodes.has(cur)) this.nodes.set(cur, { kind: 'dir' })
    }
  }

  file(path: string, content = '', opts?: { mtimeMs?: number }): void {
    this.nodes.set(path, { kind: 'file', content, size: content.length, mtimeMs: opts?.mtimeMs ?? 0 })
  }

  dir(path: string): void {
    this.nodes.set(path, { kind: 'dir' })
  }

  link(path: string): void {
    this.nodes.set(path, { kind: 'link' })
  }

  async list(path: string): Promise<FsEntry[]> {
    const prefix = `${path}/`
    const out: FsEntry[] = []
    for (const [p, node] of this.nodes) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      out.push({ name: rest, kind: node.kind, size: node.size ?? 0, mtimeMs: node.mtimeMs ?? 0, isLink: node.kind === 'link' })
    }
    return out
  }

  async read(path: string, opts?: { length?: number; offset?: number }): Promise<string> {
    const node = this.nodes.get(path)
    if (!node || node.kind !== 'file') throw new Error('ENOENT')
    const content = node.content ?? ''
    if (opts?.offset !== undefined) return content.slice(opts.offset, opts.offset + (opts.length ?? Infinity))
    if (opts?.length !== undefined) return content.slice(0, opts.length)
    return content
  }

  async exists(path: string): Promise<boolean> {
    return this.nodes.has(path)
  }

  async isSymlink(path: string): Promise<boolean> {
    return this.nodes.get(path)?.kind === 'link'
  }

  async ensureDir(path: string): Promise<void> {
    await this.ensureParents(path)
  }

  async move(src: string, dst: string, opts?: { noClobber?: boolean }): Promise<boolean> {
    const node = this.nodes.get(src)
    if (!node) throw new Error('ENOENT')
    if (opts?.noClobber && this.nodes.has(dst)) return false
    await this.ensureParents(this.parent(dst))
    this.nodes.delete(src)
    this.nodes.set(dst, node)
    return true
  }

  async moveTree(src: string, dst: string): Promise<void> {
    if (this.failNextMoveTree) {
      this.failNextMoveTree = false
      throw new Error('EACCES')
    }
    const node = this.nodes.get(src)
    if (!node) throw new Error('ENOENT')
    await this.ensureParents(this.parent(dst))
    this.nodes.delete(src)
    this.nodes.set(dst, node)
  }

  async removeTree(path: string): Promise<void> {
    if (this.failNextRemoveTree) {
      this.failNextRemoveTree = false
      throw new Error('EBUSY')
    }
    for (const p of [...this.nodes.keys()]) {
      if (p === path || p.startsWith(`${path}/`)) this.nodes.delete(p)
    }
  }
}

function entry(id: string, slug: string, path: string): Entry {
  return { id, title: 't', mtimeMs: 1, slug, path }
}

function trashed(id: string, slug: string, path: string, deletedAt: number): Trashed {
  return { id, title: 't', slug, cwd: '', path, deletedAt }
}

test('trashEntry moves transcript and sidecar into the recycle bin', async () => {
  const fs = new MockFs()
  fs.file('/proj/slug/abc.jsonl', '{}')
  fs.dir('/proj/slug/abc')

  const result = await trashEntry(fs, entry('abc', 'slug', '/proj/slug/abc.jsonl'), '/trash')

  expect(result.status).toBe('completed')
  expect(await fs.exists('/proj/slug/abc.jsonl')).toBe(false)
  expect(await fs.exists('/proj/slug/abc')).toBe(false)
  const moved = (await fs.list('/trash/slug')).map(f => f.name)
  expect(moved.some(name => /^abc\.\d+\.jsonl$/.test(name))).toBe(true)
  expect(moved.some(name => /^abc\.\d+$/.test(name))).toBe(true)
})

test('trashEntry reports partial when the sidecar move fails', async () => {
  const fs = new MockFs()
  fs.file('/proj/slug/abc.jsonl', '{}')
  fs.dir('/proj/slug/abc')
  fs.failNextMoveTree = true

  const result = await trashEntry(fs, entry('abc', 'slug', '/proj/slug/abc.jsonl'), '/trash')

  expect(result.status).toBe('partial')
  expect(await fs.exists('/proj/slug/abc.jsonl')).toBe(false)
  expect(await fs.exists('/proj/slug/abc')).toBe(true)
})

test('trashEntry rejects a symlinked recycle-bin slug directory', async () => {
  const fs = new MockFs()
  fs.link('/trash/slug')
  fs.file('/proj/slug/abc.jsonl', '{}')

  const result = await trashEntry(fs, entry('abc', 'slug', '/proj/slug/abc.jsonl'), '/trash')

  expect(result.status).toBe('failed')
  expect(await fs.exists('/proj/slug/abc.jsonl')).toBe(true)
})

test('restoreEntry refuses to overwrite an existing transcript', async () => {
  const fs = new MockFs()
  fs.file('/trash/slug/abc.123.jsonl', '{}')
  fs.file('/proj/slug/abc.jsonl', '{}')

  const result = await restoreEntry(fs, trashed('abc', 'slug', '/trash/slug/abc.123.jsonl', 123), '/proj', '/trash')

  expect(result.status).toBe('conflict')
  expect(await fs.exists('/trash/slug/abc.123.jsonl')).toBe(true)
  expect(await fs.exists('/proj/slug/abc.jsonl')).toBe(true)
})

test('restoreEntry moves transcript and sidecar back', async () => {
  const fs = new MockFs()
  fs.file('/trash/slug/abc.123.jsonl', '{}')
  fs.dir('/trash/slug/abc.123')

  const result = await restoreEntry(fs, trashed('abc', 'slug', '/trash/slug/abc.123.jsonl', 123), '/proj', '/trash')

  expect(result.status).toBe('completed')
  expect(await fs.exists('/proj/slug/abc.jsonl')).toBe(true)
  expect(await fs.exists('/proj/slug/abc')).toBe(true)
  expect(await fs.exists('/trash/slug/abc.123.jsonl')).toBe(false)
})

test('purgeEntry removes the transcript and its sidecar', async () => {
  const fs = new MockFs()
  fs.file('/trash/slug/abc.123.jsonl', '{}')
  fs.dir('/trash/slug/abc.123')

  const result = await purgeEntry(fs, trashed('abc', 'slug', '/trash/slug/abc.123.jsonl', 123), '/trash')

  expect(result.status).toBe('completed')
  expect(await fs.exists('/trash/slug/abc.123.jsonl')).toBe(false)
  expect(await fs.exists('/trash/slug/abc.123')).toBe(false)
})

test('purgeEntry refuses to remove a symlinked item', async () => {
  const fs = new MockFs()
  fs.link('/trash/slug/abc.123.jsonl')

  const result = await purgeEntry(fs, trashed('abc', 'slug', '/trash/slug/abc.123.jsonl', 123), '/trash')

  expect(result.status).toBe('failed')
  expect(await fs.exists('/trash/slug/abc.123.jsonl')).toBe(true)
})

test('readTrash skips symlinked slug directories and reads titles', async () => {
  const fs = new MockFs()
  fs.link('/trash/linked')
  fs.file('/trash/linked/11111111-1111-1111-1111-111111111111.1.jsonl', '{}')
  fs.dir('/trash/real')
  fs.file('/trash/real/11111111-1111-1111-1111-111111111111.1.jsonl', JSON.stringify({ type: 'custom-title', customTitle: 'My session' }))

  const items = await readTrash(fs, '/trash')

  expect(items).toHaveLength(1)
  expect(items[0]!.title).toBe('My session')
  expect(items[0]!.slug).toBe('real')
})

test('readProject lists and titles session files, skipping symlinks', async () => {
  const fs = new MockFs()
  fs.file('/proj/slug/11111111-1111-1111-1111-111111111111.jsonl', JSON.stringify({ type: 'ai-title', aiTitle: 'AI title' }))
  fs.link('/proj/slug/22222222-2222-2222-2222-222222222222.jsonl')

  const entries = await readProject(fs, '/proj/slug', 'slug')

  expect(entries).toHaveLength(1)
  expect(entries[0]!.id).toBe('11111111-1111-1111-1111-111111111111')
  expect(entries[0]!.title).toBe('AI title')
})
