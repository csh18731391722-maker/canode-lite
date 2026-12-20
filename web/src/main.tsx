import React from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider, App as AntApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';

dayjs.locale('zh-cn');
import App from './App';
import './styles.css';

// 配色取康诺德主线主题：主色 #0B63E5，白侧栏，圆角 6/8/12，字号 20/16/14/12
const theme = {
  token: {
    colorPrimary: '#0B63E5',
    colorSuccess: '#1FAD66',
    colorWarning: '#FA8C16',
    colorError: '#E5484D',
    colorText: '#1A2433',
    colorTextSecondary: '#5A6B82',
    colorBgLayout: '#F5F7FA',
    colorBorder: '#E3E9F2',
    colorBorderSecondary: '#E3E9F2',
    borderRadius: 6,
    borderRadiusLG: 8,
    fontSize: 14,
    fontFamily: '"PingFang SC", "Microsoft YaHei", -apple-system, "Segoe UI", sans-serif',
    controlHeight: 36,
    controlHeightLG: 44,
  },
  components: {
    Modal: { borderRadiusLG: 12 },
    Card: { borderRadiusLG: 8 },
    Table: { headerBg: '#F5F7FA', headerColor: '#5A6B82', rowHoverBg: '#E9F1FD', borderColor: '#E3E9F2' },
    Menu: { itemSelectedBg: '#E9F1FD', itemSelectedColor: '#0B63E5' },
    Layout: { siderBg: '#FFFFFF', headerBg: '#FFFFFF', bodyBg: '#F5F7FA' },
    Button: { primaryShadow: 'none' },
  },
};

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider theme={theme} locale={zhCN}>
      <AntApp>
        <App />
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
);
