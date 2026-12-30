import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { dirCommands, register } from './register'

type AnyFn = (...args: any[]) => any

/**
 * Invokes `register` with a fake `on` that captures handlers by event name.
 * Lifecycle smoke checks assert that session start stays non-fatal.
 */
function captureHandlers(): Map<string, AnyFn[]> {
  const handlers = new Map<string, AnyFn[]>()
  const on = (event: string, ...rest: any[]) => {
    const handler = rest[rest.length - 1] as AnyFn
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
  }
  ;(register as unknown as (on: (event: string, ...rest: any[]) => void) => void)(on)
  return handlers
}

function makeMock$(opts: { registerThrows?: boolean; invalidateThrows?: boolean } = {}) {
  let registerCalls = 0
  const $ = {
    command: {
      register: async () => {
        registerCalls++
        if (opts.registerThrows) throw new Error('already registered')
      },
    },
    session: {
      info: async () => ({ transcriptPath: '' }),
      id: async () => 'current',
      model: async () => 'm',
      load: async (req: { id: string }) => ({ id: req.id }),
    },
    env: { get: async () => '/home' },
    ui: {
      invalidate: () => {
        if (opts.invalidateThrows) throw new Error('invalidate failed')
      },
      log: () => {},
      toast: () => {},
      open: async () => ({ isPlaced: true }),
      panes: async () => [],
      ask: async () => null,
      resolve: () => ({}),
    },
    clock: { every: () => ({ cancel() {} }) },
    fs: {},
    process: { run: async () => ({}) },
  } as unknown as EngineInterface
  return { $, registerCalls: () => registerCalls }
}

test('registers a command and calls next on session start', async () => {
  const handlers = captureHandlers()
  const start = handlers.get('session.start')
  expect(start?.length).toBe(1)

  const { $, registerCalls } = makeMock$()
  let nextCalled = false
  await start![0]!($, {}, async () => {
    nextCalled = true
  })

  expect(registerCalls()).toBe(1)
  expect(nextCalled).toBe(true)
})

test('session start stays non-fatal when command registration fails', async () => {
  const handlers = captureHandlers()
  const start = handlers.get('session.start')![0]!

  const { $ } = makeMock$({ registerThrows: true })
  let nextCalled = false
  await start($, {}, async () => {
    nextCalled = true
  })

  expect(nextCalled).toBe(true)
})

test('session start stays non-fatal when the refresh notify throws', async () => {
  const handlers = captureHandlers()
  const start = handlers.get('session.start')![0]!

  const { $ } = makeMock$({ invalidateThrows: true })
  let nextCalled = false
  await start($, {}, async () => {
    nextCalled = true
  })

  expect(nextCalled).toBe(true)
})

test('dirCommands uses cmd builtins on Windows and Unix commands elsewhere', () => {
  expect(dirCommands('windows').ensureDir('C:\\a\\b')).toEqual(['cmd', '/d', '/c', 'mkdir', 'C:\\a\\b'])
  expect(dirCommands('windows').moveTree('s', 'd')).toEqual(['cmd', '/d', '/c', 'move', '/y', 's', 'd'])
  expect(dirCommands('windows').removeTree('p')).toEqual(['cmd', '/d', '/c', 'rmdir', '/s', '/q', 'p'])

  expect(dirCommands('macos').ensureDir('/a/b')).toEqual(['mkdir', '-p', '/a/b'])
  expect(dirCommands('linux').moveTree('s', 'd')).toEqual(['mv', 's', 'd'])
  expect(dirCommands('wsl').removeTree('/p')).toEqual(['rm', '-rf', '/p'])
})
