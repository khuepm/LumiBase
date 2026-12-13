#!/usr/bin/env bash
# Production database migration, run by release.yml over SSH before the CMS
# Worker is deployed (job `migrate-production-database`).
#
# Install on a host that can reach the production Postgres, as the forced
# command of the release key, so that key can run this script and nothing else:
#
#   install -m 0755 scripts/release/production-migrate.sh /usr/local/bin/lumibase-production-migrate
#   # ~/.ssh/authorized_keys of the deploy user, one line:
#   command="/usr/local/bin/lumibase-production-migrate",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 AAAA… lumibase-release-migrate
#
# The caller sends exactly `migrate <version>` (SSH_ORIGINAL_COMMAND). The
# database credentials stay on the host, in /etc/lumibase-migrate/env (0600):
#
#   DATABASE_URL=postgresql://<owner>:<password>@<host>:5432/<db>?sslmode=require
#   IMAGE_REPO=ghcr.io/khuepm/lumibase-cms        # optional, this is the default
#   PG_TOOLS_IMAGE=pgvector/pgvector:pg16         # optional, provides pg_dump
#   BACKUP_DIR=/data/backups/pre-migrate          # optional
#   BACKUP_KEEP=10                                # optional, dumps kept
#   NODE_TLS_REJECT_UNAUTHORIZED=0                # only for a self-signed server cert
#
# Steps: pull the released image, run its preflight; when migrations are
# pending, dump the database, then apply them with the image's own migrator.
# Any failure exits non-zero, which stops the Worker deploy.
set -euo pipefail

CONFIG=${LUMIBASE_MIGRATE_CONFIG:-/etc/lumibase-migrate/env}
REQUEST=${SSH_ORIGINAL_COMMAND:-${1:-} ${2:-}}

if [[ ! $REQUEST =~ ^migrate\ ([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
  echo "usage: migrate <major.minor.patch>" >&2
  exit 2
fi
VERSION=${BASH_REMATCH[1]}

[[ -r $CONFIG ]] || { echo "config $CONFIG not readable" >&2; exit 2; }
IMAGE_REPO=$(sed -n 's/^IMAGE_REPO=//p' "$CONFIG" | tail -1)
PG_TOOLS_IMAGE=$(sed -n 's/^PG_TOOLS_IMAGE=//p' "$CONFIG" | tail -1)
BACKUP_DIR=$(sed -n 's/^BACKUP_DIR=//p' "$CONFIG" | tail -1)
BACKUP_KEEP=$(sed -n 's/^BACKUP_KEEP=//p' "$CONFIG" | tail -1)
IMAGE="${IMAGE_REPO:-ghcr.io/khuepm/lumibase-cms}:${VERSION}"
PG_TOOLS_IMAGE=${PG_TOOLS_IMAGE:-pgvector/pgvector:pg16}
BACKUP_DIR=${BACKUP_DIR:-/data/backups/pre-migrate}
BACKUP_KEEP=${BACKUP_KEEP:-10}
[[ $BACKUP_KEEP =~ ^[0-9]+$ ]] || BACKUP_KEEP=10

DOCKER=(docker)
docker info >/dev/null 2>&1 || DOCKER=(sudo -n docker)

migrator() {
  "${DOCKER[@]}" run --rm --network host --env-file "$CONFIG" \
    --entrypoint /nodejs/bin/node "$IMAGE" /app/dist/migrate.cjs "$1"
}

echo "== image $IMAGE"
"${DOCKER[@]}" pull --quiet "$IMAGE"

echo "== preflight"
PREFLIGHT=$(migrator preflight 2>&1) || { echo "$PREFLIGHT"; echo "preflight failed" >&2; exit 1; }
grep '^\[migrate\]\|^  - ' <<<"$PREFLIGHT" || true

if grep -q 'Pending migrations: none' <<<"$PREFLIGHT"; then
  echo "== nothing to apply"
  exit 0
fi

echo "== backup"
mkdir -p "$BACKUP_DIR"
DUMP="$BACKUP_DIR/pre-$VERSION-$(date -u +%Y%m%dT%H%M%SZ).dump"
DB_URL=$(sed -n 's/^DATABASE_URL=//p' "$CONFIG" | tail -1)
# pg_dump's libpq does not read NODE_TLS_*; sslmode in the URL decides.
(umask 077; "${DOCKER[@]}" run --rm --network host -e PGCONNECT_TIMEOUT=15 \
  --entrypoint pg_dump "$PG_TOOLS_IMAGE" --format=custom --dbname="$DB_URL" >"$DUMP")
[[ -s $DUMP ]] || { echo "backup is empty: $DUMP" >&2; exit 1; }
echo "wrote $DUMP ($(stat -c %s "$DUMP") bytes)"
ls -1t "$BACKUP_DIR"/pre-*.dump 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | xargs -r rm -f --

echo "== apply"
LOG=$(mktemp)
trap 'rm -f "$LOG"' EXIT
status=0
migrator apply >"$LOG" 2>&1 || status=$?
# Postgres NOTICEs (objects that already exist, "skipping") are printed as
# objects; show the migrator's own lines only.
grep '^\[migrate\]' "$LOG" || true
if [[ $status -ne 0 ]]; then
  cat "$LOG" >&2
  echo "migration failed (exit $status); backup: $DUMP" >&2
  exit 1
fi

echo "== verify"
AFTER=$(migrator preflight 2>&1) || { echo "$AFTER" >&2; exit 1; }
grep -q 'Pending migrations: none' <<<"$AFTER" || { echo "$AFTER" >&2; echo "migrations still pending after apply" >&2; exit 1; }
echo "production database is at the schema of $VERSION"
