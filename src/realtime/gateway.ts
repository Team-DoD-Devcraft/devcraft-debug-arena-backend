import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Connection } from 'mongoose';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { arenaModels, type SessionStatus } from '../arena/models.js';
import type { SessionRealtimePublisher } from '../arena/service.js';
import type { IdentityConfig } from '../config/identity.js';
import {
  createTokenVerifier,
  IdentityUnavailableError,
  InvalidIdentityTokenError,
  type Principal,
} from '../middleware/identity.js';

export type RealtimeEventName =
  | 'session.updated'
  | 'attempt.evaluated'
  | 'diagnostics.available'
  | 'xp.awarded';

export interface RealtimeEnvelope {
  eventId: string;
  sessionId: string;
  version: number;
  serverTime: string;
  [key: string]: unknown;
}

interface SocketData {
  principal: Principal;
  exp: number;
}

function extractSocketToken(socket: Socket): string | undefined {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.replace(/^Bearer\s+/i, '').trim();
  }
  const header = socket.handshake.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer (\S+)$/i.exec(header);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export class RealtimeGateway implements SessionRealtimePublisher {
  private readonly io: SocketIOServer;
  private readonly sessions;
  private readonly expiryTimers = new Set<NodeJS.Timeout>();

  constructor(
    httpServer: HttpServer,
    db: Connection,
    frontendOrigin: string,
    identityConfig?: IdentityConfig,
  ) {
    this.sessions = arenaModels(db).DebugSession;
    this.io = new SocketIOServer(httpServer, {
      cors: { origin: [frontendOrigin], credentials: true },
      transports: ['websocket', 'polling'],
    });

    const verifyToken = createTokenVerifier(identityConfig);

    this.io.use(async (socket, next) => {
      try {
        const token = extractSocketToken(socket);
        const verified = await verifyToken(token);
        if (!verified.principal.access.some(role => role === 'learner' || role === 'curator')) {
          next(new Error('Forbidden'));
          return;
        }
        (socket.data as SocketData).principal = verified.principal;
        (socket.data as SocketData).exp = verified.exp;
        next();
      } catch (err) {
        if (err instanceof InvalidIdentityTokenError) {
          next(new Error('Unauthorized'));
        } else if (err instanceof IdentityUnavailableError) {
          next(new Error('Identity unavailable'));
        } else {
          next(new Error('Unauthorized'));
        }
      }
    });

    this.io.on('connection', socket => {
      const data = socket.data as SocketData;
      const msUntilExpiry = Math.max(0, data.exp * 1000 - Date.now());
      const expiryTimer = setTimeout(() => {
        socket.emit('auth.expired', { error: 'Token expired' });
        socket.disconnect(true);
      }, Math.min(msUntilExpiry, 2_147_483_647));
      this.expiryTimers.add(expiryTimer);

      socket.on('disconnect', () => {
        clearTimeout(expiryTimer);
        this.expiryTimers.delete(expiryTimer);
      });

      socket.on('session:join', async (rawPayload: unknown, ack?: (reply: { ok: boolean; error?: string; status?: SessionStatus }) => void) => {
        const sessionId = rawPayload && typeof rawPayload === 'object' && 'sessionId' in rawPayload
          ? (rawPayload as { sessionId?: unknown }).sessionId
          : undefined;
        if (typeof sessionId !== 'string' || !/^[a-f0-9]{24}$/i.test(sessionId)) {
          ack?.({ ok: false, error: 'Invalid session ID' });
          return;
        }
        try {
          const doc = await this.sessions.findById(sessionId).select({ userId: 1, status: 1 }).lean();
          if (!doc) {
            ack?.({ ok: false, error: 'Debug session not found' });
            return;
          }
          if (doc.userId !== data.principal.subject) {
            ack?.({ ok: false, error: 'Forbidden' });
            return;
          }
          await socket.join(`session:${sessionId}`);
          ack?.({ ok: true, status: doc.status as SessionStatus });
        } catch {
          ack?.({ ok: false, error: 'Session lookup unavailable' });
        }
      });

      socket.on('session:leave', async (rawPayload: unknown) => {
        const sessionId = rawPayload && typeof rawPayload === 'object' && 'sessionId' in rawPayload
          ? (rawPayload as { sessionId?: unknown }).sessionId
          : undefined;
        if (typeof sessionId === 'string' && /^[a-f0-9]{24}$/i.test(sessionId)) {
          await socket.leave(`session:${sessionId}`);
        }
      });
    });
  }

  publishSessionEvent(
    sessionId: string,
    eventName: RealtimeEventName,
    version: number,
    payload: Record<string, unknown>,
  ): void {
    const envelope: RealtimeEnvelope = {
      eventId: randomUUID(),
      sessionId,
      version,
      serverTime: new Date().toISOString(),
      ...payload,
    };
    this.io.to(`session:${sessionId}`).emit(eventName, envelope);
  }

  publishLeaderboardUpdated(payload: { publicationId?: string; publishedAt?: string; nextUpdateAt?: string }): void {
    this.io.emit('leaderboard.updated', {
      eventId: randomUUID(),
      serverTime: new Date().toISOString(),
      ...payload,
    });
  }

  async close(): Promise<void> {
    for (const timer of this.expiryTimers) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    await new Promise<void>(resolve => {
      this.io.close(() => resolve());
    });
  }
}
