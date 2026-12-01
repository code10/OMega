import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './utils/logger.js';

const log = createLogger('TriggerScheduler');

export function matchesCron(expr: string, date = new Date()): boolean {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const values = [
    date.getMinutes(),
    date.getHours(),
    date.getDate(),
    date.getMonth() + 1,
    date.getDay()
  ];

  return parts.every((field, idx) => {
    if (field === '*') return true;
    const val = values[idx];
    for (const seg of field.split(',')) {
      if (seg.startsWith('*/')) {
        const step = Number(seg.slice(2));
        if (step > 0 && val % step === 0) return true;
      } else if (seg.includes('-')) {
        const [a, b] = seg.split('-').map(Number);
        if (val >= a && val <= b) return true;
      } else if (Number(seg) === val) {
        return true;
      }
    }
    return false;
  });
}

export type ScheduledTriggerKind = 'cron' | 'interval' | 'watch';

export interface ScheduledTriggerSpec {
  id: string;
  kind: ScheduledTriggerKind;
  cron?: string | null;
  intervalMs?: number | null;
  watchPath?: string | null;
  debounceMs?: number;
  handler: (context: { triggerId: string; kind: ScheduledTriggerKind; eventType?: string; filename?: string }) => Promise<void> | void;
}

interface ActiveTriggerEntry {
  spec: ScheduledTriggerSpec;
  timer?: ReturnType<typeof setInterval>;
  watcher?: fs.FSWatcher;
  debounceTimer?: ReturnType<typeof setTimeout>;
  lastCronMinuteKey?: string;
}

export class RunQueue {
  private _maxConcurrency: number;
  private _active = 0;
  private _queue: Array<() => void> = [];

  constructor(maxConcurrency = 4) {
    this._maxConcurrency = Math.max(1, Number(maxConcurrency) || 4);
  }

  get activeCount(): number {
    return this._active;
  }

  get pendingCount(): number {
    return this._queue.length;
  }

  enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this._active++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            this._active--;
            const next = this._queue.shift();
            if (next) next();
          });
      };
      if (this._active < this._maxConcurrency) {
        run();
      } else {
        this._queue.push(run);
      }
    });
  }
}

export class TriggerScheduler {
  private _entries: Map<string, ActiveTriggerEntry>;
  private _cronTimer: ReturnType<typeof setInterval> | null;
  private _cronTickMs: number;
  readonly queue: RunQueue;

  constructor(options: { maxConcurrency?: number; cronTickMs?: number } = {}) {
    this._entries = new Map();
    this._cronTimer = null;
    this._cronTickMs = Math.max(1000, Number(options.cronTickMs ?? 30_000));
    this.queue = new RunQueue(options.maxConcurrency ?? 4);
  }

  register(spec: ScheduledTriggerSpec): void {
    this.unregister(spec.id);
    const entry: ActiveTriggerEntry = { spec };

    if (spec.kind === 'interval') {
      const ms = Math.max(50, Number(spec.intervalMs || 60_000));
      entry.timer = setInterval(() => {
        void this._dispatch(entry);
      }, ms);
      entry.timer.unref?.();
    } else if (spec.kind === 'watch' && spec.watchPath) {
      const target = path.resolve(spec.watchPath);
      if (fs.existsSync(target)) {
        const debounceMs = Math.max(50, Number(spec.debounceMs ?? 500));
        try {
          entry.watcher = fs.watch(target, { recursive: true }, (eventType, filename) => {
            if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
            entry.debounceTimer = setTimeout(() => {
              void this._dispatch(entry, filename ? String(filename) : undefined, eventType ? String(eventType) : undefined);
            }, debounceMs);
            entry.debounceTimer.unref?.();
          });
          entry.watcher.unref?.();
        } catch (err: any) {
          log.warn(`Failed to watch ${target} for trigger ${spec.id}: ${err?.message || err}`);
        }
      }
    } else if (spec.kind === 'cron' && spec.cron) {
      this._ensureCronLoop();
    }

    this._entries.set(spec.id, entry);
  }

  unregister(id: string): boolean {
    const entry = this._entries.get(id);
    if (!entry) return false;
    if (entry.timer) clearInterval(entry.timer);
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore watcher close errors
      }
    }
    this._entries.delete(id);
    this._maybeStopCronLoop();
    return true;
  }

  private _ensureCronLoop(): void {
    if (this._cronTimer) return;
    this._cronTimer = setInterval(() => {
      this.tickCron(new Date());
    }, this._cronTickMs);
    this._cronTimer.unref?.();
  }

  private _maybeStopCronLoop(): void {
    if (!this._cronTimer) return;
    for (const entry of this._entries.values()) {
      if (entry.spec.kind === 'cron') return;
    }
    clearInterval(this._cronTimer);
    this._cronTimer = null;
  }

  tickCron(now = new Date()): string[] {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const fired: string[] = [];
    for (const entry of this._entries.values()) {
      if (entry.spec.kind !== 'cron' || !entry.spec.cron) continue;
      if (entry.lastCronMinuteKey === minuteKey) continue;
      if (matchesCron(entry.spec.cron, now)) {
        entry.lastCronMinuteKey = minuteKey;
        fired.push(entry.spec.id);
        void this._dispatch(entry);
      }
    }
    return fired;
  }

  private _dispatch(entry: ActiveTriggerEntry, filename?: string, eventType?: string): Promise<void> {
    return this.queue.enqueue(async () => {
      try {
        await entry.spec.handler({
          triggerId: entry.spec.id,
          kind: entry.spec.kind,
          eventType,
          filename
        });
      } catch (err: any) {
        log.warn(`Scheduled trigger '${entry.spec.id}' failed: ${err?.message || err}`);
      }
    });
  }

  list(): string[] {
    return Array.from(this._entries.keys());
  }

  stopAll(): void {
    for (const id of Array.from(this._entries.keys())) {
      this.unregister(id);
    }
    if (this._cronTimer) {
      clearInterval(this._cronTimer);
      this._cronTimer = null;
    }
  }

  getStats() {
    return {
      registered: this._entries.size,
      activeRuns: this.queue.activeCount,
      queuedRuns: this.queue.pendingCount,
      cronLoopActive: Boolean(this._cronTimer)
    };
  }
}
