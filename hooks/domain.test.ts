import { expect, test } from 'claude-code/testing'

import {
  baseOf,
  cleanCwd,
  cleanTitle,
  displayTitle,
  folderOf,
  join,
  scanTranscript,
  separatorOf,
  truncateCodePoints,
  userText,
  type Found,
} from './domain'

test('handles unix and windows paths without changing separators', () => {
    expect(separatorOf('/tmp/project/session.jsonl')).toBe('/')
    expect(separatorOf('C:\\project\\session.jsonl')).toBe('\\')
    expect(folderOf('/tmp/project/session.jsonl')).toBe('/tmp/project')
    expect(folderOf('C:\\project\\session.jsonl')).toBe('C:\\project')
    expect(folderOf('C:\\')).toBe('C:\\')
    expect(folderOf('C:\\session.jsonl')).toBe('C:\\')
    expect(baseOf('/tmp/project/session.jsonl')).toBe('session.jsonl')
    expect(baseOf('C:\\project\\session.jsonl')).toBe('session.jsonl')
    expect(join('/tmp/project/', 'nested', 'file')).toBe('/tmp/project/nested/file')
    expect(join('C:\\project\\', 'nested', 'file')).toBe('C:\\project\\nested\\file')
  })

  test('uses custom title, then AI title, then first user prompt', () => {
    const found: Found = { custom: '', ai: '', prompt: '', cwd: '' }
    scanTranscript([
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'first prompt' } }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI title' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Custom title' }),
    ].join('\n'), found)

    expect(displayTitle({ title: found.custom || found.ai || found.prompt, cwd: found.cwd })).toBe('Custom title')

    const aiOnly: Found = { custom: '', ai: '', prompt: '', cwd: '' }
    scanTranscript(JSON.stringify({ type: 'ai-title', aiTitle: 'AI fallback' }), aiOnly)
    expect(displayTitle({ title: aiOnly.custom || aiOnly.ai || aiOnly.prompt, cwd: aiOnly.cwd })).toBe('AI fallback')

    const promptOnly: Found = { custom: '', ai: '', prompt: '', cwd: '' }
    scanTranscript(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Prompt fallback' } }), promptOnly)
    expect(displayTitle({ title: promptOnly.custom || promptOnly.ai || promptOnly.prompt, cwd: promptOnly.cwd })).toBe('Prompt fallback')
  })

  test('filters tool results and non-user transcript rows', () => {
    const found: Found = { custom: '', ai: '', prompt: '', cwd: '' }
    scanTranscript([
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'secret output' }] } }),
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta prompt' } }),
      JSON.stringify({ type: 'user', message: { role: 'assistant', content: 'assistant text' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'real prompt' }] } }),
    ].join('\n'), found)

    expect(found.prompt).toBe('real prompt')
    expect(userText([{ type: 'tool_result', content: 'ignored' }, { type: 'text', text: 'also ignored' }])).toBeUndefined()
    expect(userText([{ type: 'text', text: 'kept' }])).toBe('kept')
  })

  test('removes terminal controls and masks secret-shaped titles', () => {
    const unsafe = 'show\x00 this\x1b]0;evil title\x07\x1b[31m\u0007 now\x7f sk-test_1234567890abcdef1234567890'
    const c1Controls = 'before\u009d0;osc title\u009c after'

    const title = cleanTitle(unsafe)
    const c1Title = cleanTitle(c1Controls)

    expect(title).not.toContain('\x00')
    expect(title).not.toContain('\x1b')
    expect(title).not.toContain('\x7f')
    expect(title).not.toContain('sk-test_1234567890abcdef1234567890')
    expect(title).toContain('[redacted]')
    expect(c1Title).toBe('before after')
  })

  test('masks common provider and repository token shapes', () => {
    const title = cleanTitle('use sk-proj-abcdefghijklmnop and ghp_abcdefghijklmnopqrst')

    expect(title).not.toContain('sk-proj-abcdefghijklmnop')
    expect(title).not.toContain('ghp_abcdefghijklmnopqrst')
    expect(title).toBe('use [redacted] and [redacted]')
  })

  test('truncates by Unicode code point and displayTitle caps sanitized metadata', () => {
    expect(truncateCodePoints('A😀BC', 3)).toBe('A😀B')
    expect(truncateCodePoints('A😀BC', 0)).toBe('')
    expect(truncateCodePoints('A😀BC', 99)).toBe('A😀BC')
    expect(displayTitle({ title: '😀'.repeat(161), cwd: '' })).toBe('😀'.repeat(160))
  })

  test('cleanCwd strips controls and secrets but keeps path whitespace', () => {
    const cwd = '/work/my project\x1b]8;;http://evil\x07\x1b\\sk-ant-api03_secretkey'
    const cleaned = cleanCwd(cwd)

    expect(cleaned).not.toContain('\x1b')
    expect(cleaned).not.toContain('secretkey')
    expect(cleaned).toContain('/work/my project')
  })

  test('scans cwd, skips empty and markup prompts, and keeps the first prompt', () => {
    const found: Found = { custom: '', ai: '', prompt: '', cwd: '' }
    scanTranscript([
      '{not json}',
      JSON.stringify({ cwd: '/work/project' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '   ' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '<system-reminder>ignore</system-reminder>' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: ' first prompt  ' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'second prompt' } }),
      JSON.stringify({ type: 'custom-title', customTitle: '  custom  ' }),
      JSON.stringify({ type: 'custom-title', customTitle: ' latest custom ' }),
    ].join('\n'), found)

    expect(found.cwd).toBe('/work/project')
    expect(found.prompt).toBe('first prompt')
    expect(found.custom).toBe('latest custom')
  })
