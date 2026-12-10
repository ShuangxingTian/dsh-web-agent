import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  PROTOCOL_VERSION,
  isWsFrame,
  type HandshakeParams,
  type HandshakeResult,
  type ProtocolError,
  type WsEventFrame,
  type WsFrame,
  type WsRequestFrame,
  type WsResponseFrame,
} from '@dsh-web-agent/protocol'

export interface GatewayOptions {
  readonly host?: string
  readonly port?: number
  readonly allowedOrigins?: readonly string[]
  readonly requestTimeoutMs?: number
  /** Lifetime of an issued session token (sliding on each successful reconnect; default 24h). */
  readonly sessionTtlMs?: number
}

export type RpcHandler<TParams = unknown, TResult = unknown> = (
  params: TParams,
  clientId: string,
) => Promise<TResult> | TResult

export type EventListener<TPayload = unknown> = (
  payload: TPayload,
  clientId: string,
) => void

interface PendingRequest {
  readonly clientId: string
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: NodeJS.Timeout
}

interface IssuedSession {
  readonly token: string
  expiresAt: number
}

interface ClientSession {
  readonly clientId: string
  readonly socket: WebSocket
  readonly sessionToken: string
}

export type HttpApiHandler = (
  req: IncomingMessage,
  res: import('node:http').ServerResponse,
  url: URL,
) => Promise<boolean> | boolean

export class LocalWsGateway {
  private readonly host: string
  private readonly requestedPort: number
  private readonly allowedOrigins?: readonly string[]
  private readonly requestTimeoutMs: number

  private httpServer: HttpServer | null = null
  private server: WebSocketServer | null = null
  private startPromise: Promise<{ host: string; port: number; token: string }> | null = null
  private boundPort: number | null = null
  private httpApiHandler: HttpApiHandler | null = null
  /** Outstanding one-time pairing tokens -> expiry epoch ms. Several may be valid until consumed. */
  private readonly handshakeTokens = new Map<string, number>()
  /** Issued session tokens retained across disconnects so a known client may reconnect without the pairing token. */
  private readonly issuedSessions = new Map<string, IssuedSession>()
  private readonly sessionTtlMs: number
  private readonly disconnectListeners = new Set<(clientId: string) => void>()
  private readonly clients = new Map<string, ClientSession>()
  private readonly handlers = new Map<string, RpcHandler>()
  private readonly eventListeners = new Map<string, Set<EventListener>>()
  private readonly pending = new Map<string, PendingRequest>()

  constructor(options: GatewayOptions = {}) {
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.allowedOrigins = options.allowedOrigins
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.sessionTtlMs = Math.max(1, options.sessionTtlMs ?? 24 * 60 * 60 * 1000)
  }

  private pruneIssuedSessions(): void {
    const now = Date.now()
    for (const [clientId, session] of this.issuedSessions) {
      if (session.expiresAt <= now) this.issuedSessions.delete(clientId)
    }
  }

  /** Reject every in-flight RPC owned by one client (socket gone: answers can never arrive). */
  private rejectPendingForClient(clientId: string, message: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.clientId !== clientId) continue
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new Error(message))
    }
  }

  get token(): string {
    this.pruneHandshakeTokens()
    const existing = this.handshakeTokens.keys().next().value as string | undefined
    return existing ?? this.mintHandshakeToken()
  }

  /** Issue a fresh one-time pairing token valid for ttlMs. */
  mintHandshakeToken(ttlMs = 600_000): string {
    this.pruneHandshakeTokens()
    const token = randomBytes(24).toString('base64url')
    this.handshakeTokens.set(token, Date.now() + ttlMs)
    return token
  }

  private pruneHandshakeTokens(): void {
    const now = Date.now()
    for (const [token, expiresAt] of this.handshakeTokens) {
      if (expiresAt <= now) this.handshakeTokens.delete(token)
    }
  }

  get address(): { host: string; port: number } | null {
    if (this.boundPort === null) return null
    return { host: this.host, port: this.boundPort }
  }

  get connectedClients(): readonly string[] {
    return Array.from(this.clients.keys())
  }

  handle<TParams = unknown, TResult = unknown>(
    method: string,
    handler: RpcHandler<TParams, TResult>,
  ): () => void {
    this.handlers.set(method, handler as RpcHandler)
    return () => {
      if (this.handlers.get(method) === handler) {
        this.handlers.delete(method)
      }
    }
  }

  onEvent<TPayload = unknown>(
    topic: string,
    listener: EventListener<TPayload>,
  ): () => void {
    let set = this.eventListeners.get(topic)
    if (!set) {
      set = new Set()
      this.eventListeners.set(topic, set)
    }
    const typed = listener as EventListener
    set.add(typed)
    return () => set.delete(typed)
  }

  /** Register a callback fired after an authenticated client's socket closes and its session is removed. */
  onDisconnect(listener: (clientId: string) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => {
      this.disconnectListeners.delete(listener)
    }
  }

  /** Register a local HTTP API handler for /api/* routes (e.g. DSH right-sidebar UI). */
  setHttpApiHandler(handler: HttpApiHandler | null): void {
    this.httpApiHandler = handler
  }

  start(): Promise<{ host: string; port: number; token: string }> {
    if (this.startPromise) return this.startPromise

    this.startPromise = (async () => {
      const httpServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', `http://${this.host}`)
        if (req.method === 'GET' && url.pathname === '/dsh-handshake') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(
            '<!doctype html><html><head><meta charset="utf-8"><title>DSH Web Agent</title></head>' +
              '<body style="font-family:system-ui,sans-serif;padding:32px;background:#111;color:#eee">' +
              '<h2>DSH Web Agent Bridge</h2>' +
              '<p>正在配对浏览器扩展与本地 DeepSeek Harness 网关…</p>' +
              '<div id="dsh-hint" style="display:none;margin-top:16px;padding:12px 14px;border-radius:10px;background:#3a1d1d;border:1px solid #f85149;color:#ffd7d5;line-height:1.5">' +
              '扩展未接管握手。请打开 <b>edge://extensions</b> 确认 “DSH Web Agent Bridge” 已启用并点击刷新，然后重新刷新本页。' +
              '</div>' +
              '<script>setTimeout(function(){var el=document.getElementById("dsh-hint");if(el)el.style.display="block";},3000);</script>' +
              '</body></html>',
          )
          return
        }
        if (this.httpApiHandler && url.pathname.startsWith('/api/')) {
          const origin = req.headers.origin
          const allowed =
            !origin ||
            origin === 'null' ||
            origin.startsWith('http://127.0.0.1:') ||
            origin.startsWith('http://localhost:') ||
            origin.startsWith('dsh-app://') ||
            origin.startsWith('app://') ||
            origin.startsWith('file://') ||
            origin.startsWith('chrome-extension://')
          if (!allowed) {
            res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: 'Forbidden origin' }))
            return
          }
          res.setHeader('access-control-allow-origin', origin ?? '*')
          res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
          res.setHeader('access-control-allow-headers', 'content-type')
          res.setHeader('cache-control', 'no-store')
          if (req.method === 'OPTIONS') {
            res.writeHead(204)
            res.end()
            return
          }
          void Promise.resolve(this.httpApiHandler(req, res, url))
            .then((handled) => {
              if (!handled && !res.writableEnded) {
                res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ error: 'Not Found' }))
              }
            })
            .catch((err) => {
              if (!res.writableEnded) {
                res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
              }
            })
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Not Found')
      })

      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          httpServer.removeListener('error', onError)
          resolve()
        }
        const onError = (err: NodeJS.ErrnoException) => {
          // A requested fixed port may already be taken (e.g. by the host
          // process). Fall back to an ephemeral port rather than failing to
          // load the plugin entirely.
          if (err.code === 'EADDRINUSE' && this.requestedPort !== 0) {
            console.warn(
              `[dsh-web-agent] port ${this.requestedPort} in use; falling back to an ephemeral port`,
            )
            httpServer.removeListener('error', onError)
            httpServer.once('listening', () => resolve())
            httpServer.once('error', reject)
            httpServer.listen(0, this.host)
            return
          }
          reject(err)
        }
        httpServer.once('listening', onListening)
        httpServer.on('error', onError)
        httpServer.listen(this.requestedPort, this.host)
      })

      const addr = httpServer.address()
      if (!addr || typeof addr === 'string') {
        httpServer.close()
        throw new Error('Failed to resolve bound HTTP/WebSocket address')
      }

      const wss = new WebSocketServer({
        server: httpServer,
        maxPayload: 32 * 1024 * 1024,
        verifyClient: ({ req }: { req: IncomingMessage }) => this.isOriginAllowed(req),
      })

      this.httpServer = httpServer
      this.server = wss
      this.boundPort = addr.port
      wss.on('connection', (socket) => this.attachSocket(socket))

      return { host: this.host, port: this.boundPort, token: this.token }
    })().catch((err) => {
      this.startPromise = null
      throw err
    })

    return this.startPromise
  }

  async stop(): Promise<void> {
    // Settle an in-flight start() first: its server fields are assigned only
    // after the listen await, so tearing down before that would leak a
    // zombie server that binds after stop() has resolved.
    const starting = this.startPromise
    if (starting) {
      try {
        await starting
      } catch {
        // startup failed; nothing to tear down for it
      }
    }
    this.startPromise = null
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer)
      req.reject(new Error('Gateway stopped'))
      this.pending.delete(id)
    }
    for (const client of this.clients.values()) {
      client.socket.terminate()
    }
    this.clients.clear()

    if (this.server) {
      const wss = this.server
      this.server = null
      for (const sock of wss.clients) {
        sock.terminate()
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
    if (this.httpServer) {
      const srv = this.httpServer
      this.httpServer = null
      this.boundPort = null
      // Ensure upgraded/keep-alive sockets cannot keep the server (and the
      // process) alive after stop().
      srv.closeAllConnections?.()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }

  /**
   * Send a typed RPC request to a connected browser extension client.
   */
  request<TParams = unknown, TResult = unknown>(
    method: string,
    params?: TParams,
    options?: { clientId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TResult> {
    const client = options?.clientId
      ? this.clients.get(options.clientId)
      : this.clients.values().next().value
    if (!client || client.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('No connected browser extension client'))
    }

    const id = randomUUID()
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs
    const frame: WsRequestFrame<TParams> = { kind: 'req', id, method, params }

    return new Promise<TResult>((resolve, reject) => {
      const cleanupAbort = () => {
        options?.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(id)
        reject(new Error(`RPC "${method}" aborted`))
      }

      const timer = setTimeout(() => {
        this.pending.delete(id)
        cleanupAbort()
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      if (options?.signal) {
        if (options.signal.aborted) {
          clearTimeout(timer)
          reject(new Error(`RPC "${method}" aborted`))
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      this.pending.set(id, {
        clientId: client.clientId,
        resolve: (value) => {
          cleanupAbort()
          resolve(value as TResult)
        },
        reject: (err) => {
          cleanupAbort()
          reject(err)
        },
        timer,
      })

      this.sendFrame(client.socket, frame)
    })
  }

  emit<TPayload = unknown>(topic: string, payload: TPayload, clientId?: string): void {
    const frame: WsEventFrame<TPayload> = { kind: 'event', topic, payload }
    if (clientId) {
      const client = this.clients.get(clientId)
      if (client?.socket.readyState === WebSocket.OPEN) {
        this.sendFrame(client.socket, frame)
      }
      return
    }
    for (const client of this.clients.values()) {
      if (client.socket.readyState === WebSocket.OPEN) {
        this.sendFrame(client.socket, frame)
      }
    }
  }

  private isOriginAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin
    // Reject connections without an Origin header: non-browser local processes
    // must not be able to drive the tool gateway just by guessing the token.
    if (!origin) return false
    if (this.allowedOrigins && this.allowedOrigins.length > 0) {
      return this.allowedOrigins.includes(origin)
    }
    return (
      origin.startsWith('chrome-extension://') ||
      origin.startsWith('moz-extension://') ||
      origin.startsWith('http://127.0.0.1:') ||
      origin.startsWith('http://localhost:')
    )
  }

  private attachSocket(socket: WebSocket): void {
    let authenticatedClient: ClientSession | null = null

    socket.on('message', (raw) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch {
        this.sendError(socket, '', { code: 'INVALID_FRAME', message: 'Malformed JSON' })
        return
      }

      if (!isWsFrame(parsed)) {
        this.sendError(socket, '', { code: 'INVALID_FRAME', message: 'Invalid WS frame shape' })
        return
      }

      if (!authenticatedClient) {
        if (parsed.kind !== 'req' || parsed.method !== 'handshake') {
          this.sendError(socket, parsed.kind === 'req' ? parsed.id : '', {
            code: 'UNAUTHORIZED',
            message: 'Handshake required before other messages',
          })
          socket.close(4001, 'Unauthorized')
          return
        }
        const params = parsed.params as Partial<HandshakeParams> | undefined
        const clientId = params?.clientId
        const rejectHandshake = (message: string): void => {
          this.sendError(socket, parsed.kind === 'req' ? parsed.id : '', {
            code: 'UNAUTHORIZED',
            message,
          })
          socket.close(4001, 'Unauthorized')
        }

        if (!params || !clientId) {
          rejectHandshake('Invalid handshake params: clientId required')
          return
        }

        let sessionToken: string
        if (params.sessionToken) {
          // Reconnect path: a known client presents its previously issued
          // session token instead of the one-time pairing token.
          this.pruneIssuedSessions()
          const issued = this.issuedSessions.get(clientId)
          if (!issued || issued.token !== params.sessionToken) {
            rejectHandshake('Invalid or expired sessionToken for clientId')
            return
          }
          issued.expiresAt = Date.now() + this.sessionTtlMs
          sessionToken = issued.token
        } else if (params.token) {
          // First pairing: accept any outstanding unused, unexpired token, then consume it.
          this.pruneHandshakeTokens()
          const expiresAt = this.handshakeTokens.get(params.token)
          if (expiresAt === undefined || expiresAt <= Date.now()) {
            rejectHandshake('Invalid or expired handshake token')
            return
          }
          this.handshakeTokens.delete(params.token)
          sessionToken = randomBytes(24).toString('base64url')
          this.pruneIssuedSessions()
          this.issuedSessions.set(clientId, {
            token: sessionToken,
            expiresAt: Date.now() + this.sessionTtlMs,
          })
        } else {
          rejectHandshake('Handshake requires token or sessionToken')
          return
        }

        // Replace any prior socket for this client (stale reconnect). RPCs
        // still in flight to the old socket can never be answered there.
        const previous = this.clients.get(clientId)
        if (previous && previous.socket !== socket) {
          this.rejectPendingForClient(clientId, 'Client reconnected; request superseded')
          try {
            previous.socket.close(4000, 'Replaced by reconnect')
          } catch {
            // ignore close failures on the stale socket
          }
        }

        authenticatedClient = {
          clientId,
          socket,
          sessionToken,
        }
        this.clients.set(clientId, authenticatedClient)
        const result: HandshakeResult = {
          sessionToken,
          protocolVersion: PROTOCOL_VERSION,
          heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
        }
        this.sendFrame(socket, { kind: 'res', id: parsed.id, ok: true, result })
        return
      }

      void this.dispatchFrame(parsed, authenticatedClient)
    })

    socket.on('close', () => {
      if (!authenticatedClient) return
      // Only clean up if this socket is still the registered one for the client
      // (a reconnect may have replaced it already).
      if (this.clients.get(authenticatedClient.clientId)?.socket !== socket) return
      this.clients.delete(authenticatedClient.clientId)
      const clientId = authenticatedClient.clientId
      this.rejectPendingForClient(clientId, 'Client disconnected') 
      for (const listener of this.disconnectListeners) {
        try {
          listener(clientId)
        } catch {
          // listener failures must not break socket teardown
        }
      }
    })
  }

  private async dispatchFrame(frame: WsFrame, client: ClientSession): Promise<void> {
    if (frame.kind === 'res') {
      const pending = this.pending.get(frame.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(frame.id)
      if (frame.ok) {
        pending.resolve(frame.result)
      } else {
        pending.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
      }
      return
    }

    if (frame.kind === 'event') {
      const listeners = this.eventListeners.get(frame.topic)
      if (!listeners) return
      for (const listener of listeners) {
        listener(frame.payload, client.clientId)
      }
      return
    }

    if (frame.method === 'ping') {
      this.sendFrame(client.socket, { kind: 'res', id: frame.id, ok: true, result: { pong: Date.now() } })
      return
    }

    const handler = this.handlers.get(frame.method)
    if (!handler) {
      this.sendError(client.socket, frame.id, {
        code: 'UNKNOWN_METHOD',
        message: `Unknown method: ${frame.method}`,
      })
      return
    }

    try {
      const result = await handler(frame.params, client.clientId)
      this.sendFrame(client.socket, { kind: 'res', id: frame.id, ok: true, result })
    } catch (err) {
      this.sendError(client.socket, frame.id, {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private sendFrame(socket: WebSocket, frame: WsFrame): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame))
    }
  }

  private sendError(socket: WebSocket, id: string, error: ProtocolError): void {
    const frame: WsResponseFrame = { kind: 'res', id, ok: false, error }
    this.sendFrame(socket, frame)
  }
}
