#!/usr/bin/env sh
# Shared by backup-db.sh and restore-db.sh. Keep manifests private. Database
# identities and attachment paths are resolved in their respective containers.
attachment_rows() {
  docker compose exec -T db sh -ec '
    target=${1:-"$POSTGRES_DB"}
    exec psql -X --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$target" \
      --csv --tuples-only --command "SELECT sha256,byte_size,storage_key FROM public.attachments ORDER BY storage_key"
  ' sh "$1"
}

check_attachments() {
  docker compose exec -T app node server/recoveryFiles.mjs "$1"
}
