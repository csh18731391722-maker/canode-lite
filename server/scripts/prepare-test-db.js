// 测试前准备：生成 SQLite schema + client，建全新测试库（test/test.db）。
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
execSync('node scripts/gen-sqlite-schema.js', { cwd: root, stdio: 'inherit' });
const dbFile = path.join(root, 'test', 'test.db');
for (const suffix of ['', '-journal', '-wal', '-shm']) {
  try { fs.unlinkSync(dbFile + suffix); } catch {}
}
const env = { ...process.env, DATABASE_URL: 'file:../test/test.db' };
execSync('npx prisma generate --schema prisma/schema.sqlite.prisma', { cwd: root, stdio: 'inherit', env });
execSync('npx prisma db push --schema prisma/schema.sqlite.prisma --skip-generate', { cwd: root, stdio: 'inherit', env });
console.log('test db ready:', dbFile);
