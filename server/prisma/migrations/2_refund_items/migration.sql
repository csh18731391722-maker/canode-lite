-- 按明细退款：记录每行累计已退数量/金额，次卡核销记录退回标记与对应洗护明细
ALTER TABLE `OrderItem` ADD COLUMN `refundedQty` DOUBLE NOT NULL DEFAULT 0, ADD COLUMN `refundedCents` INTEGER NOT NULL DEFAULT 0;
ALTER TABLE `CardRedemption` ADD COLUMN `groomingItemId` VARCHAR(191) NULL, ADD COLUMN `refunded` BOOLEAN NOT NULL DEFAULT false;
