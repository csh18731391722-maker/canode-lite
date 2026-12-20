# Canode Lite v3 后端

Node + Express + Prisma。生产 MySQL，本地/测试 SQLite 同 schema（金额整数分、状态 String、不用 enum/Json/Decimal）。契约见 `../CONTRACT.md`，API 全部在 `/api` 前缀下，Bearer token，错误格式 `{error:{code,message}}`。

## 本地启动（SQLite，零配置演示）

```bash
cd server
npm install
npm run db:push:sqlite          # 生成 schema.sqlite.prisma + client，建 prisma/dev.db
DATABASE_URL="file:./dev.db" SEED_ADMIN_PASSWORD='你定的口令' npm run seed
DATABASE_URL="file:./dev.db" JWT_SECRET='本地随便一串' npm start   # 默认 4173
```

- SQLite 的 `file:` 路径相对 `prisma/` 目录解析，`file:./dev.db` 即 `prisma/dev.db`。
- 种子幂等：组织「阳光宠物诊所」+ admin/13800000001/13800000002 三账号 + 25 项预置目录（含驱虫滴剂 medical+retail、香波 grooming+retail 等多用途条目）+ 3 客户 4 宠物 + 储值/次卡/历史就诊·洗护·零售单 + 1 待接诊。口令只从 `SEED_ADMIN_PASSWORD`（必填）/`SEED_STAFF_PASSWORD`（可选，默认同 admin）读，不写死进仓库；重复跑不重复建、也不改已有口令。

## 测试

```bash
npm test
```

自动生成 SQLite schema、建全新 `test/test.db`、跑 `node --test test/*.test.js`（12 项：核心链路挂号→接诊→checkout→发药扣库存、挂单部分支付、储值本金优先/退卡只退本金/余额不足拒绝、次卡核销、零售扫码 422 拦截、进货行内建品、跨组织隔离、设置密码门连错 5 锁 15 分钟、账号上限 3、导入行级错误、预置幂等、日结与退款回库；支付/发药/核销/进货幂等均在内）。

## 生产部署（MySQL + PM2）

```bash
cd server
npm ci --omit=dev   # prisma CLI 在 dependencies 里，部署机可直接 migrate
cp .env.example .env   # 改 DATABASE_URL / JWT_SECRET
npx prisma generate --schema prisma/schema.prisma
npx prisma migrate deploy --schema prisma/schema.prisma
SEED_ADMIN_PASSWORD='正式口令' npm run seed   # 首次开业才跑；演示组织不需要时改种子或跳过
pm2 start src/start.js --name canode-lite-v3 --update-env
pm2 save
```

- `prisma/schema.prisma` 是 MySQL 正本；`prisma/schema.sqlite.prisma` 由 `scripts/gen-sqlite-schema.js` 生成（只换 provider 与 client 输出目录），改 schema 后重跑生成，别手改 sqlite 版。
- `src/db.js` 按 `DATABASE_URL` 是否以 `file:` 开头自动选 SQLite/MySQL 的 Prisma client，同一份代码两种库。
- 初始迁移 `prisma/migrations/0_init` 已备好（`migrate diff` 生成，未在真 MySQL 上跑过——首次部署时以 `migrate deploy` 输出为准）。
- 前端静态文件与 nginx 反代 `/api` 不在本目录范围；后端只监听 `PORT`（默认 4173）。

## 关键口径（契约未写细处，按小店顺手选的）

- 库存允许扣成负数（先卖后补录不拦单），每次变动必写 `StockMovement`；盘点用 `POST /stock/adjust` 修正。
- 零售结账即扣库存；零售挂单不扣，补收时扣；就诊发药时扣；洗护结账扣商品类条目（如香波），service/package 不扣。
- 储值消费先扣本金、赠金沉底；退卡只退剩余本金、赠金清零；退款退回储值时进本金桶。
- 次卡核销一次抵扣一个洗护项目全额、扣 1 次，不校验套餐与项目是否同名（小店灵活用）。
- 订单状态由已收/应收派生：paid/partial/unpaid/held/refunded/cancelled；就诊结清且无待发药品直接 done。
- 设置密码门：staff 输 admin 密码换 10 分钟 `X-Settings-Token`；连错 5 次锁 15 分钟（按账号）；解锁/修改/账号管理/导出写 AuditLog，标实际操作人。
- 幂等：支付/发药/核销/进货/充值/售卡/退卡带 `idempotencyKey`，同组织同业务重复提交返回首次结果（`idempotentReplay:true`），不重复扣款扣库存。
- 日结与日期筛选按北京时间自然日。
