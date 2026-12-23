# ADR-002: Notification Capacity Gap & Explicit Delivery State Machine

- **Status:** Accepted
- **Decision:** A single `100 msg/s` SMS provider requires `900,000 / 100 = 9,000s = 150 minutes`, which cannot meet a 30-minute SLA (`500 msg/s` required). Production deploys scale horizontally via a 5-provider SMS pool or parallel SMS+WhatsApp primary split, while Scenario 13 explicitly exercises the `100 msg/s + 2% silent drop` profile. Missing DLRs enter `DLR_MISSING_UNCONFIRMED` (never assuming non-delivery) and trigger WhatsApp fallback **without ever resending on SMS**.
