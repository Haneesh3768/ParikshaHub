import type { EventEnvelope } from '@pariksha/contracts';

export type UpcasterFn = (envelope: EventEnvelope) => EventEnvelope;

/**
 * Supports concurrent old/new schema consumers (Scenario 17) by chaining
 * registered schema transformations from older versions up to a consumer's expected version.
 */
export class EventUpcasterRegistry {
  private readonly upcasters = new Map<string, UpcasterFn>();

  private key(eventType: string, fromVersion: number): string {
    return `${eventType}::v${fromVersion}`;
  }

  register(eventType: string, fromVersion: number, transform: UpcasterFn): this {
    this.upcasters.set(this.key(eventType, fromVersion), transform);
    return this;
  }

  upcast(envelope: EventEnvelope, targetVersion: number): EventEnvelope {
    if (envelope.schemaVersion > targetVersion) {
      throw new Error(
        `Received future event version ${envelope.eventType} v${envelope.schemaVersion} (consumer supports up to v${targetVersion})`,
      );
    }
    let current = envelope;
    const visited = new Set<number>();
    while (current.schemaVersion < targetVersion) {
      if (visited.has(current.schemaVersion)) {
        throw new Error(
          `Detected upcaster cycle for ${current.eventType} at v${current.schemaVersion}`,
        );
      }
      visited.add(current.schemaVersion);
      const fn = this.upcasters.get(this.key(current.eventType, current.schemaVersion));
      if (!fn) {
        throw new Error(
          `Missing event upcaster for ${current.eventType} from v${current.schemaVersion} toward v${targetVersion}`,
        );
      }
      const next = fn(current);
      if (next.schemaVersion <= current.schemaVersion) {
        throw new Error(
          `Invalid upcaster for ${current.eventType}: version must advance past v${current.schemaVersion}`,
        );
      }
      current = next;
    }
    return current;
  }
}
