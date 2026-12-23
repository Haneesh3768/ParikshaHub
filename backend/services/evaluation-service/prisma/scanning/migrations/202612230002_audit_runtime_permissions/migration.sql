REVOKE UPDATE, DELETE, TRUNCATE ON scanning.audit_logs FROM svc_scanning;
GRANT SELECT, INSERT ON scanning.audit_logs TO svc_scanning;
