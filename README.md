# 康诺德 Lite（Canode Lite）

**小型宠物诊所轻量管理系统 · 开源免费（AGPL-3.0）**

面向小型宠物诊所、夫妻店与洗护零售型门店。挂号、接诊、收银、洗护、零售、库存、客户管理一条链跑完，不做大医院的复杂分工。共 3 个账号（1 个管理员 + 2 个员工），开箱即用。

- 在线演示：https://lite.vetpro.cn （演示数据为虚构示例）
- 官网介绍：https://vetpro.cn/lite.html
- 源码：[GitHub](https://github.com/csh18731391722-maker/canode-lite) · [Gitee](https://gitee.com/Petcarepro/canode-lite)

> 康诺德 Lite 是轻量版，适合小型诊所；需要住院、手术麻醉、检验影像、连锁多店等全功能，请看康诺德全功能版（官网介绍页有对比）。

## 界面截图

| 客户管理（一客多宠、储值次卡、分类折扣） | 收银日结 |
|---|---|
| ![客户管理](https://gitee.com/Petcarepro/canode-lite/raw/main/docs/screenshots/customer.png) | ![收银日结](https://gitee.com/Petcarepro/canode-lite/raw/main/docs/screenshots/cashier.png) |
| 库存与流水 | 处方固定模板打印 |
| ![库存流水](https://gitee.com/Petcarepro/canode-lite/raw/main/docs/screenshots/inventory.png) | ![处方打印](https://gitee.com/Petcarepro/canode-lite/raw/main/docs/screenshots/prescription.png) |

截图均为虚构演示数据。

## 功能

- **挂号**：搜客户/宠物直接进接诊；新客户四项建档；一个客户多只宠物，挂号时选具体宠物或就地新增。
- **接诊**：一页完成主诉、诊断、医嘱、基础体征（体重/体温/心率/呼吸/血氧/血压）、费用清单；用法用量与数量手填，不做剂量自动计算；收款结清即就诊完成并扣库存，无单独发药步骤。
- **收银**：待收列表、日结（按支付方式分列）、历史收款查询（日期/客户/支付方式/类型筛选）；按明细部分退款，只退所选行、只回所退商品库存。
- **洗护**：多项目开单，次卡核销抵扣。
- **零售**：扫码/搜索加购，只匹配商品类库存，扫到医疗类条码明确拦截；挂单取回。
- **库存管理**：一份库存三类用途（医疗/洗护套餐/商品，可多选共用库存）；进货多行录入可就地建品；库存流水查询；低库存提醒。
- **客户管理**：按客户/手机号/宠物名搜索；详情含宠物、储值、次卡、混合历史，可直接挂号/洗护/充值。
- **会员**：储值分本金/赠金（消费先扣本金、赠金沉底、退卡只退剩余本金）；次卡客户通用；按项目分类自定义折扣（医疗/洗护/零售各设折数，只对该客户生效）。
- **打印**：处方固定模板（A5 横向，不带金额）、收款小票，抬头/电话/地址在系统设置里配。
- **导入**：Excel 导入老客户与目录，行级报错不整批失败。
- **账号**：共 3 个（1 个 admin + 2 个员工），员工业务全功能；系统设置只有 admin 直接进，员工进须输 admin 密码（连错 5 次锁 15 分钟）。
- **门店系统设置与账号管理**：门店信息、打印抬头、支付方式开关、数据备份导出在系统设置里配；3 个账号（1 个管理员 + 2 个员工），员工进系统设置须输管理员密码。

## 快速部署（Docker，推荐）

需要 Docker 与 Docker Compose。

```bash
git clone <本仓库地址> canode-lite
cd canode-lite
cp .env.example .env
# 编辑 .env：至少改 JWT_SECRET、MYSQL_PASSWORD、SEED_ADMIN_PASSWORD
docker compose up -d --build
```

打开 `http://服务器IP:4173`，用种子账号登录：`admin` / 你在 `.env` 里设的 `SEED_ADMIN_PASSWORD`。员工账号 `13800000001`、`13800000002`，口令为 `SEED_STAFF_PASSWORD`（未设则同 admin）。种子数据是虚构演示数据（阳光宠物诊所等），正式开业前请在系统设置里改门店信息与账号口令，或改种子后重建数据库。

## 手动部署（Node + MySQL）

需要 Node.js 20+ 与 MySQL 8。

```bash
# 构建前端
cd web && npm ci && npm run build && cd ..

# 后端
cd server
npm ci --omit=dev
cp .env.example .env   # 改 DATABASE_URL / JWT_SECRET
npx prisma generate --schema prisma/schema.prisma
npx prisma migrate deploy --schema prisma/schema.prisma
SEED_ADMIN_PASSWORD='你定的口令' npm run seed   # 首次开业跑一次，建演示组织与三账号
npm start                                       # 默认 4173，单端口托管前端构建产物
```

本地体验可用 SQLite：见 `server/README.md`。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | MySQL 连接串，如 `mysql://user:pass@host:3306/canode_lite`；本地 SQLite 用 `file:./dev.db` |
| `JWT_SECRET` | 生产必填 | 登录令牌签名密钥，建议 32 位以上随机串。未配置时生成临时随机密钥，重启后旧登录失效 |
| `PORT` | 否 | 监听端口，默认 4173 |
| `WEB_DIST` | 否 | 前端构建产物目录，默认 `../web/dist` |
| `SEED_ADMIN_PASSWORD` | 跑种子时 | 种子 admin 口令，只在跑 seed 时需要，不要长期留在生产环境 |
| `SEED_STAFF_PASSWORD` | 否 | 种子员工口令，未设同 admin |

## 安全须知

- 仓库不含任何真实口令、密钥或客户数据；所有口令由部署时环境变量注入。演示种子账号口令务必在正式使用前修改。
- 生产环境务必配置 `JWT_SECRET`，并通过 HTTPS 反向代理对外提供服务，不要把 4173 端口直接暴露公网裸跑。
- 定期备份数据库；系统设置里可导出全店 JSON 备份。

## 技术栈

React + TypeScript + Ant Design（web/）；Node.js + Express + Prisma（server/）；生产 MySQL，本地/测试 SQLite 同 schema。金额整数分，日期按北京时间。

## 许可证

本项目以 [GNU Affero General Public License v3.0](LICENSE) 开源。你可以自由使用、修改与分发；通过网络提供修改版服务时，须按 AGPL-3.0 向用户提供对应源代码。

