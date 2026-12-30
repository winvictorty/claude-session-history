import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { detectCapabilities } from './store'
import { canLoadSession, capabilitiesMessage, createSessionAdapter } from './session-adapter'

test('detectCapabilities derives hasLocalTranscript from the transcript path', () => {
  const local = detectCapabilities({
    transcriptPath: '/proj/slug/session.jsonl',
    platform: 'macos',
    isHosted: false,
    isWorkspaceRemote: false,
  })
  expect(local.hasLocalTranscript).toBe(true)
  expect(local.platform).toBe('macos')

  const hosted = detectCapabilities({
    transcriptPath: '',
    platform: 'linux',
    isHosted: true,
    isWorkspaceRemote: false,
  })
  expect(hosted.hasLocalTranscript).toBe(false)
  expect(hosted.isHosted).toBe(true)
})

test('canLoadSession requires a local terminal, non-hosted, non-remote session', () => {
  const local = {
    platform: 'macos',
    isHosted: false,
    isWorkspaceRemote: false,
    hasLocalTranscript: true,
  }
  expect(canLoadSession(local, 'terminal')).toBe(true)

  // A local transcript is not enough off-terminal: session.load is terminal-only.
  expect(canLoadSession(local, 'desktop')).toBe(false)
  expect(canLoadSession(local, 'vscode')).toBe(false)

  expect(
    canLoadSession({ ...local, hasLocalTranscript: false }, 'terminal'),
  ).toBe(false)
  expect(canLoadSession({ ...local, isHosted: true }, 'terminal')).toBe(false)
  expect(canLoadSession({ ...local, isWorkspaceRemote: true }, 'terminal')).toBe(false)
})

test('capabilitiesMessage explains the specific cause, or is undefined when available', () => {
  const local = {
    platform: 'macos',
    isHosted: false,
    isWorkspaceRemote: false,
    hasLocalTranscript: true,
  }
  expect(capabilitiesMessage(local)).toBeUndefined()

  expect(capabilitiesMessage({ ...local, isHosted: true })).toContain('托管')
  expect(capabilitiesMessage({ ...local, isWorkspaceRemote: true })).toContain('远程')
  expect(capabilitiesMessage({ ...local, hasLocalTranscript: false })).toContain('本地记录')
})

test('createSessionAdapter normalizes optional session.info fields', async () => {
  const $ = {
    session: {
      id: async () => 'current',
      info: async () => ({ transcriptPath: '/proj/slug/session.jsonl' }),
      model: async () => 'm',
      load: async (_: { id: string }) => ({ id: _.id }),
    },
    command: { run: async () => ({}) },
  } as unknown as EngineInterface

  const adapter = createSessionAdapter($)
  const info = await adapter.getSessionInfo()

  expect(info.transcriptPath).toBe('/proj/slug/session.jsonl')
  expect(info.platform).toBe('unknown')
  expect(info.isHosted).toBe(false)
  expect(info.isWorkspaceRemote).toBe(false)

  const windows = {
    session: {
      ...($ as unknown as { session: object }).session,
      info: async () => ({
        transcriptPath: 'C:\\Users\\me\\.claude\\projects\\p\\s.jsonl',
        platform: 'windows',
        isHosted: false,
        isWorkspaceRemote: true,
      }),
    },
  } as unknown as EngineInterface
  const info2 = await createSessionAdapter(windows).getSessionInfo()
  expect(info2.platform).toBe('windows')
  expect(info2.isWorkspaceRemote).toBe(true)
})
