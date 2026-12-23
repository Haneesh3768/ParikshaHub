import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export interface TraceContext {
  correlationId: string;
  traceId: string;
  actorId?: string;
  actorRole?: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export function getTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export function setTraceActor(actorId: string, actorRole: string): void {
  const store = traceStorage.getStore();
  if (store) {
    store.actorId = actorId;
    store.actorRole = actorRole;
  }
}

export function generateTraceId(): string {
  return crypto.randomUUID();
}
