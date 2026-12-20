// Lite 签发台：平台管理员专用（独立 PlatformUser 表 + typ=platform 的 JWT）。
// 入口由部署方自己的签发台前端经反向代理调用本接口（开源版不含签发台前端，见 README）。
// 生产环境设 LITE_CONSOLE_PROXY_SECRET 后，本接口只接受带该共享密钥头的反代请求，
// 直连调平台接口一律拒绝（密钥只存服务器配置，不入仓库）。
// 门店 admin/员工账号与签发台完全隔离：门店 token 调签发接口一律 401/403，签发 token 也进不了门店接口。
const crypto = require('crypto');
const { prisma, orgAccessStatus } = require('./core');
const { hashPassword, verifyPassword, signJwt, verifyJwt } = require('./auth');
const { ApiError, bad, notFound, LIMITS, checkLen, parsePage } = require('./util');
const { applyPresets } = require('./presets');

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const DAY = 24 * 3600 * 1000;

// 来源校验：设了共享密钥就必须带对密钥头（签发台反代时注入），未设时仅本地开发/测试放行
function requireConsoleSource(req, res, next) {
  const secret = process.env.LITE_CONSOLE_PROXY_SECRET || '';
  if (!secret) return next();
  const got = String(req.headers['x-console-proxy-secret'] || '');
  const a = Buffer.from(got);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return next(new ApiError(403, 'CONSOLE_ONLY', '平台接口仅接受签发台反向代理请求，请通过签发台操作'));
  }
  return next();
}

async function requirePlatform(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = verifyJwt(token);
    if (!payload || payload.typ !== 'platform') {
      throw new ApiError(403, 'PLATFORM_ONLY', '签发台仅限平台管理员，门店账号无权访问');
    }
    const user = await prisma.platformUser.findUnique({ where: { id: payload.platformUserId } });
    if (!user || !user.enabled) throw new ApiError(401, 'UNAUTHORIZED', '平台账号不存在或已停用');
    req.platformUser = user;
    next();
  } catch (e) { next(e); }
}

function publicPlatformUser(u) {
  return { id: u.id, username: u.username, displayName: u.displayName };
}

async function platformAudit(tx, req, action, organizationId, detail) {
  await tx.platformAuditLog.create({
    data: {
      actorId: req.platformUser.id,
      actorName: req.platformUser.displayName || req.platformUser.username,
      action,
      organizationId: organizationId || null,
      detail: detail || '',
    },
  });
}

// 初始密码：去掉易混字符，10 位
function genPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 10; i++) out += chars[crypto.randomInt(chars.length)];
  return out;
}

function parseDate(v, label) {
  if (v == null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw bad(`${label}不合法，请重新选择日期`);
  return d;
}

function parseAmountCents(v) {
  if (v == null || v === '') return null; // 台账金额可空，定价未拍板不写死
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw bad('台账金额必须是非负整数（分）');
  return n;
}

function orgView(o, counts = {}) {
  const status = orgAccessStatus(o);
  const daysLeft = o.subscriptionExpiresAt
    ? Math.ceil((new Date(o.subscriptionExpiresAt) - Date.now()) / DAY) : null;
  return {
    id: o.id, slug: o.slug, name: o.name, phone: o.phone, address: o.address,
    contactName: o.contactName, contactPhone: o.contactPhone,
    plan: o.subscriptionPlan,
    startsAt: o.subscriptionStartsAt || o.createdAt,
    expiresAt: o.subscriptionExpiresAt,
    amountCents: o.subscriptionAmountCents,
    status, // active | expiring（30天内）| expired | disabled
    daysLeft,
    note: o.note,
    createdAt: o.createdAt,
    userCount: counts.userCount ?? 0,
    customerCount: counts.customerCount ?? 0,
    orderCount: counts.orderCount ?? 0,
    adminUsername: counts.adminUsername || '',
  };
}

async function countsFor(orgIds) {
  if (!orgIds.length) return {};
  const [users, customers, orders, admins] = await Promise.all([
    prisma.user.groupBy({ by: ['organizationId'], where: { organizationId: { in: orgIds } }, _count: { _all: true } }),
    prisma.customer.groupBy({ by: ['organizationId'], where: { organizationId: { in: orgIds } }, _count: { _all: true } }),
    prisma.order.groupBy({ by: ['organizationId'], where: { organizationId: { in: orgIds } }, _count: { _all: true } }),
    prisma.user.findMany({
      where: { organizationId: { in: orgIds }, role: 'admin' },
      select: { organizationId: true, username: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const out = {};
  for (const id of orgIds) out[id] = { userCount: 0, customerCount: 0, orderCount: 0, adminUsername: '' };
  for (const r of users) out[r.organizationId].userCount = r._count._all;
  for (const r of customers) out[r.organizationId].customerCount = r._count._all;
  for (const r of orders) out[r.organizationId].orderCount = r._count._all;
  for (const a of admins) if (!out[a.organizationId].adminUsername) out[a.organizationId].adminUsername = a.username;
  return out;
}

function registerPlatform(app) {
  app.use('/api/platform', requireConsoleSource);
  // ---------- 平台登录 ----------
  app.post('/api/platform/login', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) throw bad('请输入平台账号和密码');
    const user = await prisma.platformUser.findUnique({ where: { username: String(username) } });
    if (!user || !user.enabled || !verifyPassword(password, user.passwordHash)) {
      throw new ApiError(401, 'LOGIN_FAILED', '平台账号或密码不正确');
    }
    const token = signJwt({ typ: 'platform', platformUserId: user.id }, 12 * 3600);
    res.json({ token, user: publicPlatformUser(user) });
  }));

  app.get('/api/platform/me', requirePlatform, wrap(async (req, res) => {
    res.json({ user: publicPlatformUser(req.platformUser) });
  }));

  // ---------- 客户列表（分页搜索，临期标红由前端按 status=expiring 呈现） ----------
  app.get('/api/platform/organizations', requirePlatform, wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const status = String(req.query.status || '').trim();
    const where = {};
    if (q) {
      const adminOrgs = await prisma.user.findMany({
        where: { role: 'admin', username: { contains: q } },
        select: { organizationId: true }, take: 500,
      });
      where.OR = [
        { name: { contains: q } },
        { contactName: { contains: q } },
        { contactPhone: { contains: q } },
        { phone: { contains: q } },
        ...(adminOrgs.length ? [{ id: { in: [...new Set(adminOrgs.map((x) => x.organizationId))] } }] : []),
      ];
    }
    const now = new Date();
    const in30 = new Date(now.getTime() + 30 * DAY);
    if (status === 'disabled') where.status = 'disabled';
    else if (status === 'expired') { where.status = { not: 'disabled' }; where.subscriptionExpiresAt = { lte: now }; }
    else if (status === 'expiring') { where.status = { not: 'disabled' }; where.subscriptionExpiresAt = { gt: now, lte: in30 }; }
    else if (status === 'active') {
      where.status = { not: 'disabled' };
      where.OR = [...(where.OR || []), { subscriptionExpiresAt: null }, { subscriptionExpiresAt: { gt: in30 } }];
      // 搜索 OR 与状态 OR 并存时用 AND 包裹，避免互相覆盖
      if (q) {
        const searchOr = where.OR.slice(0, where.OR.length - 2);
        const statusOr = where.OR.slice(-2);
        delete where.OR;
        where.AND = [{ OR: searchOr }, { OR: statusOr }];
      }
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, orgs] = await Promise.all([
      prisma.organization.count({ where }),
      prisma.organization.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
    ]);
    const counts = await countsFor(orgs.map((o) => o.id));
    res.json({ items: orgs.map((o) => orgView(o, counts[o.id])), total, page, pageSize });
  }));

  // ---------- 开通新客户：一键建租户 + 门店 + admin（手机号登录） ----------
  app.post('/api/platform/organizations', requirePlatform, wrap(async (req, res) => {
    const b = req.body || {};
    const storeName = String(b.storeName || '').trim();
    const contactName = String(b.contactName || '').trim();
    const contactPhone = String(b.contactPhone || '').trim();
    const adminUsername = String(b.adminUsername || contactPhone).trim();
    if (!storeName) throw bad('门店名称不能为空');
    if (!/^1\d{10}$/.test(adminUsername)) throw bad('admin 账号须为 11 位手机号（默认用联系人电话）');
    checkLen(storeName, '门店名称', LIMITS.storeName);
    checkLen(contactName, '联系人', 100);
    checkLen(contactPhone, '联系人电话', LIMITS.phone);
    checkLen(b.address || '', '门店地址', LIMITS.address);
    // 登录按用户名全局找账号：admin 手机号全平台唯一，避免同号多店登录串店
    const dup = await prisma.user.findFirst({ where: { username: adminUsername } });
    if (dup) throw bad(`手机号 ${adminUsername} 已被其他门店用作登录账号，请换一个号码开通`);
    const startsAt = parseDate(b.startsAt, '开通日期') || new Date();
    const expiresAt = parseDate(b.expiresAt, '到期日期') || new Date(startsAt.getTime() + 365 * DAY);
    if (expiresAt <= startsAt) throw bad('到期日期必须晚于开通日期');
    const amountCents = parseAmountCents(b.amountCents);
    const initialPassword = b.initialPassword ? String(b.initialPassword) : genPassword();
    if (initialPassword.length < 6) throw bad('初始密码至少 6 位');
    const withPresets = b.withPresets !== false; // 默认带开业预置目录，可选空店

    const result = await prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: {
          slug: `lite-${crypto.randomBytes(5).toString('hex')}`,
          name: storeName,
          phone: String(b.phone || contactPhone || ''),
          address: String(b.address || ''),
          receiptHeader: storeName,
          prescriptionHeader: `${storeName}处方笺`,
          subscriptionPlan: String(b.plan || 'lite'),
          subscriptionStartsAt: startsAt,
          subscriptionExpiresAt: expiresAt,
          subscriptionAmountCents: amountCents,
          contactName, contactPhone,
          status: 'active',
          note: String(b.note || ''),
        },
      });
      const admin = await tx.user.create({
        data: {
          organizationId: org.id, username: adminUsername,
          displayName: contactName || '店长', role: 'admin',
          passwordHash: hashPassword(initialPassword),
        },
      });
      let presetResult = null;
      if (withPresets) presetResult = await applyPresets(tx, org.id);
      await platformAudit(tx, req, '开通客户', org.id,
        `${storeName}，admin ${adminUsername}，订阅 ${startsAt.toISOString().slice(0, 10)} 至 ${expiresAt.toISOString().slice(0, 10)}${amountCents != null ? `，台账 ${(amountCents / 100).toFixed(2)} 元` : ''}${withPresets ? '，带预置目录' : '，空店'}`);
      return { org, admin, presetResult };
    });

    res.status(201).json({
      organization: orgView(result.org, { userCount: 1, adminUsername }),
      login: { username: adminUsername, initialPassword },
      presets: result.presetResult,
    });
  }));

  async function getOrg(id) {
    const org = await prisma.organization.findUnique({ where: { id } });
    if (!org) throw notFound('客户不存在');
    return org;
  }

  // ---------- 修改门店联系信息 / 套餐 / 备注 / 台账金额 ----------
  app.patch('/api/platform/organizations/:id', requirePlatform, wrap(async (req, res) => {
    const org = await getOrg(req.params.id);
    const b = req.body || {};
    const data = {};
    const changed = [];
    if (b.storeName != null) { checkLen(b.storeName, '门店名称', LIMITS.storeName); data.name = String(b.storeName).trim(); changed.push('门店名称'); }
    if (b.contactName != null) { checkLen(b.contactName, '联系人', 100); data.contactName = String(b.contactName); changed.push('联系人'); }
    if (b.contactPhone != null) { checkLen(b.contactPhone, '联系人电话', LIMITS.phone); data.contactPhone = String(b.contactPhone); changed.push('联系人电话'); }
    if (b.phone != null) { checkLen(b.phone, '门店电话', LIMITS.phone); data.phone = String(b.phone); changed.push('门店电话'); }
    if (b.address != null) { checkLen(b.address, '门店地址', LIMITS.address); data.address = String(b.address); changed.push('门店地址'); }
    if (b.plan != null) { data.subscriptionPlan = String(b.plan); changed.push('套餐'); }
    if (b.note != null) { data.note = String(b.note); changed.push('备注'); }
    if ('amountCents' in b) { data.subscriptionAmountCents = parseAmountCents(b.amountCents); changed.push('台账金额'); }
    if (!changed.length) throw bad('没有要修改的内容');
    const updated = await prisma.$transaction(async (tx) => {
      const o = await tx.organization.update({ where: { id: org.id }, data });
      await platformAudit(tx, req, '修改客户信息', org.id, `${org.name}：${changed.join('、')}`);
      return o;
    });
    const counts = await countsFor([org.id]);
    res.json({ organization: orgView(updated, counts[org.id]) });
  }));

  // ---------- 续费：从到期日（已过期从今天）往后延，默认 12 个月 ----------
  app.post('/api/platform/organizations/:id/renew', requirePlatform, wrap(async (req, res) => {
    const org = await getOrg(req.params.id);
    const b = req.body || {};
    const explicit = parseDate(b.expiresAt, '新到期日期');
    let expiresAt = explicit;
    if (!expiresAt) {
      const months = b.months == null ? 12 : Number(b.months);
      if (!Number.isInteger(months) || months <= 0 || months > 120) throw bad('续费月数须为 1-120 的整数');
      const base = org.subscriptionExpiresAt && new Date(org.subscriptionExpiresAt) > new Date()
        ? new Date(org.subscriptionExpiresAt) : new Date();
      expiresAt = new Date(base);
      expiresAt.setMonth(expiresAt.getMonth() + months);
    }
    if (expiresAt <= new Date()) throw bad('新到期日期必须晚于今天');
    const amountCents = 'amountCents' in b ? parseAmountCents(b.amountCents) : undefined;
    const updated = await prisma.$transaction(async (tx) => {
      const o = await tx.organization.update({
        where: { id: org.id },
        data: {
          subscriptionExpiresAt: expiresAt,
          ...(amountCents !== undefined ? { subscriptionAmountCents: amountCents } : {}),
          ...(b.plan != null ? { subscriptionPlan: String(b.plan) } : {}),
        },
      });
      await platformAudit(tx, req, '续费', org.id,
        `${org.name} 续费至 ${expiresAt.toISOString().slice(0, 10)}${amountCents != null ? `，台账 ${(amountCents / 100).toFixed(2)} 元` : ''}${b.note ? `，${b.note}` : ''}`);
      return o;
    });
    const counts = await countsFor([org.id]);
    res.json({ organization: orgView(updated, counts[org.id]) });
  }));

  // ---------- 停用 / 恢复（数据保留，停用后门店账号不能登录） ----------
  app.post('/api/platform/organizations/:id/disable', requirePlatform, wrap(async (req, res) => {
    const org = await getOrg(req.params.id);
    if (org.status === 'disabled') throw bad('该客户已是停用状态');
    const updated = await prisma.$transaction(async (tx) => {
      const o = await tx.organization.update({ where: { id: org.id }, data: { status: 'disabled' } });
      await platformAudit(tx, req, '停用客户', org.id, `${org.name} 已停用（数据保留）${req.body?.note ? `：${req.body.note}` : ''}`);
      return o;
    });
    const counts = await countsFor([org.id]);
    res.json({ organization: orgView(updated, counts[org.id]) });
  }));

  app.post('/api/platform/organizations/:id/enable', requirePlatform, wrap(async (req, res) => {
    const org = await getOrg(req.params.id);
    if (org.status !== 'disabled') throw bad('该客户未停用，无需恢复');
    const updated = await prisma.$transaction(async (tx) => {
      const o = await tx.organization.update({ where: { id: org.id }, data: { status: 'active' } });
      await platformAudit(tx, req, '恢复客户', org.id, `${org.name} 已恢复开通`);
      return o;
    });
    const counts = await countsFor([org.id]);
    res.json({ organization: orgView(updated, counts[org.id]) });
  }));

  // ---------- 重置 admin 密码（新密码只返回这一次） ----------
  app.post('/api/platform/organizations/:id/reset-admin-password', requirePlatform, wrap(async (req, res) => {
    const org = await getOrg(req.params.id);
    const admin = await prisma.user.findFirst({
      where: { organizationId: org.id, role: 'admin' }, orderBy: { createdAt: 'asc' },
    });
    if (!admin) throw notFound('该客户没有 admin 账号');
    const newPassword = req.body?.password ? String(req.body.password) : genPassword();
    if (newPassword.length < 6) throw bad('新密码至少 6 位');
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: admin.id },
        data: { passwordHash: hashPassword(newPassword), enabled: true, settingsFailCount: 0, settingsLockedUntil: null },
      });
      await platformAudit(tx, req, '重置admin密码', org.id, `${org.name} admin ${admin.username} 密码已重置`);
    });
    res.json({ login: { username: admin.username, initialPassword: newPassword } });
  }));

  // ---------- 签发台操作留痕 ----------
  app.get('/api/platform/audit-logs', requirePlatform, wrap(async (req, res) => {
    const where = {};
    if (req.query.organizationId) where.organizationId = String(req.query.organizationId);
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, logs] = await Promise.all([
      prisma.platformAuditLog.count({ where }),
      prisma.platformAuditLog.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
    ]);
    const orgIds = [...new Set(logs.map((l) => l.organizationId).filter(Boolean))];
    const orgs = orgIds.length
      ? await prisma.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } }) : [];
    const nameMap = Object.fromEntries(orgs.map((o) => [o.id, o.name]));
    res.json({
      items: logs.map((l) => ({ ...l, organizationName: nameMap[l.organizationId] || '' })),
      total, page, pageSize,
    });
  }));
}

module.exports = { registerPlatform, requirePlatform, requireConsoleSource };
