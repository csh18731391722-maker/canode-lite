-- 打印开关落库：收款后可打印小票/处方
ALTER TABLE `Organization` ADD COLUMN `printReceipt` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `printPrescription` BOOLEAN NOT NULL DEFAULT true;
