-- Lite 签发台：订阅台账字段 + 平台管理员 + 签发操作留痕
ALTER TABLE `Organization`
  ADD COLUMN `subscriptionStartsAt` DATETIME(3) NULL,
  ADD COLUMN `subscriptionAmountCents` INTEGER NULL,
  ADD COLUMN `contactName` VARCHAR(100) NOT NULL DEFAULT '',
  ADD COLUMN `contactPhone` VARCHAR(50) NOT NULL DEFAULT '',
  ADD COLUMN `status` VARCHAR(191) NOT NULL DEFAULT 'active',
  ADD COLUMN `note` TEXT NOT NULL;

CREATE TABLE `PlatformUser` (
  `id` VARCHAR(191) NOT NULL,
  `username` VARCHAR(100) NOT NULL,
  `displayName` VARCHAR(100) NOT NULL DEFAULT '',
  `passwordHash` VARCHAR(191) NOT NULL,
  `enabled` BOOLEAN NOT NULL DEFAULT true,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `PlatformUser_username_key`(`username`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PlatformAuditLog` (
  `id` VARCHAR(191) NOT NULL,
  `actorId` VARCHAR(191) NOT NULL,
  `actorName` VARCHAR(100) NOT NULL DEFAULT '',
  `action` VARCHAR(100) NOT NULL,
  `organizationId` VARCHAR(191) NULL,
  `detail` TEXT NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `PlatformAuditLog_organizationId_createdAt_idx`(`organizationId`, `createdAt`),
  INDEX `PlatformAuditLog_createdAt_idx`(`createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
