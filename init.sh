#!/bin/sh
set -eu
sql() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" "$@"; }
for script in /schema/migrations/*.sql; do sql -1 -f "$script"; done
sql --set=app_password="$APP_PASSWORD" <<'SQL'
CREATE ROLE marketplace LOGIN PASSWORD :'app_password' IN ROLE nexamart_app;
SQL
if [ "${DEMO_DATA:-false}" = true ]; then
  for script in /schema/seeds/*.sql; do sql -1 -f "$script"; done
fi
