REVOKE UPDATE, DELETE, TRUNCATE ON application.audit_logs FROM svc_application;
GRANT SELECT, INSERT ON application.audit_logs TO svc_application;
