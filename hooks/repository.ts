import {
  cleanCwd,
  displayTitle,
  folderOf,
  join,
  scanTranscript,
  type Entry,
  type Found,
  type Meta,
  type Trashed,
} from './domain'

export const HEAD_BYTES = 256 * 1024
export const TAIL_BYTES = 64 * 1024
const SESSION_FILE = /^[0-9a-fA-F-]{36}\.jsonl$/
const TRASH_FILE = /^([0-9a-fA-F-]{36})\.(\d+)\.jsonl$/

export type FsEntry = {
  name: string
  kind: string
  size: number
  mtimeMs: number
  isLink: boolean
}

/**
 * A narrow filesystem surface the repository builds on. The real adapter wraps
 * `$.fs` and, for operations `$.fs` cannot do (moving/removing a directory),
 * `$.process.run`. Tests substitute a mock so no real `mv`/`rm` runs.
 */
export interface FsAdapter {
  list(path: string): Promise<FsEntry[]>
  read(path: string, opts?: { length?: number; offset?: number }): Promise<string>
  exists(path: string): Promise<boolean>
  /** True when the path is itself a symbolic link; false when missing. */
  isSymlink(path: string): Promise<boolean>
  /** Creates the directory (and parents). */
  ensureDir(path: string): Promise<void>
  /**
   * Moves one regular file, creating parent directories. With `noClobber`, the
   * destination is claimed first and the move is skipped (returns false) when a
   * file already stands there.
   */
  move(src: string, dst: string, opts?: { noClobber?: boolean }): Promise<boolean>
  /** Moves a file or a directory tree. */
  moveTree(src: string, dst: string): Promise<void>
  /** Removes a file or a directory tree. */
  removeTree(path: string): Promise<void>
}

export type OperationStatus = 'completed' | 'conflict' | 'partial' | 'failed'
export type OperationResult = { status: OperationStatus; message: string }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readMeta(adapter: FsAdapter, path: string, size: number): Promise<Meta> {
  const found: Found = { custom: '', ai: '', prompt: '', cwd: '' }
  scanTranscript(await adapter.read(path, { length: HEAD_BYTES }), found)
  if (size > HEAD_BYTES) {
    const offset = Math.max(HEAD_BYTES, size - TAIL_BYTES)
    const tail = await adapter.read(path, { offset, length: size - offset })
    // The first line of a tail read is cut mid-row: drop it.
    scanTranscript(tail.slice(tail.indexOf('\n') + 1), found)
  }
  return { title: displayTitle({ title: found.custom || found.ai || found.prompt, cwd: found.cwd }), cwd: cleanCwd(found.cwd) }
}

/** Titles change with the transcript, so its mtime and size are the cache key. */
const metaCache = new Map<string, Meta>()

async function metaOf(adapter: FsAdapter, path: string, size: number, mtimeMs: number): Promise<Meta> {
  const key = `${path}:${size}:${mtimeMs}`
  const cached = metaCache.get(key)
  if (cached !== undefined) return cached
  let meta: Meta = { title: '', cwd: '' }
  try {
    meta = await readMeta(adapter, path, size)
  } catch {}
  metaCache.set(key, meta)
  return meta
}

export async function readProject(adapter: FsAdapter, folder: string, slug: string): Promise<Entry[]> {
  const files = await adapter.list(folder)
  const found: Entry[] = []
  for (const file of files) {
    if (file.kind !== 'file' || file.isLink || !SESSION_FILE.test(file.name)) continue
    const path = join(folder, file.name)
    const meta = await metaOf(adapter, path, file.size, file.mtimeMs)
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

export async function readTrash(adapter: FsAdapter, trashRoot: string): Promise<Trashed[]> {
  const found: Trashed[] = []
  if (trashRoot === '') return found
  let slugs
  try {
    slugs = await adapter.list(trashRoot)
  } catch {
    return found
  }
  for (const dir of slugs) {
    // Reject symlinked slug directories outright: following one would read (and
    // later purge) files outside the recycle bin.
    if (dir.kind !== 'dir' || dir.isLink || dir.name.startsWith('.')) continue
    const folder = join(trashRoot, dir.name)
    let files
    try {
      files = await adapter.list(folder)
    } catch {
      continue
    }
    for (const file of files) {
      if (file.kind !== 'file' || file.isLink) continue
      const match = TRASH_FILE.exec(file.name)
      if (match === null) continue
      const path = join(folder, file.name)
      const meta = await metaOf(adapter, path, file.size, file.mtimeMs)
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

export async function trashEntry(adapter: FsAdapter, entry: Entry, trashRoot: string): Promise<OperationResult> {
  const slugFolder = join(trashRoot, entry.slug)
  if (await adapter.isSymlink(slugFolder)) {
    return { status: 'failed', message: '回收站目录是符号链接，已拒绝操作' }
  }

  const stamp = Date.now()
  const dest = join(slugFolder, `${entry.id}.${stamp}.jsonl`)
  const sidecarSrc = join(folderOf(entry.path), entry.id)
  const sidecarDest = join(slugFolder, `${entry.id}.${stamp}`)

  try {
    await adapter.ensureDir(slugFolder)
    await adapter.move(entry.path, dest)
  } catch (error) {
    return { status: 'failed', message: messageOf(error) }
  }

  // The sidecar is optional and moving it is best-effort: a failure here must
  // not claim the whole delete failed when the transcript already moved.
  if (await adapter.exists(sidecarSrc)) {
    try {
      await adapter.moveTree(sidecarSrc, sidecarDest)
    } catch {
      return { status: 'partial', message: '会话已移到回收站，但附属文件移动失败' }
    }
  }
  return { status: 'completed', message: '已移到回收站' }
}

export async function restoreEntry(
  adapter: FsAdapter,
  item: Trashed,
  projectsRoot: string,
  trashRoot: string,
): Promise<OperationResult> {
  const folder = join(projectsRoot, item.slug)
  const target = join(folder, `${item.id}.jsonl`)

  let moved: boolean
  try {
    moved = await adapter.move(item.path, target, { noClobber: true })
  } catch (error) {
    return { status: 'failed', message: messageOf(error) }
  }
  if (!moved) {
    return { status: 'conflict', message: '同名会话已经存在，未覆盖，恢复已取消' }
  }

  const sidecarSrc = join(trashRoot, item.slug, `${item.id}.${item.deletedAt}`)
  if (await adapter.exists(sidecarSrc)) {
    try {
      await adapter.moveTree(sidecarSrc, join(folder, item.id))
    } catch {
      return { status: 'partial', message: '会话已恢复，但附属文件移动失败' }
    }
  }
  return { status: 'completed', message: '已恢复' }
}

export async function purgeEntry(adapter: FsAdapter, item: Trashed, trashRoot: string): Promise<OperationResult> {
  // Defense in depth: never remove a symlink or anything that resolved outside
  // the recycle bin. `item.path` is built from `readTrash`, which already skips
  // symlinks, but re-check before the destructive call.
  if (await adapter.isSymlink(item.path)) {
    return { status: 'failed', message: '回收站项是符号链接，已拒绝删除' }
  }

  const sidecar = join(trashRoot, item.slug, `${item.id}.${item.deletedAt}`)
  try {
    await adapter.removeTree(item.path)
  } catch (error) {
    return { status: 'failed', message: messageOf(error) }
  }
  if (await adapter.exists(sidecar)) {
    try {
      await adapter.removeTree(sidecar)
    } catch {
      return { status: 'partial', message: '会话已彻底删除，但附属文件删除失败' }
    }
  }
  return { status: 'completed', message: '已彻底删除' }
}
