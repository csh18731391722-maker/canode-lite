-- 单账号单设备在线：记录当前唯一会话，后登踢先登
ALTER TABLE `User`
  ADD COLUMN `sessionId` VARCHAR(64) NOT NULL DEFAULT '';
