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
    let current = envelope;
    while (current.schemaVersion < targetVersion) {
      const fn = this.upcasters.get(this.key(current.eventType, current.schemaVersion));
      if (!fn) {
        throw new Error(
          `Missing event upcaster for ${current.eventType} from v${current.schemaVersion} toward v${targetVersion}`,
        );
      }
      current = fn(current);
    }
    return current;
  }
}
