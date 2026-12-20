// 创建/重置签发台平台管理员。口令只从环境变量读，不写死进仓库、不回显：
//   PLATFORM_ADMIN_USERNAME（默认 platform） PLATFORM_ADMIN_PASSWORD（必填）
//   PLATFORM_ADMIN_NAME（可选显示名）
// 幂等：账号已存在则更新密码并启用。
const { prisma } = require('../src/db');
const { hashPassword } = require('../src/auth');

async function main() {
  const username = process.env.PLATFORM_ADMIN_USERNAME || 'platform';
  const password = process.env.PLATFORM_ADMIN_PASSWORD;
  if (!password || password.length < 8) {
    console.error('缺少 PLATFORM_ADMIN_PASSWORD（至少 8 位），中止');
    process.exit(1);
  }
  const displayName = process.env.PLATFORM_ADMIN_NAME || '平台管理员';
  const existing = await prisma.platformUser.findUnique({ where: { username } });
  if (existing) {
    await prisma.platformUser.update({
      where: { id: existing.id },
      data: { passwordHash: hashPassword(password), displayName, enabled: true },
    });
    console.log(`platform admin updated: ${username}`);
  } else {
    await prisma.platformUser.create({
      data: { username, displayName, passwordHash: hashPassword(password) },
    });
    console.log(`platform admin created: ${username}`);
  }
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e.message);
  await prisma.$disconnect();
  process.exit(1);
});
