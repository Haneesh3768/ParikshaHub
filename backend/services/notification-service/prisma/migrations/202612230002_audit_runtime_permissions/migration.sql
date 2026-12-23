REVOKE UPDATE, DELETE, TRUNCATE ON notification.audit_logs FROM svc_notification;
GRANT SELECT, INSERT ON notification.audit_logs TO svc_notification;
