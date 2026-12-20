-- 会员储值按项目分类折扣：储值账户三类折数 + 订单/明细会员折扣快照（存量默认 0/空，不改存量金额）
ALTER TABLE `StoredValueAccount` ADD COLUMN `medicalDiscountRate` DOUBLE NULL, ADD COLUMN `groomingDiscountRate` DOUBLE NULL, ADD COLUMN `retailDiscountRate` DOUBLE NULL;
ALTER TABLE `Order` ADD COLUMN `memberDiscountCents` INT NOT NULL DEFAULT 0;
ALTER TABLE `OrderItem` ADD COLUMN `category` VARCHAR(20) NOT NULL DEFAULT '', ADD COLUMN `discountRate` DOUBLE NULL, ADD COLUMN `memberDiscountCents` INT NOT NULL DEFAULT 0;
