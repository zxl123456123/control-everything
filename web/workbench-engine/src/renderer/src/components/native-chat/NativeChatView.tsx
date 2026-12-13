import { NativeChatSessionGate } from './NativeChatSessionGate'
import { NativeChatAgentConversation } from './NativeChatAgentConversation'
import { NativeChatResolvedView } from './NativeChatResolvedView'
import { useNativeChatStatusEntry } from './use-native-chat-status-entry'
import type { NativeChatViewProps } from './native-chat-view-types'
import { NativeChatPaneFileDropSurface } from './NativeChatPaneFileDropSurface'
import { NativeChatFileLinkExistenceProvider } from './use-native-chat-file-link-existence'
import { NativeChatMarkdownImageOwnerProvider } from './native-chat-markdown-image-owner'

export type { NativeChatViewProps } from './native-chat-view-types'

/** Resolves an agent terminal into its native conversation and composer UI. */
export default function NativeChatView(props: NativeChatViewProps): React.JSX.Element {
  return (
    <NativeChatPaneFileDropSurface className="relative flex h-full min-h-0 min-w-0 w-full">
      {props.mode === 'structured' ? (
        <NativeChatAgentConversation key={props.sessionId} {...props} />
      ) : (
        <NativeChatBridgeView {...props} />
      )}
    </NativeChatPaneFileDropSurface>
  )
}

function NativeChatBridgeView({
  terminalTabId,
  isVisible,
  isFocusedGroup,
  paneKey: preferredPaneKey,
  targetPtyId = null,
  launchAgent,
  resolvedAgent,
  ownsTabWideLaunchDraft,
  onSwitchToTerminal,
  readTerminalScreen,
  contextMenuActions
}: Exclude<NativeChatViewProps, { mode: 'structured' }>): React.JSX.Element {
  const { entry: agentStatusEntry, paneKey } = useNativeChatStatusEntry(
    terminalTabId,
    preferredPaneKey
  )
  return (
    <NativeChatSessionGate
      paneKey={paneKey}
      launchAgent={launchAgent}
      resolvedAgent={resolvedAgent}
      agentStatusEntry={agentStatusEntry}
      ptyId={targetPtyId}
    >
      {(resolution) => (
        <NativeChatFileLinkExistenceProvider tabId={terminalTabId}>
          <NativeChatMarkdownImageOwnerProvider
            sessionId={resolution.sessionId}
            tabId={terminalTabId}
            isVisible={isVisible}
          >
            <NativeChatResolvedView
              paneKey={resolution.paneKey}
              agent={resolution.agent}
              sessionId={resolution.sessionId}
              transcriptPath={resolution.transcriptPath}
              isVisible={isVisible}
              isFocusedGroup={isFocusedGroup}
              targetPtyId={targetPtyId}
              terminalTabId={terminalTabId}
              ownsTabWideLaunchDraft={ownsTabWideLaunchDraft}
              onSwitchToTerminal={onSwitchToTerminal}
              readTerminalScreen={readTerminalScreen}
              contextMenuActions={contextMenuActions}
            />
          </NativeChatMarkdownImageOwnerProvider>
        </NativeChatFileLinkExistenceProvider>
      )}
    </NativeChatSessionGate>
  )
}
