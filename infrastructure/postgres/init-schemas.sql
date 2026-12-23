-- ==============================================================================
-- ParikshaHub PostgreSQL Initialization: 8 Isolated Schemas + Least-Privilege Roles
-- ==============================================================================
-- Cross-schema foreign keys and cross-schema queries are forbidden by design.
-- Each bounded context uses its own schema and dedicated least-privilege role.

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE USAGE ON SCHEMA public FROM PUBLIC;

-- Health-check role used only by API Gateway /readyz (no access to any domain schema)
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'svc_health') THEN
    CREATE ROLE svc_health WITH LOGIN PASSWORD 'dev_health_change_me' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
GRANT CONNECT ON DATABASE pariksha_hub TO svc_health;

-- Migrations run under this owner role; runtime roles never own schemas or objects.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pariksha_migrator') THEN
    CREATE ROLE pariksha_migrator WITH LOGIN PASSWORD 'dev_migrator_change_me' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
GRANT CONNECT ON DATABASE pariksha_hub TO pariksha_migrator;

-- Macro-like DO block to create the 8 isolated schemas and 8 service roles
DO $$
DECLARE
  spec RECORD;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('application',  'svc_application',  'dev_app_change_me'),
      ('payment',      'svc_payment',      'dev_pay_change_me'),
      ('examination',  'svc_examination',  'dev_exam_change_me'),
      ('admit_card',   'svc_admit_card',   'dev_card_change_me'),
      ('scanning',     'svc_scanning',     'dev_scan_change_me'),
      ('scoring',      'svc_scoring',      'dev_score_change_me'),
      ('result',       'svc_result',       'dev_result_change_me'),
      ('notification', 'svc_notification', 'dev_notif_change_me')
    ) AS t(schema_name, role_name, role_pass)
  LOOP
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION pariksha_migrator', spec.schema_name);
    EXECUTE format('ALTER SCHEMA %I OWNER TO pariksha_migrator', spec.schema_name);

    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = spec.role_name) THEN
      EXECUTE format(
        'CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE',
        spec.role_name,
        spec.role_pass
      );
    END IF;

    EXECUTE format('GRANT CONNECT ON DATABASE pariksha_hub TO %I', spec.role_name);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', spec.schema_name, spec.role_name);
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO pariksha_migrator', spec.schema_name);
    EXECUTE format('ALTER ROLE %I SET search_path TO %I', spec.role_name, spec.schema_name);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', spec.schema_name);

    -- Default privileges for tables/sequences created inside the schema
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE pariksha_migrator IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
      spec.schema_name, spec.role_name
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE pariksha_migrator IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I',
      spec.schema_name, spec.role_name
    );
  END LOOP;
END
$$;
