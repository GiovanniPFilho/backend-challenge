#!/usr/bin/env bash
set -euo pipefail
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=app_password="$WAGERING_APP_PASSWORD" <<'SQL'
CREATE ROLE wagering_app LOGIN PASSWORD :'app_password';
CREATE DATABASE wagering_test OWNER wagering_owner;
SQL
