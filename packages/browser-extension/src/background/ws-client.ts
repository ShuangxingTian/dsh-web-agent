/**
 * WebSocket client for the local DSH gateway: connection + handshake/auth,
 * heartbeat, exponential-backoff reconnect, and request/response tracking.
 * Transport-agnostic by dependency injection (config store, client-id
 * provider, WebSocket constructor, timers) so the whole state machine is
 * unit-testable under plain Node without a browser.
 */

import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  isWsFrame,
  type HandshakeResult,
  type ProtocolError,
  type WsFrame,
  type WsRequestFrame,
} from '@dsh-web-agent/protocol'

export interface StoredGatewayConfig {
  readonly url: string
  readonly token: string
  readonly sessionToken?: string
}

/** Persistence for the gateway pairing config (chrome.storage in the SW). */
export interface GatewayConfigStore {
  load(): Promise<StoredGatewayConfig | null>
  save(config: StoredGatewayConfig): Promise<void> | void
}

/** Minimal structural WebSocket surface used by the client. */
interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: never) => void): void
}

type WebSocketCtor = new (url: string) => WebSocketLike

type TimerHandle = unknown

type WsIncomingRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown> | unknown

interface WsClientOptions {
  readonly store: GatewayConfigStore
  readonly clientId: string | (() => Promise<string>)
  readonly webSocketCtor?: WebSocketCtor
  readonly extensionVersion?: string
  /** First reconnect delay; doubles on each consecutive failure. */
  readonly reconnectBaseMs?: number
  /** Reconnect delay cap. */
  readonly reconnectMaxMs?: number
  /** Handshake request timeout; expiry drives the reconnect path (default 10000). */
  readonly handshakeTimeoutMs?: number
  /** Notified on authenticated-state transitions (true after handshake). */
  readonly onStateChange?: (connected: boolean) => void
  /** Awaited right after a successful handshake (e.g. tab re-sync). */
  readonly onAuthenticated?: () => Promise<void> | void
  readonly setTimeoutFn?: (fn: () => void, ms: number) => TimerHandle
  readonly clearTimeoutFn?: (handle: TimerHandle) => void
  readonly setIntervalFn?: (fn: () => void, ms: number) => TimerHandle
  readonly clearIntervalFn?: (handle: TimerHandle) => void
}

/** RPC failure carrying the wire error code (message keeps `CODE: text`). */
export class WsRpcError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WsRpcError'
    this.code = code
  }
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer?: TimerHandle
}

const WS_OPEN = 1
const DEFAULT_RECONNECT_BASE_MS = 1000
const DEFAULT_RECONNECT_MAX_MS = 30_000

export class WsClient {
  private socket: WebSocketLike | null = null
  private heartbeatTimer: TimerHandle | null = null
  private reconnectTimer: TimerHandle | null = null
  private connectPromise: Promise<boolean> | null = null
  private authenticatedFlag = false
  private connectGeneration = 0
  private reconnectAttempt = 0
  private rpcSeq = 0
  private readonly pending = new Map<string, PendingRpc>()
  private requestHandler: WsIncomingRequestHandler | null = null

  private readonly store: GatewayConfigStore
  private readonly clientIdOption: WsClientOptions['clientId']
  private readonly webSocketCtor: WebSocketCtor
  private readonly extensionVersion: string
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly handshakeTimeoutMs: number
  private readonly onStateChange?: (connected: boolean) => void
  private readonly onAuthenticated?: () => Promise<void> | void
  private readonly setTimeoutFn: (fn: () => void, ms: number) => TimerHandle
  private readonly clearTimeoutFn: (handle: TimerHandle) => void
  private readonly setIntervalFn: (fn: () => void, ms: number) => TimerHandle
  private readonly clearIntervalFn: (handle: TimerHandle) => void

  constructor(options: WsClientOptions) {
    this.store = options.store
    this.clientIdOption = options.clientId
    this.webSocketCtor =
      options.webSocketCtor ??
      ((globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket)
    this.extensionVersion = options.extensionVersion ?? '0.2.0'
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
    this.onStateChange = options.onStateChange
    this.onAuthenticated = options.onAuthenticated
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    this.setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
    this.clearIntervalFn = options.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>))
  }

  /** True once a handshake has completed on the current socket. */
  get authenticated(): boolean {
    return this.authenticatedFlag
  }

  /** True only while an authenticated socket is open. */
  get connected(): boolean {
    return this.authenticatedFlag && this.socket?.readyState === WS_OPEN
  }

  /** Register the handler for gateway-initiated requests (tab.open/tab.focus). */
  onRequest(handler: WsIncomingRequestHandler): void {
    this.requestHandler = handler
  }

  /** Connect (deduplicated); resolves true once authenticated. */
  connect(): Promise<boolean> {
    if (this.socket && this.socket.readyState === WS_OPEN && this.authenticatedFlag) {
      return Promise.resolve(true)
    }
    if (this.connectPromise) return this.connectPromise
    let tracked: Promise<boolean>
    tracked = this.doConnect().finally(() => {
      // Identity guard: a superseded attempt must not clear the newer one.
      if (this.connectPromise === tracked) this.connectPromise = null
    })
    this.connectPromise = tracked
    return tracked
  }

  /** Tear down the current socket (neutralising its close handler) and reconnect. */
  async reconnectNow(): Promise<boolean> {
    this.clearReconnectTimer()
    this.stopHeartbeat()
    const oldSocket = this.socket
    this.socket = null
    this.authenticatedFlag = false
    this.connectPromise = null
    this.rejectAllPending(new Error('WebSocket closed'))
    if (oldSocket) {
      try {
        oldSocket.close()
      } catch {
        // ignore
      }
    }
    this.emitState(false)
    return this.connect()
  }

  /** Stop heartbeat/reconnect machinery and close the socket for good. */
  close(): void {
    // Invalidate any in-flight doConnect so its post-await steps bail out
    // instead of resurrecting the connection after close().
    this.connectGeneration += 1
    this.clearReconnectTimer()
    this.stopHeartbeat()
    const oldSocket = this.socket
    this.socket = null
    this.authenticatedFlag = false
    this.connectPromise = null
    this.rejectAllPending(new Error('WebSocket closed'))
    this.emitState(false)
    if (oldSocket) {
      try {
        oldSocket.close()
      } catch {
        // ignore
      }
    }
  }

  /** Send a request and await its correlated response. timeoutMs 0 = wait forever. */
  request<TResult = unknown, TParams = unknown>(
    method: string,
    params?: TParams,
    options?: {
      readonly timeoutMs?: number
      /** Best-effort frame sent immediately when this request times out. */
      readonly abortOnTimeout?: { readonly method: string; readonly params: unknown }
    },
  ): Promise<TResult> {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error('WebSocket not connected to DSH gateway'))
    }
    const id = 'bg-' + String(++this.rpcSeq)
    const frame: WsRequestFrame<TParams> = { kind: 'req', id, method, params }
    const timeoutMs = options?.timeoutMs ?? 0
    return new Promise<TResult>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? this.setTimeoutFn(() => {
              this.pending.delete(id)
              // Dispose the underlying run instead of orphaning it: e.g. a
              // tools.call that hits the 420s background timeout must abort
              // gateway-side (tools.abort) so the plugin cancels the tool.
              if (options?.abortOnTimeout) {
                this.sendFrame({
                  kind: 'req',
                  id: 'bg-' + String(++this.rpcSeq),
                  method: options.abortOnTimeout.method,
                  params: options.abortOnTimeout.params,
                })
              }
              reject(new WsRpcError('TIMEOUT', 'Request timeout: ' + method))
            }, timeoutMs)
          : undefined
      this.pending.set(id, {
        resolve: (value) => {
          if (timer !== undefined) this.clearTimeoutFn(timer)
          resolve(value as TResult)
        },
        reject: (err) => {
          if (timer !== undefined) this.clearTimeoutFn(timer)
          reject(err)
        },
        ...(timer !== undefined ? { timer } : {}),
      })
      this.sendFrame(frame)
    })
  }

  /** Send a fire-and-forget event frame (e.g. tab.state). */
  notify(topic: string, payload: unknown): void {
    this.sendFrame({ kind: 'event', topic, payload })
  }

  private emitState(connected: boolean): void {
    try {
      this.onStateChange?.(connected)
    } catch {
      // listener errors must not break the transport
    }
  }

  private sendFrame(frame: WsFrame): void {
    if (this.socket && this.socket.readyState === WS_OPEN) {
      this.socket.send(JSON.stringify(frame))
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [reqId, entry] of this.pending) {
      entry.reject(err)
      this.pending.delete(reqId)
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private nextReconnectDelay(): number {
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** this.reconnectAttempt,
    )
    this.reconnectAttempt += 1
    return delay
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return
    const delay = this.nextReconnectDelay()
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      this.clearIntervalFn(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat()
    const every = intervalMs > 0 ? intervalMs : DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimer = this.setIntervalFn(() => {
      if (this.authenticatedFlag && this.socket?.readyState === WS_OPEN) {
        // Bounded ping: a hung/half-open socket times out here instead of
        // accumulating forever-pending entries; closing drives reconnect.
        void this.request('ping', undefined, { timeoutMs: every }).catch(() => {
          try {
            this.socket?.close()
          } catch {
            // ignore
          }
        })
      }
    }, every)
  }

  private handleMessage(ws: WebSocketLike, event: unknown): void {
    if (this.socket !== ws) return
    let frame: unknown
    try {
      frame = JSON.parse(String((event as { data?: unknown }).data))
    } catch {
      return
    }
    if (!isWsFrame(frame)) return
    if (frame.kind === 'res') {
      const entry = this.pending.get(frame.id)
      if (!entry) return
      this.pending.delete(frame.id)
      if (frame.ok) entry.resolve(frame.result)
      else entry.reject(new WsRpcError(frame.error.code, frame.error.code + ': ' + frame.error.message))
      return
    }
    if (frame.kind === 'req') {
      void this.dispatchRequest(frame)
    }
  }

  private async dispatchRequest(frame: WsRequestFrame): Promise<void> {
    const handler = this.requestHandler
    if (!handler) {
      this.sendFrame({
        kind: 'res',
        id: frame.id,
        ok: false,
        error: { code: 'UNKNOWN_METHOD', message: 'Unknown extension method: ' + frame.method },
      })
      return
    }
    try {
      const result = await handler(frame.method, frame.params)
      this.sendFrame({ kind: 'res', id: frame.id, ok: true, result })
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      const message = (err as { message?: unknown } | null)?.message
      if (typeof code === 'string' && typeof message === 'string') {
        this.sendFrame({ kind: 'res', id: frame.id, ok: false, error: { code: code as ProtocolError['code'], message } })
      } else {
        this.sendFrame({
          kind: 'res',
          id: frame.id,
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        })
      }
    }
  }

  private async doConnect(): Promise<boolean> {
    const generation = ++this.connectGeneration
    const clientId =
      typeof this.clientIdOption === 'string' ? this.clientIdOption : await this.clientIdOption()
    const config = await this.store.load().catch(() => null)
    // close()/a newer attempt bumped the generation while we awaited: bail.
    if (generation !== this.connectGeneration) return false
    if (!config) return false

    this.clearReconnectTimer()

    const ws = new this.webSocketCtor(config.url)
    this.socket = ws
    this.authenticatedFlag = false

    return await new Promise<boolean>((resolveConnect) => {
      let settled = false
      const settle = (ok: boolean): void => {
        if (settled) return
        settled = true
        resolveConnect(ok)
      }

      ws.addEventListener('open', async () => {
        if (this.socket !== ws) {
          try { ws.close() } catch { /* ignore */ }
          settle(false)
          return
        }
        try {
          const res = await this.request<HandshakeResult>(
            'handshake',
            {
              token: config.token,
              ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
              extensionVersion: this.extensionVersion,
              clientId,
            },
            { timeoutMs: this.handshakeTimeoutMs },
          )
          if (this.socket !== ws) {
            settle(false)
            return
          }
          this.authenticatedFlag = true
          this.reconnectAttempt = 0
          this.emitState(true)
          this.startHeartbeat(res.heartbeatIntervalMs)
          // Persist the issued session token so a later reconnect can bypass
          // the one-time pairing token.
          await Promise.resolve(
            this.store.save({ url: config.url, token: config.token, sessionToken: res.sessionToken }),
          ).catch(() => undefined)
          await this.onAuthenticated?.()
          settle(true)
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code
          const msg = err instanceof Error ? err.message : String(err)
          const unauthorized = code === 'UNAUTHORIZED' || msg.includes('UNAUTHORIZED')
          if (unauthorized) {
            // Clear expired sessionToken so we do not loop forever against a restarted DSH.
            await Promise.resolve(this.store.save({ url: config.url, token: config.token })).catch(
              () => undefined,
            )
          }
          try {
            ws.close(unauthorized ? 4001 : 1000)
          } catch {
            // ignore
          }
          settle(false)
        }
      })

      ws.addEventListener('message', ((event: unknown) => {
        this.handleMessage(ws, event)
      }) as never)

      ws.addEventListener('close', ((_ev: unknown) => {
        settle(false)
        // Ignore stale sockets that have already been replaced by a newer handshake.
        if (this.socket !== ws) return
        this.authenticatedFlag = false
        this.socket = null
        this.stopHeartbeat()
        this.rejectAllPending(new Error('WebSocket closed'))
        this.emitState(false)
        // Always schedule the backoff reconnect. After a 4001 the expired
        // sessionToken has already been cleared, so retrying with the
        // pairing token (or the next alarm) can recover without manual help.
        this.scheduleReconnect()
      }) as never)
    })
  }
}
