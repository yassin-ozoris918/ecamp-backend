#!/usr/bin/env bash
# One-time repair for a database that was created without Prisma's migration history
# (e.g. with `prisma db push`), where `prisma migrate deploy` now fails with P3009/P3018
# on 20260620052453_init ("type \"Role\" already exists").
#
# What it does, in order, stopping at the first problem:
#   1. backs up the database (pg_dump) — required
#   2. clears the failed record of the init migration
#   3. works out what the database is missing compared with prisma/schema.prisma
#      and STOPS if that would drop a table or a column (shows it to you instead)
#   4. after you confirm, adds the missing tables / columns / indexes
#   5. records every migration as applied, so future `migrate deploy` runs only new ones
#   6. re-runs the data steps that matter: access sources, and "all existing lectures published"
#   7. shows `prisma migrate status`
#
# Run from the backend folder:   bash scripts/repair-migration-history.sh
set -euo pipefail

cd "$(dirname "$0")/.."
[ -f prisma/schema.prisma ] || { echo "Run this from the backend repo."; exit 1; }

DB="${DATABASE_URL:-$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"' | tr -d "'")}"
[ -n "$DB" ] || { echo "DATABASE_URL not found in .env"; exit 1; }
export DATABASE_URL="$DB"
PGURL="${DB%%\?*}"   # psql/pg_dump don't accept Prisma's ?schema=… parameter
# Migrations up to this one are matched by the schema diff below and only recorded; newer ones
# (added after this script) are applied normally by `migrate deploy` at the end.
LAST_BASELINE=20261128090000_lecture_publish

echo "== 1/7 Backup"
command -v pg_dump >/dev/null || { echo "pg_dump is not installed (apt install postgresql-client). Stopping: no backup, no changes."; exit 1; }
BACKUP=~/ecamp-backup-$(date +%F-%H%M%S).dump
pg_dump "$PGURL" -Fc -f "$BACKUP"
ls -lh "$BACKUP"

echo "== 2/7 Clear the failed init record"
npx prisma migrate resolve --rolled-back 20260620052453_init || true

echo "== 3/7 What is the database missing?"
npx prisma migrate diff --from-url "$DB" --to-schema-datamodel prisma/schema.prisma --script > /tmp/ecamp-missing.sql
grep -vE '^\s*(--|$)' /tmp/ecamp-missing.sql > /tmp/ecamp-missing.clean || true
if [ ! -s /tmp/ecamp-missing.clean ]; then
  echo "Nothing missing: the database already matches the code."
else
  echo "--- statements to apply ($(grep -c ';' /tmp/ecamp-missing.clean) total):"
  grep -E '^\s*(CREATE|ALTER|DROP)' /tmp/ecamp-missing.sql | sed 's/^/   /' || true
  if grep -qiE 'DROP TABLE|DROP COLUMN|DROP TYPE' /tmp/ecamp-missing.sql; then
    echo
    echo "STOP: the difference would DROP a table, a column or a type (possible data loss):"
    grep -niE 'DROP TABLE|DROP COLUMN|DROP TYPE' /tmp/ecamp-missing.sql
    echo "Nothing was applied. Send this output to your developer. Full SQL: /tmp/ecamp-missing.sql"
    exit 2
  fi
  echo
  read -r -p "== 4/7 Apply these changes to the live database? [y/N] " ok
  [ "$ok" = "y" ] || [ "$ok" = "Y" ] || { echo "Stopped. Nothing applied (backup: $BACKUP)."; exit 3; }
  npx prisma db execute --file /tmp/ecamp-missing.sql --schema prisma/schema.prisma
  echo "applied."
fi

echo "== 5/7 Record every migration up to $LAST_BASELINE as applied"
for m in $(ls -1 prisma/migrations | grep -vE '\.sql$|\.toml$' | awk -v last="$LAST_BASELINE" '$0 <= last'); do
  npx prisma migrate resolve --applied "$m" >/dev/null 2>&1 && echo "   recorded $m" || echo "   already recorded $m"
done

echo "== 6/7 Data steps"
cat > /tmp/ecamp-data.sql <<'SQL'
-- Where each lecture access came from (from 20261124090000_lecture_lock_and_access_source; safe to repeat)
UPDATE "StudentLectureAccess" sla SET "source" = 'DEMO'
FROM "User" u WHERE u."id" = sla."studentId" AND u."isDemo" = true AND sla."source" <> 'DEMO';
UPDATE "StudentLectureAccess" sla SET "source" = 'CODE'
WHERE sla."source" = 'COURSE'
  AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = sla."studentId" AND u."isDemo" = true)
  AND EXISTS (SELECT 1 FROM "ActivationCode" ac WHERE ac."studentId" = sla."studentId" AND ac."redeemedLectureId" = sla."lectureId" AND ac."status" = 'REDEEMED');
UPDATE "StudentLectureAccess" sla SET "source" = 'FREE'
FROM "Lecture" l JOIN "Course" c ON c."id" = l."courseId"
WHERE l."id" = sla."lectureId" AND sla."source" = 'COURSE' AND c."isFree" = true
  AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = sla."studentId" AND u."isDemo" = true)
  AND NOT EXISTS (SELECT 1 FROM "StudentCourseAccess" ca WHERE ca."studentId" = sla."studentId" AND ca."courseId" = l."courseId");
UPDATE "StudentLectureAccess" sla SET "source" = 'ADMIN'
FROM "Lecture" l
WHERE l."id" = sla."lectureId" AND sla."source" = 'COURSE'
  AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = sla."studentId" AND u."isDemo" = true)
  AND NOT EXISTS (SELECT 1 FROM "StudentCourseAccess" ca WHERE ca."studentId" = sla."studentId" AND ca."courseId" = l."courseId")
  AND NOT EXISTS (SELECT 1 FROM "Course" c WHERE c."id" = l."courseId" AND c."isFree" = true);
-- Every existing lecture stays visible to students (from 20261128090000_lecture_publish)
UPDATE "Lecture" SET "isPublished" = true WHERE "isPublished" = false;
SQL
npx prisma db execute --file /tmp/ecamp-data.sql --schema prisma/schema.prisma
echo "done."

echo "== 7/7 Newer migrations, then status"
npx prisma migrate deploy
npx prisma migrate status || true
echo
echo "Finished. Backup kept at: $BACKUP"
echo "Next: npx prisma generate && npm run build, then restart the backend."
