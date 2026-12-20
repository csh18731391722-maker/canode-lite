const express = require('express');
const fs = require('fs');
const path = require('path');
const { requireAuth } = require('./core');
const { ApiError } = require('./util');
const { registerBasic } = require('./routes-basic');
const { registerBiz } = require('./routes-biz');
const { registerAdmin } = require('./routes-admin');
const { registerPlatform } = require('./routes-platform');

function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (req, res) => res.json({ ok: true, service: 'canode-lite-v3' }));

  registerBasic(app, requireAuth);
  registerBiz(app, requireAuth);
  registerAdmin(app, requireAuth);
  registerPlatform(app);

  app.use('/api', (req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
  });

  // 生产单端口托管前端构建产物（WEB_DIST 可覆盖，默认 ../web/dist）
  const webDist = process.env.WEB_DIST || path.join(__dirname, '..', '..', 'web', 'dist');
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    app.use(express.static(webDist, { index: false, maxAge: '1h' }));
    app.get('*', (req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  // 统一错误格式 {error:{code,message,...}}
  app.use((err, req, res, next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } });
    }
    console.error(err);
    const known = {
      P2000: '填写内容太长，保存失败，请缩短备注或病历内容后重试',
      P2002: '这条记录已存在（可能重复提交），请刷新页面确认后再操作',
      P2025: '要操作的数据不存在或已被删除，请刷新页面后重试',
    }[err && err.code];
    if (known) return res.status(422).json({ error: { code: err.code, message: known } });
    return res.status(500).json({ error: { code: 'INTERNAL', message: '系统出错，这笔操作没有保存成功，请重试；如反复出现请联系管理员并说明操作步骤' } });
  });

  return app;
}

module.exports = { createApp };
