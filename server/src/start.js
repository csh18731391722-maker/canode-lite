// 先加载同目录 .env（不覆盖已注入的环境变量），确保 JWT_SECRET 等生效
const fs = require('fs');
const path = require('path');
try {
  const envPath = path.join(__dirname, '..', '.env');
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const { createApp } = require('./app');

const port = Number(process.env.PORT || 4173);
createApp().listen(port, () => {
  console.log(`canode-lite-v3 server listening on ${port}`);
});
