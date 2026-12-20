# Canode Lite v3 契约（2026-12-20）

技术：web React+TS+AntD+Vite；server Node+Express+Prisma；生产 MySQL，本地测试可用 SQLite 同 schema（金额一律整数分 `*Cents`，数量 Float，状态 String，不用 enum/Json/Decimal 保证可移植）。多租户：所有业务表带 `organizationId`，每条查询带组织过滤。

## 设计决定（去 AI 味，配色取品牌蓝白灰）
- 主色 #0B63E5，成功 #1FAD66，警告 #FA8C16，错误 #E5484D，正文 #1A2433，次要 #5A6B82，背景 #F5F7FA，边框 #E3E9F2，选中底 #E9F1FD；白侧栏（主线 siderBg 白），不用深色大侧栏、不用渐变、不用 emoji、少卡片堆叠：以表格/清单/分隔线组织信息，圆角控件6/卡片8/弹窗12，字号 20/16/14/12，字体 PingFang SC/Microsoft YaHei。
- 左侧菜单七项业务 + 底部系统设置（锁）；顶部状态条待接诊/待收款；每屏一个主按钮；大点击区但信息密度正常，不做营销式大留白和等权按钮排。

## 账号
- 组织内共 3 账号：1 admin + 2 staff，员工业务全功能。登录名手机号或 admin，密码 scrypt 哈希。JWT(HMAC) 含 userId/orgId/role。
- 系统设置：admin 直接进；staff 须 POST /settings/unlock 输 admin 密码，服务端校验，成功发 10 分钟 settingsToken；连错 5 次锁 15 分钟（按组织+账号）；进入与修改写 AuditLog 标实际操作人。

## 库存三类用途
CatalogItem 一份库存，布尔用途 useMedical/useGrooming/useRetail 可多选；kind: drug|service|package|product。药品/商品扣库存，service/package 不扣；package 含 cardTimes。接诊只搜 useMedical，洗护只搜 useGrooming，零售只匹配 useRetail，扫到非零售条目返回明确提示信息（含其用途）。

## 核心对象
- Customer/Pet（宠物含 species/breed/weightKg/birthDate/allergyNote）。
- Visit 一张就诊单：status waiting|in_progress|unpaid|paid|dispensed|done|cancelled；chiefComplaint/diagnosis/advice/weightKg；items[]（catalogItemId,name,unit,priceCents,qty,amountCents,doseText,dispensed）。
- Order 统一收费单：source visit|grooming|retail|member；status unpaid|paid|partial|refunded|cancelled|held；totalCents/discountCents/paidCents；items 快照；payments[]（method wechat|alipay|cash|stored|card|other, amountCents）。
- GroomingOrder：pet、items 多项目、status waiting|doing|done、orderId、收费状态由 order 派生。
- StoredValue：账户余额分本金/赠金两桶（lots 或两字段+流水）；消费先扣本金、赠金沉底；退卡只退剩余本金。充值生成 member 订单进日结。
- CardAccount：客户持卡，packageItemId、remainingTimes；售卡生成 member 订单；洗护结账核销扣次抵扣对应项目金额。
- PurchaseOrder 多行进货：行可带新条目字段行内建品，整单事务过账加库存、写 StockMovement。
- 幂等：支付/退款/核销/进货带 idempotencyKey，重复提交返回原结果不重复扣库存/扣款。

## API（/api 前缀，Bearer token；错误 {error:{code,message}}）
- POST /auth/login {username,password} → {token,user,organization}
- GET /me；GET /dashboard（待接诊/待收款计数、今日日结摘要、开业引导状态）
- GET /search?q= （客户/宠物合并结果）；POST /customers {name,phone,pet:{name,species,breed}} 快速建档；GET /customers?q=；GET /customers/:id（详情含宠物/储值/次卡/历史混排）；PATCH /customers/:id；POST /customers/:id/pets；PATCH /pets/:id
- POST /visits {petId}（挂号即建就诊单 waiting）；GET /visits?status=&date=；GET /visits/:id；PATCH /visits/:id {chiefComplaint,diagnosis,advice,weightKg,items[]}；POST /visits/:id/checkout {discountCents,payment:{method,amountCents},idempotencyKey} → 建单+支付一步；收款结清即就诊完成并同事务扣库存（无单独发药步骤）；POST /visits/:id/hold（先挂着生成待收单）
- GET /catalog?use=medical|grooming|retail&q=；GET /catalog/barcode/:code?use=retail（非零售用途返回 422 + 提示）；POST /catalog；PATCH /catalog/:id；POST /catalog/presets（开业预置常用项目药品，幂等）
- POST /grooming {petId,items[]}；GET /grooming?date=；PATCH /grooming/:id {status,items}；POST /grooming/:id/checkout {discountCents,payment,cardRedemptions:[{cardAccountId,visitItemIndex|itemId}],idempotencyKey}
- POST /retail/checkout {customerId?,items[],discountCents,payment,idempotencyKey}；POST /retail/hold {items} 挂单；GET /orders?status=&source=&date=；GET /orders/:id；POST /orders/:id/pay {payment,discountCents,idempotencyKey}；POST /orders/:id/refund {amountCents,method,reason,restock}；POST /orders/:id/cancel
- POST /member/recharge {customerId,amountCents,giftCents,payment,idempotencyKey}；POST /member/cards {customerId,packageItemId,payment,idempotencyKey}；POST /member/refund-card {customerId} 退剩余本金
- GET /cashier/daily?date=（按方式分列、储值次卡新办、退款、待收列表）
- POST /purchases {supplier?,items:[{catalogItemId?|newItem:{...},qty,costCents,expiryDate?}],idempotencyKey}；GET /purchases；POST /stock/adjust {catalogItemId,newQty,reason}
- POST /import/customers {rows:[{name,phone,petName,species,breed}]} → {created,skipped,errors[]}；POST /import/catalog {rows:[{name,unit,priceYuan,use,barcode,stockQty}]} 同上（前端解析 Excel 发 JSON）
- POST /settings/unlock {password}；GET /settings；PATCH /settings {storeName,phone,address,receiptHeader,prescriptionHeader,paymentMethods,print...}；GET /settings/users；POST /settings/users（上限3）；PATCH /settings/users/:id {enabled,resetPassword}；GET /settings/audit；GET /settings/export（JSON 备份下载）；订阅状态字段在 settings 返回。
- 剂量：不做自动计算，用法用量由医生手填 doseText 快照，数量手填。

## 种子演示数据（虚构）
组织「阳光宠物诊所」，admin + 2 员工，预置目录（医疗药品/处置、洗护项目/次卡、零售商品，含多用途条目如驱虫滴剂 medical+retail、宠物香波 grooming+retail），3 客户 4 宠物，少量历史单据使日结/历史非空。口令由部署时环境变量注入，不写进仓库。
