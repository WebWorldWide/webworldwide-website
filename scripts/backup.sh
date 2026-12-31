#!/bin/bash
# Web World Wide — Nightly Backup Script
# Dumps DBs, encrypts secrets, and pushes to a private GitHub repo.
#
# Restart any service stopped for backup, and only publish a snapshot when
# the CMS database has been captured and verified.

set -euo pipefail

# Configuration
APP_DIR="${WWWIDE_APP_DIR:-/opt/web-world-wide}"
BACKUP_REPO_DIR="${WWWIDE_BACKUP_DIR:-/opt/www-blog-backups}"
SCRIPT_DIR="$APP_DIR/scripts"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)

# A backup may briefly stop stateful services. Wait for any deploy/publish to
# finish, and keep the watchdog or another maintenance run out until restart.
# shellcheck source=scripts/_operation-lock.sh
. "$SCRIPT_DIR/_operation-lock.sh"
acquire_wwwide_operation_lock "$APP_DIR" wait 300

# Git auth: token lives in docker/.env (0600). The repos' credential
# helper reads $GH_TOKEN — see .git/config credential.helper.
GH_TOKEN="$(grep -m1 '^GH_TOKEN=' "$APP_DIR/docker/.env" 2>/dev/null | cut -d= -f2- || true)"
export GH_TOKEN

echo "Starting backup at $(date)"

# Ensure backup repo exists locally
if [ ! -d "$BACKUP_REPO_DIR/.git" ]; then
    echo "ERROR: Backup repository not found at $BACKUP_REPO_DIR"
    echo "Please run 'git clone <your-backup-repo-url> $BACKUP_REPO_DIR' first."
    exit 1
fi

cd "$APP_DIR/docker"

# Whatever happens below, never leave a service stopped.
STOPPED_SERVICES=""
CMS_TEMP=""
cleanup() {
    if [ -n "$STOPPED_SERVICES" ]; then
        # shellcheck disable=SC2086 # intentional word-splitting of service names
        docker compose start $STOPPED_SERVICES || true
    fi
    if [ -n "$CMS_TEMP" ]; then
        rm -f -- "$CMS_TEMP"
    fi
}
trap cleanup EXIT

# 1. Backup Umami PostgreSQL.
# --clean --if-exists prepends DROP statements so the dump restores cleanly
# over an already-populated database (idempotent re-restore), not just into
# an empty one. See restore.sh.
echo "Dumping Umami database..."
docker compose exec -T postgres pg_dump -U umami --clean --if-exists umami > "$BACKUP_REPO_DIR/umami_backup.sql"

# 2. Compress the SQL dump
echo "Compressing Umami dump..."
gzip -f "$BACKUP_REPO_DIR/umami_backup.sql"

# 3. Backup Remark42 BoltDB (brief stop for data consistency).
# `docker cp` reads from the container filesystem (works while stopped)
# — never reach into /var/lib/docker/volumes, whose layout is not ours.
# Copy the WHOLE data dir: the bolt store is per-site ({site}.db) and
# created lazily, so on a fresh container the file may not exist yet —
# a missing store must warn and continue, never abort the script
# (the 2026-06 incident, second verse).
if docker ps -a --format '{{.Names}}' | grep -x 'remark42' >/dev/null; then
    echo "Backing up Remark42..."
    docker compose stop remark42
    STOPPED_SERVICES="$STOPPED_SERVICES remark42"
    if docker cp remark42:/srv/var "$BACKUP_REPO_DIR/remark42_var.tmp" 2>/dev/null; then
        rm -rf "$BACKUP_REPO_DIR/remark42_var"
        mv "$BACKUP_REPO_DIR/remark42_var.tmp" "$BACKUP_REPO_DIR/remark42_var"
    else
        echo "WARNING: could not copy remark42 /srv/var (fresh store?) — skipping its backup."
        rm -rf "$BACKUP_REPO_DIR/remark42_var.tmp"
    fi
    docker compose start remark42
    STOPPED_SERVICES="${STOPPED_SERVICES// remark42/}"
else
    echo "WARNING: remark42 container not found — skipping its backup."
fi

# 4. SQLite's online backup API includes committed WAL changes in a standalone
# database. Verify it in the container before streaming it to a private file.
echo "Backing up CMS Auth DB online..."
CMS_TEMP=$(mktemp "$BACKUP_REPO_DIR/.cms-auth.XXXXXX")
if ! docker compose exec -T cms node - > "$CMS_TEMP" <<'NODE'
const Database = require('better-sqlite3');
const { createReadStream, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');

async function backup() {
  const directory = mkdtempSync(join(tmpdir(), 'cms-backup-'));
  const snapshot = join(directory, 'auth.db');
  try {
    const source = new Database(process.env.AUTH_DB_PATH || '/app/data/auth.db', {
      readonly: true,
      fileMustExist: true,
    });
    try {
      await source.backup(snapshot);
    } finally {
      source.close();
    }

    const copy = new Database(snapshot, { fileMustExist: true });
    try {
      if (copy.pragma('journal_mode = DELETE', { simple: true }) !== 'delete' ||
          copy.pragma('quick_check', { simple: true }) !== 'ok') {
        throw new Error('SQLite snapshot verification failed');
      }
    } finally {
      copy.close();
    }
    await pipeline(createReadStream(snapshot), process.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

backup().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
NODE
then
    echo "ERROR: CMS database backup failed; keeping the previous snapshot." >&2
    exit 1
fi
if [ ! -s "$CMS_TEMP" ]; then
    echo "ERROR: CMS database backup was empty; keeping the previous snapshot." >&2
    exit 1
fi
mv -- "$CMS_TEMP" "$BACKUP_REPO_DIR/cms_auth_backup.db"
CMS_TEMP=""
# Remove sidecars left by older versions. Applying a foreign WAL can corrupt
# a restored database.
rm -f -- "$BACKUP_REPO_DIR/cms_auth_backup.db-wal" "$BACKUP_REPO_DIR/cms_auth_backup.db-shm"

# 5. Backup Secrets (.env) using Age encryption
# Note: You should have an age keypair. Public key is in the backup repo, private key is kept safe elsewhere.
if [ -f "$BACKUP_REPO_DIR/public.key" ]; then
    echo "Encrypting .env..."
    age -R "$BACKUP_REPO_DIR/public.key" -o "$BACKUP_REPO_DIR/env_backup.enc" .env
else
    echo "WARNING: $BACKUP_REPO_DIR/public.key not found. Not backing up .env"
fi

# 6. Encrypt the data set, then commit + push ONLY ciphertext to GitHub.
# The plaintext dumps (analytics DB, comments, CMS auth DB with password hashes
# and passkeys) stay on this disk, git-ignored; GitHub only ever receives
# snapshot.tar.age, decryptable solely with the offline age private key.
cd "$BACKUP_REPO_DIR"
PLAINTEXT=(umami_backup.sql.gz remark42_var cms_auth_backup.db cms_auth_backup.db-wal cms_auth_backup.db-shm)
for f in "${PLAINTEXT[@]}"; do
    grep -qxF "/$f" .gitignore 2>/dev/null || echo "/$f" >> .gitignore
done
if [ ! -f public.key ]; then
    echo "ERROR: $BACKUP_REPO_DIR/public.key missing — refusing to push an unencrypted backup."
    exit 1
fi
present=()
for f in "${PLAINTEXT[@]}"; do [ -e "$f" ] && present+=("$f"); done
tar -cf - "${present[@]}" | age -R public.key -o snapshot.tar.age.tmp
mv snapshot.tar.age.tmp snapshot.tar.age
# Stop tracking any plaintext a previous version of this script committed.
git rm -r -q --cached --ignore-unmatch -- "${PLAINTEXT[@]}" >/dev/null

# Identity is passed inline — the cron may run as a user with no git identity.
echo "Pushing encrypted snapshot to GitHub..."
git add -A
if git diff --cached --quiet; then
    echo "Nothing new to back up."
else
    git -c user.name="Web World Wide Backup" -c user.email="backups@webworldwide.online" \
        commit -q -m "Automated backup: $TIMESTAMP"
    git push origin main
fi

echo "Backup completed successfully at $(date)"

# Phase 5e: write a marker file the admin dashboard reads to surface
# "Last backup: N hours ago". The docker/health directory is already mounted
# read-only at /app/health, so the container sees the root cron's marker too.
MARKER_DIR="${TE_STATE_DIR:-$APP_DIR/docker/health}"
mkdir -p "$MARKER_DIR"
date -u +"%Y-%m-%dT%H:%M:%SZ" > "$MARKER_DIR/.last_backup"
