import type { EngineInterface } from 'claude-code'
import type { SessionAdapter, SessionCapabilities } from './store'

/**
 * Whether the store can drive a session switch in this UI surface. `$.session.load`
 * is terminal-only, and a hosted/remote session has no local transcript to switch
 * into, so only a local terminal session is switchable.
 */
export function canLoadSession(capabilities: SessionCapabilities, surface: string): boolean {
  return (
    surface === 'terminal' &&
    capabilities.hasLocalTranscript &&
    !capabilities.isHosted &&
    !capabilities.isWorkspaceRemote
  )
}

/**
 * Human-readable reason the list/switch is unavailable, or `undefined` when it is
 * available. Ordered so the most specific cause wins.
 */
export function capabilitiesMessage(capabilities: SessionCapabilities): string | undefined {
  if (capabilities.isHosted) return '托管会话没有本地历史记录，无法在此环境管理会话'
  if (capabilities.isWorkspaceRemote) return '远程工作区没有本地历史记录，无法在此环境管理会话'
  if (!capabilities.hasLocalTranscript) return '当前会话没有本地记录文件，无法管理历史会话'
  return undefined
}

/**
 * Binds the store's session seam to the engine. `$.session.info()` reports the
 * optional platform/hosting fields, so they are normalized to non-optional values
 * here (absent → 'unknown' / false) for the pure capability checks.
 */
export function createSessionAdapter($: EngineInterface): SessionAdapter {
  return {
    getSessionId: () => $.session.id(),
    getSessionInfo: async () => {
      const info = await $.session.info()
      return {
        transcriptPath: info.transcriptPath,
        platform: info.platform ?? 'unknown',
        isHosted: info.isHosted ?? false,
        isWorkspaceRemote: info.isWorkspaceRemote ?? false,
      }
    },
    getModel: () => $.session.model(),
    loadSession: id => $.session.load({ id }),
    restoreModel: async model => {
      if (model === '') return
      try {
        if ((await $.session.model()) === model) return
      } catch {
        // The model probe is best-effort; a failure just means we attempt the restore.
      }
      try {
        await $.command.run({ command: 'model', args: model })
      } catch (error) {
        $.ui.toast(
          `会话已切换，但模型没能切回 ${model}：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
  }
}
