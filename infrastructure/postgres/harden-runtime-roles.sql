-- Run as the database administrator after creating the migration role.
-- This upgrades databases created before runtime/migration roles were separated.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pariksha_migrator') THEN
    CREATE ROLE pariksha_migrator WITH LOGIN PASSWORD 'dev_migrator_change_me' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
GRANT CONNECT ON DATABASE pariksha_hub TO pariksha_migrator;

DO $$
DECLARE
  spec RECORD;
  obj RECORD;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('application', 'svc_application'),
      ('payment', 'svc_payment'),
      ('examination', 'svc_examination'),
      ('admit_card', 'svc_admit_card'),
      ('scanning', 'svc_scanning'),
      ('scoring', 'svc_scoring'),
      ('result', 'svc_result'),
      ('notification', 'svc_notification')
    ) AS t(schema_name, role_name)
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO pariksha_migrator', spec.schema_name);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', spec.schema_name, spec.role_name);
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', spec.schema_name, spec.role_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE pariksha_migrator IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', spec.schema_name, spec.role_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE pariksha_migrator IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', spec.schema_name, spec.role_name);

    FOR obj IN
      SELECT tablename FROM pg_tables WHERE schemaname = spec.schema_name
    LOOP
      EXECUTE format('ALTER TABLE %I.%I OWNER TO pariksha_migrator', spec.schema_name, obj.tablename);
    END LOOP;
    FOR obj IN
      SELECT sequencename FROM pg_sequences WHERE schemaname = spec.schema_name
    LOOP
      EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO pariksha_migrator', spec.schema_name, obj.sequencename);
    END LOOP;

    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', spec.schema_name, spec.role_name);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', spec.schema_name, spec.role_name);

    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I.audit_logs FROM %I', spec.schema_name, spec.role_name);
    EXECUTE format('GRANT SELECT, INSERT ON %I.audit_logs TO %I', spec.schema_name, spec.role_name);
    EXECUTE format('ALTER FUNCTION %I.prevent_audit_mutation() OWNER TO pariksha_migrator', spec.schema_name);
  END LOOP;
END
$$;
