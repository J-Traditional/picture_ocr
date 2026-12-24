import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { StorageStartupGuard } from './components/StorageStartupGuard';
import './index.css';
import { initializePwa } from './utils/pwa';
import { initializeWebUpdater } from './utils/webUpdater';
import { ToastProvider } from './components/Toast';
import { installGlobalErrorHandlers } from './utils/errorLog';
import { installUnloadGuard } from './utils/pendingWrites';
import { requestPersistence } from './utils/storagePersistence';

// 尽早安装全局错误捕获，确保渲染前的异常也能落日志（UI 通知回调由 App 挂载后补上）。
installGlobalErrorHandlers();

// 写入未完成时拦住关闭，避免未提交的 IndexedDB 事务随页面销毁而中止。
installUnloadGuard();

void initializePwa();
initializeWebUpdater();

// 申请持久存储（浏览器可能静默拒绝，结果在存储设置里如实显示；不反复申请）。
void requestPersistence();

// 启动后静默把本机已有项目和截图补同步到飞牛（后端不可用时忽略，不阻塞本地使用）。
window.setTimeout(() => {
  void import('./utils/nasSync')
    .then(async (mod) => {
      const report = await mod.syncAllToNas();
      if (report.merged > 0) window.location.reload();
    })
    .catch(() => undefined);
}, 1500);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ToastProvider>
      <StorageStartupGuard><App /></StorageStartupGuard>
    </ToastProvider>
  </React.StrictMode>
);
