REVOKE UPDATE, DELETE, TRUNCATE ON scoring.audit_logs FROM svc_scoring;
GRANT SELECT, INSERT ON scoring.audit_logs TO svc_scoring;
