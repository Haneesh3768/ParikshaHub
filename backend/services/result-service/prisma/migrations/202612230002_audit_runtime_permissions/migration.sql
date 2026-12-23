REVOKE UPDATE, DELETE, TRUNCATE ON result.audit_logs FROM svc_result;
GRANT SELECT, INSERT ON result.audit_logs TO svc_result;
