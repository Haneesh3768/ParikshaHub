REVOKE UPDATE, DELETE, TRUNCATE ON admit_card.audit_logs FROM svc_admit_card;
GRANT SELECT, INSERT ON admit_card.audit_logs TO svc_admit_card;
