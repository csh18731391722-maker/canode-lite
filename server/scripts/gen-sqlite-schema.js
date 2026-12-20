// 由 prisma/schema.prisma（MySQL）生成同构 SQLite schema：只换 provider 与 client 输出目录。
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'prisma', 'schema.prisma');
const dst = path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma');
let text = fs.readFileSync(src, 'utf8');
text = text.replace('provider = "mysql"', 'provider = "sqlite"');
text = text.replace(/\s+@db\.Text/g, ''); // SQLite 无 TEXT 长度修饰，String 本身不限长
text = text.replace(/\s+@db\.VarChar\(\d+\)/g, ''); // SQLite 无 VARCHAR 长度，长度口径由应用层校验
text = text.replace(
  'generator client {\n  provider = "prisma-client-js"\n}',
  'generator client {\n  provider = "prisma-client-js"\n  output   = "../generated/prisma-sqlite"\n}'
);
text = '// 自动生成，勿手改：node scripts/gen-sqlite-schema.js\n' + text;
fs.writeFileSync(dst, text);
console.log('wrote', dst);
