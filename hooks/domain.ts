export type Entry = {
  id: string
  title: string
  mtimeMs: number
  slug: string
  path: string
}

export type Trashed = {
  id: string
  title: string
  slug: string
  cwd: string
  path: string
  deletedAt: number
}

export type Meta = { title: string; cwd: string }
export type View = 'list' | 'trash'
export type Found = { custom: string; ai: string; prompt: string; cwd: string }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function separatorOf(path: string): string {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/'
}

export function folderOf(path: string): string {
  const separator = separatorOf(path)
  const at = path.lastIndexOf(separator)
  return at <= 0 ? path : path.slice(0, at)
}

export function baseOf(path: string): string {
  const separator = separatorOf(path)
  const at = path.lastIndexOf(separator)
  return at < 0 ? path : path.slice(at + 1)
}

export function join(first: string, ...rest: string[]): string {
  const separator = separatorOf(first)
  return [first.replace(/[\\/]$/, ''), ...rest].join(separator)
}

export function userText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  if (content.some(block => isRecord(block) && block.type === 'tool_result')) return undefined
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return undefined
}

function stripControls(value: string): string {
  // OSC sequences must be removed before the generic C0 pass, including BEL/ST terminated forms.
  const withoutOsc = value.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
  const withoutAnsi = withoutOsc.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  return withoutAnsi.replace(/[\u0000-\u001f\u007f]/g, '')
}

function maskSecrets(value: string): string {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[redacted]')
    .replace(/\b(?:sk|pk)[_-](?:live|test)[_-][A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\{\{[^{}\s]{8,}\}\}/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, 'Bearer [redacted]')
}

export function cleanTitle(value: string): string {
  return maskSecrets(stripControls(value)).replace(/\s+/g, ' ').trim()
}

/** Scans transcript lines; the last custom/ai title wins, the first prompt wins. */
export function scanTranscript(text: string, found: Found): void {
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row)) continue
    if (found.cwd === '' && typeof row.cwd === 'string') found.cwd = row.cwd
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      const value = cleanTitle(row.customTitle)
      if (value !== '') found.custom = value
      continue
    }
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') {
      const value = cleanTitle(row.aiTitle)
      if (value !== '') found.ai = value
      continue
    }
    if (found.prompt !== '') continue
    if (row.type !== 'user' || row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true) continue
    const message = row.message
    if (!isRecord(message) || message.role !== 'user') continue
    const textValue = userText(message.content)
    if (textValue === undefined) continue
    const value = cleanTitle(textValue)
    if (value === '' || value.startsWith('<')) continue
    found.prompt = value
  }
}

export function truncateCodePoints(value: string, max: number): string {
  if (max <= 0) return ''
  return Array.from(value).slice(0, max).join('')
}

export function displayTitle(meta: Meta): string {
  return truncateCodePoints(cleanTitle(meta.title), 160)
}
