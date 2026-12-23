export interface Clock {
  now(): Date;
  nowMs(): number;
}

/**
 * Wall-clock implementation for normal runtime execution.
 */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }
}

/**
 * Deterministic injectable clock for testing deadlines, attendance cutoffs,
 * DLR timeouts, and scheduled result publication without real-time sleeps.
 */
export class InjectableClock implements Clock {
  private currentMs: number;

  constructor(initialTime: Date | string | number = '2026-12-22T09:00:00.000Z') {
    this.currentMs =
      typeof initialTime === 'number' ? initialTime : new Date(initialTime).getTime();
    if (Number.isNaN(this.currentMs)) {
      throw new Error(`Invalid initialTime supplied to InjectableClock: ${String(initialTime)}`);
    }
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  setTime(time: Date | string | number): void {
    const nextMs = typeof time === 'number' ? time : new Date(time).getTime();
    if (Number.isNaN(nextMs)) {
      throw new Error(`Invalid time supplied to InjectableClock.setTime: ${String(time)}`);
    }
    this.currentMs = nextMs;
  }

  advanceByMs(ms: number): void {
    if (ms < 0) {
      throw new Error('InjectableClock.advanceByMs requires a non-negative duration');
    }
    this.currentMs += ms;
  }

  advanceBySeconds(seconds: number): void {
    this.advanceByMs(seconds * 1000);
  }

  advanceByMinutes(minutes: number): void {
    this.advanceByMs(minutes * 60_000);
  }
}

export function createClockFromEnv(env: NodeJS.ProcessEnv = process.env): Clock {
  if (env.CLOCK_MODE === 'fixed') {
    return new InjectableClock(env.FIXED_CLOCK_ISO ?? '2026-12-22T09:00:00.000Z');
  }
  return new SystemClock();
}
