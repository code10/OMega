import { createLogger } from './utils/logger.js';

const log = createLogger('RunEventBus');

export type RunEventType =
  | 'run_start'
  | 'run_end'
  | 'llm_call'
  | 'tool_call'
  | 'tool_result'
  | 'approval_decision'
  | 'self_heal'
  | 'router_event'
  | 'activity'
  | 'config_updated'
  | string;

export interface RunEvent<T = Record<string, unknown>> {
  id: string;
  type: RunEventType;
  timestamp: string;
  sessionId?: string;
  runId?: string;
  provider?: string;
  model?: string;
  data: T;
}

export type RunEventSubscriber = (event: RunEvent) => void | Promise<void>;

export interface RunEventBusStats {
  emitted: number;
  delivered: number;
  errors: number;
  subscriberCount: number;
  pendingAsync: number;
}

/**
 * Typed, non-blocking RunEventBus for decoupling observability (Audit Ledger,
 * Replay Recorder, Gateway SSE telemetry) from the synchronous ReAct loop.
 */
export class RunEventBus {
  private _subscribers: Map<string, Set<RunEventSubscriber>>;
  private _wildcardSubscribers: Set<RunEventSubscriber>;
  private _pending: Set<Promise<void>>;
  private _emitted = 0;
  private _delivered = 0;
  private _errors = 0;

  constructor() {
    this._subscribers = new Map();
    this._wildcardSubscribers = new Set();
    this._pending = new Set();
  }

  subscribe(type: RunEventType | '*', handler: RunEventSubscriber): () => void {
    if (type === '*') {
      this._wildcardSubscribers.add(handler);
      return () => {
        this._wildcardSubscribers.delete(handler);
      };
    }
    let set = this._subscribers.get(type);
    if (!set) {
      set = new Set();
      this._subscribers.set(type, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this._subscribers.delete(type);
      }
    };
  }

  publish<T = Record<string, unknown>>(
    type: RunEventType,
    data: T,
    meta: { sessionId?: string; runId?: string; provider?: string; model?: string; id?: string; timestamp?: string } = {}
  ): RunEvent<T> {
    const event: RunEvent<T> = {
      id: meta.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type,
      timestamp: meta.timestamp || new Date().toISOString(),
      sessionId: meta.sessionId,
      runId: meta.runId,
      provider: meta.provider,
      model: meta.model,
      data
    };
    this._emitted++;

    const typed = this._subscribers.get(type);
    if ((!typed || typed.size === 0) && this._wildcardSubscribers.size === 0) {
      return event;
    }

    const targets: RunEventSubscriber[] = [];
    if (typed) {
      for (const fn of typed) targets.push(fn);
    }
    for (const fn of this._wildcardSubscribers) targets.push(fn);

    for (const fn of targets) {
      const task = Promise.resolve()
        .then(() => fn(event as RunEvent))
        .then(() => {
          this._delivered++;
        })
        .catch((err: any) => {
          this._errors++;
          log.warn(`Event subscriber error (${type}): ${err?.message || err}`);
        })
        .finally(() => {
          this._pending.delete(task);
        });
      this._pending.add(task);
    }

    return event;
  }

  async flush(): Promise<void> {
    while (this._pending.size > 0) {
      await Promise.allSettled(Array.from(this._pending));
    }
  }

  clear(): void {
    this._subscribers.clear();
    this._wildcardSubscribers.clear();
  }

  getStats(): RunEventBusStats {
    let subscriberCount = this._wildcardSubscribers.size;
    for (const set of this._subscribers.values()) {
      subscriberCount += set.size;
    }
    return {
      emitted: this._emitted,
      delivered: this._delivered,
      errors: this._errors,
      subscriberCount,
      pendingAsync: this._pending.size
    };
  }
}
