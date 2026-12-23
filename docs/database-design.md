# Database Design & Ownership Strategy — ParikshaHub

## 1. Strict Bounded Schema Ownership

ParikshaHub isolates each bounded context inside its own PostgreSQL schema (`application`, `payment`, `examination`, `admit_card`, `scanning`, `scoring`, `result`, `notification`) with a dedicated least-privilege PostgreSQL login role (`svc_<domain>`):

- Each `svc_<domain>` role owns **only** its schema (`search_path` pinned, `PUBLIC` schema access revoked).
- Cross-schema SQL joins and cross-schema foreign keys are blocked at the PostgreSQL permission layer.
- Each schema defines its own Prisma schema and versioned SQL migrations (`backend/services/candidate-exam-service/prisma/application/`, `backend/services/payment-service/prisma/`, etc.). Note: `application` and `payment` query via generated Prisma clients at runtime; the other 6 schemas use parameterized `pg` pools with SQL-first migrations (`pariksha_migrator` owns DDL; `svc_*` runtime roles hold DML only).

## 2. Mandatory Reliability Tables (Per Schema)

Present in every active domain schema (`application`, `payment`, etc.):

1. **`outbox_events`:** Stores domain events atomically within the business transaction (`UNIQUE(event_type, idempotency_key)`), claimed via `FOR UPDATE SKIP LOCKED`.
2. **`processed_events`:** Tracks `(event_id, consumer_group)` primary keys inside the consumer's local transaction to enforce exact-once side effects over at-least-once RabbitMQ delivery.
3. **`audit_logs`:** Protected by PostgreSQL `BEFORE UPDATE OR DELETE` trigger (`prevent_audit_mutation()`), making audit entries strictly append-only.

## 3. `application` & `payment` Schema Tables & Key Constraints

### `application` Schema (`svc_application`)

- `candidates` (`id PK`, `email UNIQUE`, `phone UNIQUE`, `password_hash`, `role`)
- `candidate_profiles` (`id PK`, `candidate_id UNIQUE FK`, `full_name`, `dob`, `gender`, `category`, `is_pwd`, `accessibility_needs`, `photo_object_key`, `photo_sha256`, `photo_version`)
- `candidate_documents` (`id PK`, `candidate_id FK`, `doc_type`, `object_key`, `sha256`, `size_bytes`, `UNIQUE(candidate_id, doc_type)`)
- `applications` (`id PK`, `candidate_id FK`, `exam_cycle_id`, `application_number UNIQUE` backed by `application_number_seq`, `district_preferences`, `department_preferences`, `calculated_fee_paise >= 0`, `status`, `UNIQUE(candidate_id, exam_cycle_id)`)

### `payment` Schema (`svc_payment`)

- `payment_intents` (`id PK`, `application_id`, `candidate_id`, `purpose`, `reference_id`, `amount_paise >= 0`, `status`, `idempotency_key UNIQUE`, `gateway_order_id UNIQUE`)
  - **Double-Charge Prevention Index:** `CREATE UNIQUE INDEX uq_active_payment_per_ref ON payment_intents (purpose, reference_id) WHERE status IN ('INITIATED', 'PENDING_GATEWAY', 'SUCCEEDED');`
- `payment_transactions` (`id PK`, `payment_intent_id FK`, `gateway_tx_id UNIQUE`, `event_type`, `raw_payload`)
- `refunds` (`id PK`, `payment_intent_id FK`, `reference_id UNIQUE`, `amount_paise > 0`, `status`, `idempotency_key UNIQUE`, `gateway_refund_id UNIQUE`)

## 4. `examination` Schema Tables & Key Constraints

### `examination` Schema (`svc_examination`, `backend/services/candidate-exam-service/prisma/examination/`)

- `districts` (`code PK`, `name`, `region_order`, `adjacency_order`)
- `exam_centres` (`id PK`, `centre_code UNIQUE`, `name`, `district_code FK`, `is_active`, `status`, `cancelled_reason`, `cancelled_at`)
- `exam_shifts` (`id PK`, `shift_code UNIQUE`, `exam_date`, `start_time`, `end_time`, `shift_order`)
- `centre_shift_capacities` (`id PK`, `UNIQUE(centre_id, shift_id)`, `total_capacity >= 0`, `accessible_capacity >= 0`)
  - **PostgreSQL `CHECK` Constraints:** `allocated_general >= 0`, `allocated_accessible >= 0`, `accessible_capacity <= total_capacity`, `allocated_accessible <= accessible_capacity`, `(allocated_general + allocated_accessible) <= total_capacity`
- `eligible_candidates` (`application_id PK`, `candidate_id UNIQUE`, `application_number UNIQUE`, `district_preferences`, `ground_floor_required`, `scribe_extra_time_required`, `submitted_at`, `is_eligible`)
- `allocation_input_snapshots` (`id PK`, `run_mode`, `snapshot_hash UNIQUE`, `eligible_candidate_count`, `capacity_summary`) & `allocation_snapshot_items` (`PK(snapshot_id, seq_index)`)
- `allocation_runs` (`id PK`, `snapshot_id FK`, `run_mode`, `status`, `total_candidates`, `last_processed_index`, `last_application_id`, `output_result_hash`)
- `allocations` (`id PK`, `run_id FK`, `application_id`, `candidate_id`, `centre_id FK`, `shift_id FK`, `seat_number`, `allocation_version`, `is_accessible_seat`, `status`, `UNIQUE(application_id, allocation_version)`)
  - **Partial Unique Indexes:** `uq_one_active_allocation_per_app` (`WHERE status = 'ACTIVE'`) and `uq_active_seat_per_centre_shift` on `(centre_id, shift_id, seat_number) WHERE status = 'ACTIVE'`
- `capacity_exceptions` (`id PK`, `cancelled_centre_id FK`, `affected_total`, `affected_accessible`, `available_total`, `available_accessible`, `shortfall_total`, `shortfall_accessible`, `resolution_status`)
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).

## 5. `admit_card` Schema Tables & Key Constraints

### `admit_card` Schema (`svc_admit_card`, `backend/services/candidate-exam-service/prisma/admit-card/`)

- `card_candidate_projections` (`application_id PK`, `candidate_id UNIQUE`, `application_number UNIQUE`, `full_name`, `photo_object_key`, `photo_version`, centre/shift/seat snapshot fields, `allocation_version`, `allocation_status`)
- `admit_card_jobs` (`id PK`, `job_mode`, `priority`, `status`, `total_cards`, `last_processed_index`, `generated_count`, `error_message`) & `admit_card_job_items` (`PK(job_id, seq_index)`)
- `admit_cards` (`id PK`, `job_id FK`, `application_id`, `candidate_id`, `card_number UNIQUE`, `card_version`, `status`, `invalidation_reason`, `replaced_by_card_id`, `allocation_version`, `photo_version`, `pdf_object_key`, `pdf_sha256`, `qr_token_jti UNIQUE`, `qr_signature`, `download_count`, `UNIQUE(application_id, card_version)`)
  - **Core Partial Unique Index:** `uq_one_valid_card_per_app` on `(application_id) WHERE status = 'VALID'`
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).

## 6. `scanning` Schema Tables & Key Constraints

### `scanning` Schema (`svc_scanning`, `backend/services/evaluation-service/prisma/scanning/`)

- `attendance_records` (`id PK`, `application_id UNIQUE`, `candidate_id`, `centre_code`, `shift_code`, `status`, `source`)
- `shift_reconciliations` (`shift_code PK`, `allocated_count`, `present_count`, `absent_count`, `sheet_count`, `mismatch_count`, `state`, `notes`)
- `scanning_batches` (`id PK`, `batch_code UNIQUE`, `total_chunks`, `received_chunks`, `status`, `CHECK (received_chunks <= total_chunks)`) & `scanning_batch_chunks` (`PK(batch_id, chunk_index)`)
- `answer_sheets` (`id PK`, `batch_id FK`, `sheet_code UNIQUE`, `image_object_key`, `image_sha256 UNIQUE`, `mime_type`, `status`, `responses_json`, `omr_confidence`)
- `manual_review_items` (`id PK`, `sheet_id UNIQUE FK`, `batch_id`, `reason`, `status`, `resolved_by`, `resolved_responses_json`)
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).

## 7. `scoring` Schema Tables & Key Constraints

### `scoring` Schema (`svc_scoring`, `backend/services/evaluation-service/prisma/scoring/`)

- `answer_key_versions` (`id PK`, `UNIQUE(shift_code, version)`, `key_type`, `entries_json`, `published_by`)
- `sheet_projections` (`sheet_id PK`, `seq_index BIGSERIAL`, `sheet_code UNIQUE`, `application_id UNIQUE`, `image_sha256 UNIQUE`, `responses_json`, `attendance_status`)
- `candidate_scores` (`id PK`, `application_id`, `sheet_id`, `sheet_sha256`, `answer_key_version`, `scoring_version`, `quarter_points`, `raw_score NUMERIC(6,2)`, `status`, `is_active`, `UNIQUE(application_id, answer_key_version, scoring_version)`)
  - **Core Partial Unique Index:** `uq_one_active_score_per_app` on `(application_id) WHERE is_active = true`
- `objections` (`id PK`, `idempotency_key UNIQUE`, `question_number 1..150`, `fee_paise`, `status`, `refund_status`)
- `scoring_jobs` (`id PK`, `shift_code`, `answer_key_version`, `scoring_version`, `last_seq_cursor`, `processed_count`, `flagged_absent_count`, `output_hash`)
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).

## 8. `result` Schema Tables & Key Constraints

### `result` Schema (`svc_result`, `backend/services/result-service/prisma/`)

- `normalisation_rules` (`id PK`, `version UNIQUE`, `method`, `target_mean`, `target_std`)
- `shift_reconciliation_gates` (`shift_code PK`, `state`, `finalized_at`)
- `result_revisions` (`id PK`, `revision_number UNIQUE`, `normalisation_ver`, `status`, `scheduled_publish_at`, `published_at`, `merit_hash`, `shift_stats_json`)
- `score_history_snapshots` (`id PK`, `UNIQUE(revision_id, application_id)`, raw score + key version + timestamp)
- `merit_entries` (`PK(revision_id, rank)`, `UNIQUE(revision_id, application_id)`, `normalised_score NUMERIC(8,4)`)
- `result_read_models` (`PK(revision_id, application_id)`, `is_latest_visible`) — **rebuildable CQRS read model**
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).

## 9. `notification` Schema Tables & Key Constraints

### `notification` Schema (`svc_notification`, `backend/services/notification-service/prisma/`)

- `notification_deliveries` (`id PK`, `idempotency_key UNIQUE`, `UNIQUE(candidate_id, revision_number, channel)`, `state`, `provider_id`, `provider_message_id`, `dlr_deadline_at`)
- `department_webhook_deliveries` (`id PK`, `UNIQUE(revision_number, department_code)`, `status`, `attempt_count`, `next_attempt_at`, `last_http_status`, `last_error`)
- Mandatory `outbox_events`, `processed_events`, and append-only `audit_logs` trigger (`prevent_audit_mutation()`).
