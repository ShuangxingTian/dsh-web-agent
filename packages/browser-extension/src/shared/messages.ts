/**
 * Single source of truth for every chrome.runtime message exchanged between
 * the background service worker and content scripts. Both sides import the
 * MSG constants and the payload/response types from here instead of
 * hard-coding message strings.
 */

import type {
  TabInfo,
  TabStateEvent,
  ToolAbortParams,
  ToolCallParams,
  ToolCallResult,
  ToolsListParams,
  ToolsListResult,
  WebAbortTurnParams,
  WebRunTurnParams,
  WebRunTurnResult,
} from '@dsh-web-agent/protocol'

export const MSG = {
  // content script -> background service worker
  TabRegister: 'content:tab.register',
  TabState: 'content:tab.state',
  ToolsList: 'content:tools.list',
  ToolsCall: 'content:tools.call',
  ToolsAbort: 'content:tools.abort',
  Reconnect: 'content:reconnect',
  // background service worker -> content script
  ConnectionState: 'bg:connection_state',
  BindSession: 'bg:bind_session',
  // Direction B: DSH -> webpage AI turn execution
  WebRunTurn: 'dsh:web.run_turn',
  WebAbortTurn: 'dsh:web.abort_turn',
  WebTurnDone: 'content:web.turn_done',
} as const

export type MsgType = (typeof MSG)[keyof typeof MSG]

/** Response to MSG.TabRegister (tab registration acknowledgement). */
export interface TabRegisterResponse {
  readonly ok: boolean
  readonly tabId?: number
  readonly connected?: boolean
  readonly initialTargetSessionId?: string
}

export type ToolsListResponse =
  | { readonly ok: true; readonly result: ToolsListResult }
  | { readonly ok: false; readonly error: string }

export type ToolsCallResponse =
  | { readonly ok: true; readonly result: ToolCallResult }
  | { readonly ok: false; readonly error: string }

export type ToolsAbortResponse =
  | { readonly ok: true; readonly result?: { readonly aborted: boolean; readonly error?: string } }
  | { readonly ok: false; readonly error: string }

export type ReconnectResponse = { readonly ok: boolean; readonly error?: string }

/** Every message a content script may send to the background worker. */
export type ContentToBgMessage =
  | { readonly type: typeof MSG.TabRegister; readonly payload: Omit<TabInfo, 'tabId' | 'updatedAt'> }
  | { readonly type: typeof MSG.TabState; readonly payload: Omit<TabStateEvent, 'tabId'> }
  | { readonly type: typeof MSG.ToolsList; readonly payload: Omit<ToolsListParams, 'tabId'> }
  | { readonly type: typeof MSG.ToolsCall; readonly payload: Omit<ToolCallParams, 'tabId'> }
  | { readonly type: typeof MSG.ToolsAbort; readonly payload: ToolAbortParams }
  | { readonly type: typeof MSG.Reconnect }
  | { readonly type: typeof MSG.WebTurnDone; readonly payload: { readonly runId: string; readonly result: WebRunTurnResult } }

/** Every message the background worker may send to a content script. */
export type BgToContentMessage =
  | { readonly type: typeof MSG.ConnectionState; readonly connected: boolean }
  | { readonly type: typeof MSG.BindSession; readonly targetSessionId: string }
  | { readonly type: typeof MSG.WebRunTurn; readonly params: WebRunTurnParams }
  | { readonly type: typeof MSG.WebAbortTurn; readonly params: WebAbortTurnParams }
