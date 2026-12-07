-- Creates the provisioning role the bootstrap agent uses to give each project its own
-- role and databases. It is NOT a superuser, so it cannot read databases it doesn't own.
-- Run as the Postgres admin, passing a password:
--   docker exec -i postgres psql -U <admin> -d postgres -v pw="'<password>'" < scripts/setup-db.sql
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE agents_provisioner LOGIN CREATEROLE CREATEDB PASSWORD %s', :'pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agents_provisioner') \gexec

-- Keep the password in sync if the role already existed.
SELECT format('ALTER ROLE agents_provisioner WITH LOGIN CREATEROLE CREATEDB NOSUPERUSER PASSWORD %s', :'pw') \gexec

-- Its own scratch database for health checks.
SELECT 'CREATE DATABASE agents_provisioner OWNER agents_provisioner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'agents_provisioner') \gexec

-- Only the provisioner may connect to its own database (project roles may not).
REVOKE CONNECT ON DATABASE agents_provisioner FROM PUBLIC;
GRANT CONNECT ON DATABASE agents_provisioner TO agents_provisioner;

-- Note: by default PUBLIC may CONNECT to any database, but a non-superuser can't read
-- tables it wasn't granted. Each project gets its own role, and its databases are
-- created with REVOKE CONNECT ... FROM PUBLIC, so projects can't reach each other.
