#!/bin/sh
set -e
cd /app/server
npx prisma migrate deploy --schema prisma/schema.prisma
if [ -n "$SEED_ADMIN_PASSWORD" ]; then
  npm run seed
fi
if [ -n "$PLATFORM_ADMIN_PASSWORD" ]; then
  node scripts/create-platform-admin.js
fi
exec node src/start.js
