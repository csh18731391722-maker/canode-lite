// DATABASE_URL 以 file: 开头走 SQLite 生成的 client（本地/测试），否则走 MySQL 的 @prisma/client。
const url = process.env.DATABASE_URL || '';
let PrismaClient;
if (url.startsWith('file:')) {
  PrismaClient = require('../generated/prisma-sqlite').PrismaClient;
} else {
  PrismaClient = require('@prisma/client').PrismaClient;
}
const prisma = new PrismaClient();
module.exports = { prisma };
