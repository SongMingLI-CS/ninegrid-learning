#!/usr/bin/env sh
set -eu
umask 077
. "$(dirname "$0")/backup-common.sh"

fail_restore() { printf '%s\n' "$1" >&2; exit 2; }
if [ "$#" -ne 2 ] || [ ! -f "$1" ] || [ ! -f "$2" ]; then
  fail_restore 'Usage: RESTORE_DB=ninegrid_restore sh scripts/restore-db.sh backups/ninegrid-STAMP.dump backups/ninegrid-STAMP.attachments.tar.gz'
fi
restore_db="${RESTORE_DB:-}"
case "$restore_db" in
  ''|[0-9]*|*[!a-zA-Z0-9_]*) fail_restore 'Set RESTORE_DB to a new, safe database name.' ;;
esac
[ "${#restore_db}" -le 63 ] || fail_restore 'Restore database name is too long.'
[ "$restore_db" != "${POSTGRES_DB:-ninegrid}" ] || fail_restore 'Refusing to restore over the application database.'
directory=$(dirname "$1")
database=$(basename "$1")
stem=${database%.dump}
attachments="$stem.attachments.tar.gz"
manifest="$stem.sha256"
case "$stem" in
  *[!a-zA-Z0-9_-]*) fail_restore 'Invalid backup name.' ;;
  ninegrid-?*) ;;
  *) fail_restore 'Use a ninegrid backup set.' ;;
esac
[ "$database" = "$stem.dump" ] && [ "$directory/$attachments" -ef "$2" ] && [ -f "$directory/$manifest" ] ||
  fail_restore 'Expected a matching database, attachment archive and SHA-256 manifest in the same directory.'
work=$(mktemp -d)
cleanup_restore() {
  rm -f -- "$work/check" "$work/entries" "$work/rows" "$work/expected" "$work/supplied"
  rmdir -- "$work"
}
trap cleanup_restore EXIT
trap 'exit 1' HUP INT TERM
# Generate the expected manifest for exactly these two files. Never follow
# arbitrary filenames found inside a supplied checksum file.
(cd "$directory" && sha256sum --binary "$database" "$attachments") > "$work/check"
# GNU sha256sum uses a space for text and '*' for binary. Both markers
# occur for the same bytes on different hosts. The two names are restricted above.
sed 's/ [*]/  /' "$work/check" > "$work/expected"
sed 's/ [*]/  /' "$directory/$manifest" > "$work/supplied"
cmp -s "$work/supplied" "$work/expected" || fail_restore 'Backup checksum mismatch.'
LC_ALL=C tar -tvzf - < "$directory/$attachments" > "$work/entries"
LC_ALL=C awk '
  /^d/ && $NF == "./" {next}
  /^-/ && $NF ~ /^\.\/[A-Fa-f0-9-]+\.webp$/ && NF == 6 {next}
  {exit 1}
' "$work/entries" || fail_restore 'Expected a flat archive of regular WebP attachments.'

# createdb must succeed. Never fall back to an existing database.
docker compose exec -T db sh -ec '
  [ "$1" != "$POSTGRES_DB" ] || exit 2
  exec createdb --username "$POSTGRES_USER" "$1"
' sh "$restore_db"
docker compose exec -T db sh -ec '
  exec pg_restore --no-owner --no-privileges --single-transaction --exit-on-error --username "$POSTGRES_USER" --dbname "$1"
' sh "$restore_db" < "$1"
# Also invalidate sessions from backups created by older versions.
docker compose exec -T db sh -ec '
  exec psql -X --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$1" --command "DELETE FROM public.user_sessions"
' sh "$restore_db"
docker compose exec -T app sh -ec '
  target="$UPLOAD_DIR/restore-$1"
  mkdir -m 700 "$target"
  cd "$target"
  exec tar --no-same-owner --no-same-permissions --keep-old-files -xzf -
' sh "$restore_db" < "$directory/$attachments"
attachment_rows "$restore_db" > "$work/rows"
check_attachments "$restore_db" < "$work/rows"
printf 'Verified isolated database %s and uploads/restore-%s. Sign in again after a planned cutover. The live database and uploads were not switched.\n' "$restore_db" "$restore_db"
