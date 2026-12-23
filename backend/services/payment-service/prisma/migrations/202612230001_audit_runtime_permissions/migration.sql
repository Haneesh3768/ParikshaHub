REVOKE UPDATE, DELETE, TRUNCATE ON payment.audit_logs FROM svc_payment;
GRANT SELECT, INSERT ON payment.audit_logs TO svc_payment;
