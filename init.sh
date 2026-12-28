#!/bin/sh
(
set -eu
# PostgreSQL sources non-executable init scripts in Bash. Use byte order for
# both Bash and sh so 001_seed_core_data always installs pgcrypto before 001b.
export LC_ALL=C
sql() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" "$@"; }
for script in /schema/migrations/*.sql; do sql -1 -f "$script"; done
sql --set=app_password="$APP_PASSWORD" <<'SQL'
CREATE ROLE marketplace LOGIN PASSWORD :'app_password' IN ROLE nexamart_app;
CREATE ROLE nexamart_users LOGIN PASSWORD :'app_password' IN ROLE nexamart_users_app;
CREATE ROLE nexamart_products LOGIN PASSWORD :'app_password' IN ROLE nexamart_products_app;
CREATE ROLE nexamart_orders LOGIN PASSWORD :'app_password' IN ROLE nexamart_orders_app;
SQL
if [ "${DEMO_DATA:-false}" = true ]; then
  for script in /schema/seeds/*.sql; do sql -1 -f "$script"; done
fi
)
