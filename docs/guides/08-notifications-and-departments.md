# Notifications & Departments — Operations Guide

Welcome to your **Phase 8 Handover Guide** covering the independent **`backend/services/notification-service`** (`port 4005`, `notification` schema / `svc_notification`), `backend/simulators/notification-sim` (`port 4103`), explicit SMS/WhatsApp delivery state machine, throughput planning, isolated 40-department webhooks, and **Scenarios 13 & 14**.

---

## 1. Exact Change Manifest

- **Contracts:** [notification.ts](file:///d:/Projects/Pariksha-Hub/backend/packages/contracts/src/notification.ts) (`planNotificationCapacity`, `canResendSameChannel`, `shouldFallbackToWhatsApp`)
- **Prisma Schema & Migration (`svc_notification`):** [schema.prisma](file:///d:/Projects/Pariksha-Hub/backend/services/notification-service/prisma/schema.prisma), [migration.sql](file:///d:/Projects/Pariksha-Hub/backend/services/notification-service/prisma/migrations/202612220001_init_notification/migration.sql)
- **Service & Simulator:** [notification-engine.ts](file:///d:/Projects/Pariksha-Hub/backend/services/notification-service/src/notification-engine.ts), [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/notification-service/src/app.ts), [index.ts](file:///d:/Projects/Pariksha-Hub/backend/services/notification-service/src/index.ts), [backend/simulators/notification-sim/src/app.ts](file:///d:/Projects/Pariksha-Hub/backend/simulators/notification-sim/src/app.ts)
- **Gateway & UI:** `/api/v1/admin/notifications` & `/api/v1/backend/simulators/notification-sim` in [app.ts](file:///d:/Projects/Pariksha-Hub/backend/services/api-gateway/src/app.ts), [NotificationsOpsTab.tsx](file:///d:/Projects/Pariksha-Hub/frontend/src/features/notifications/NotificationsDeptsPanel.tsx)
- **Tests:** [notification-rules.test.ts](file:///d:/Projects/Pariksha-Hub/tests/unit/notifications/notification-rules.test.ts), [scenario-13-sms-drop-fallback.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-13-sms-drop-fallback.test.ts), [scenario-14-dept-outage-revision.test.ts](file:///d:/Projects/Pariksha-Hub/tests/scenarios/scenario-14-dept-outage-revision.test.ts)

---

## 2. How to Test Phase 8 Manually

1. Restart **`pnpm dev`** (boots `notification-service :4005` and `notification-sim :4103`).
2. Open **http://localhost:5173** → switch Dev Role to **`EXAM_ADMIN`** → click **Notifications & Depts**.
3. Check the top capacity cards: **`1 SMS Provider (100/s) for 900k = 150 min`** vs sharded pool meeting the 30-min SLA!
4. Click **Simulate 50 SMS + 2% Drop Fallback** → inspect the state machine table (`SMS DELIVERED`, `SMS FALLBACK_TRIGGERED`, `WHATSAPP DELIVERED`).
5. Click **Send 40 Dept Webhooks (DEPT-07 Down)** → confirm `39` departments read **`DELIVERED`** while `DEPT-07` reads **`RETRY_PENDING` (`HTTP 503`)**!
