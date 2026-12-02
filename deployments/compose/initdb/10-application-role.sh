#!/bin/sh
# Creates the role the Fabric processes connect with, when the database is
# first made. It gets what fabric-migrate grants it and nothing else: it is no
# superuser and row-level security binds it. Its password comes from the
# environment of the container (secrets/postgres.env).
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v password="$FABRIC_APP_PASSWORD" <<'SQL'
CREATE ROLE fabric_app LOGIN PASSWORD :'password' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
SQL
