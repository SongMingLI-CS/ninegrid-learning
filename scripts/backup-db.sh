#!/usr/bin/env sh
set -eu
umask 077
. "$(dirname "$0")/backup-common.sh"
backup_dir="${1:-./backups}"
mkdir -p -- "$backup_dir"
work=$(mktemp -d "$backup_dir/.ninegrid-XXXXXXXX")
stem="ninegrid-$(date -u +%Y%m%dT%H%M%SZ)-${work##*-}"
database="$stem.dump"
attachments="$stem.attachments.tar.gz"
manifest="$stem.sha256"
cleanup_backup() {
  rm -f -- "$work/before" "$work/after" "$work/files" "$work/$database" "$work/$attachments" "$work/$manifest"
  rmdir -- "$work"
}
trap cleanup_backup EXIT
trap 'exit 1' HUP INT TERM

# A backup never includes another restore directory or an unreferenced file.
# Avoid pg_dump racing an attachment create/delete. Fail instead of publishing
# a pair that changed during the backup window.
attachment_rows '' > "$work/before"
docker compose exec -T db sh -ec '
  exec pg_dump --format=custom --no-owner --exclude-table-data=public.user_sessions \
    --username "$POSTGRES_USER" --dbname "$POSTGRES_DB"
' > "$work/$database"
test -s "$work/$database"
check_attachments '' < "$work/before" > "$work/files"
docker compose exec -T app sh -ec '
  cd "$UPLOAD_DIR"
  exec tar -czf - --no-recursion --verbatim-files-from -T -
' < "$work/files" > "$work/$attachments"
test -s "$work/$attachments"
attachment_rows '' > "$work/after"
if ! cmp -s "$work/before" "$work/after"; then
  printf 'Attachments changed during backup. Pause writes and retry.\n' >&2
  exit 1
fi
(cd "$work" && sha256sum --binary "$database" "$attachments" > "$manifest")
# Publish the manifest last. Without it the pair cannot be restored.
for item in "$database" "$attachments" "$manifest"; do
  if [ -e "$backup_dir/$item" ]; then printf 'Backup name already exists.\n' >&2; exit 1; fi
  mv -- "$work/$item" "$backup_dir/$item"
done
printf 'Database backup: %s\nPrivate attachment backup: %s\nChecksums: %s\n' \
  "$backup_dir/$database" "$backup_dir/$attachments" "$backup_dir/$manifest"
