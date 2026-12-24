import React, { useEffect, useState } from 'react';
import { useToast } from './Toast';
import {
  getNasAuthStatus,
  getNasHealth,
  getNasSyncState,
  loginNas,
  logoutNas,
  restoreMissingFromNas,
  subscribeNasState,
  syncAllToNas,
  type NasAuthStatus,
  type NasHealth,
  type NasSyncState,
} from '../utils/nasSync';
import { BUTTON_SECONDARY } from './dialogStyles';

function formatTime(timestamp: number | null): string {
  if (!timestamp) return '尚未同步';
  try {
    return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

const INPUT_CLASS = 'w-full rounded-lg border border-[#dcd7cd] bg-white px-3 py-2 text-sm text-[#1f1d1a] focus:border-[#0f766e] focus:outline-none focus:ring-2 focus:ring-[#0f766e]/15';

interface NasSyncPanelProps {
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}

export const NasSyncPanel: React.FC<NasSyncPanelProps> = ({ disabled = false, onBusyChange }) => {
  const showToast = useToast();
  const [auth, setAuth] = useState<NasAuthStatus | null>(null);
  const [authError, setAuthError] = useState('');
  const [code, setCode] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [health, setHealth] = useState<NasHealth | null>(null);
  const [healthError, setHealthError] = useState('');
  const [syncState, setSyncState] = useState<NasSyncState>(() => getNasSyncState());
  const [busy, setBusy] = useState<'sync' | 'restore' | null>(null);

  const refreshHealth = async () => {
    try {
      setHealth(await getNasHealth());
      setHealthError('');
    } catch (error) {
      setHealth(null);
      setHealthError(error instanceof Error ? error.message : String(error));
    }
  };

  const refreshAuth = async () => {
    try {
      const status = await getNasAuthStatus();
      setAuth(status);
      setAuthError('');
      if (status.authenticated) {
        await refreshHealth();
      } else {
        setHealth(null);
        setHealthError('');
      }
      return status;
    } catch (error) {
      setAuth(null);
      setAuthError(error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  useEffect(() => {
    void refreshAuth();
    return subscribeNasState(setSyncState);
  }, []);

  useEffect(() => {
    onBusyChange?.(Boolean(busy) || loggingIn);
  }, [busy, loggingIn, onBusyChange]);

  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loggingIn || disabled) return;
    const trimmed = code.trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(trimmed)) {
      showToast('请输入后台生成的 6 位动态验证码。', 'error');
      return;
    }
    setLoggingIn(true);
    try {
      await loginNas(trimmed);
      setCode('');
      const status = await refreshAuth();
      if (status?.authenticated) {
        showToast('已连接飞牛存储。', 'success');
      }
      void refreshHealth();
    } catch (error) {
      showToast(`验证失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    try {
      await logoutNas();
    } catch {
      // ignore
    }
    setCode('');
    setHealth(null);
    await refreshAuth();
    showToast('已退出飞牛存储登录。', 'info');
  };

  const handleSync = async () => {
    if (busy || disabled) return;
    setBusy('sync');
    try {
      const report = await syncAllToNas();
      await refreshHealth();
      const mergedNote = report.merged > 0 ? `，并合并飞牛新增照片 ${report.merged} 张` : '';
      if (report.failed > 0) {
        showToast(`已同步 ${report.projects} 个系统${mergedNote}，${report.failed} 项失败，请查看同步状态。`, 'error');
      } else if (report.merged > 0) {
        showToast(`已同步 ${report.projects} 个系统${mergedNote}，页面即将刷新。`, 'success');
        window.setTimeout(() => window.location.reload(), 900);
      } else {
        showToast(`已同步到飞牛：${report.projects} 个系统。`, 'success');
      }
    } catch (error) {
      showToast(`同步失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async () => {
    if (busy || disabled) return;
    setBusy('restore');
    try {
      const report = await restoreMissingFromNas();
      await refreshHealth();
      const invalidNote = report.invalid > 0 ? `，跳过 ${report.invalid} 个无效条目` : '';
      const mergedNote = report.merged > 0 ? `，合并新增照片 ${report.merged} 张` : '';
      if (report.failed > 0) {
        showToast(`恢复完成：${report.restored} 个系统${mergedNote}，${report.failed} 个失败${invalidNote}。`, 'error');
      } else if (report.restored > 0 || report.merged > 0) {
        showToast(`已从飞牛恢复 ${report.restored} 个系统${mergedNote}${invalidNote}，页面即将刷新。`, 'success');
        window.setTimeout(() => window.location.reload(), 900);
      } else {
        showToast(report.skipped > 0 ? `本机已有全部飞牛系统，无新增照片${invalidNote}。` : `飞牛上没有可恢复的系统${invalidNote}。`, 'info');
      }
    } catch (error) {
      showToast(`恢复失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mt-5 border-t border-[#ece8e0] pt-5" data-nas-sync-section>
      <p className="text-sm font-medium text-[#3d3a34]">飞牛 NAS 存储</p>
      <p className="mt-1 text-xs leading-5 text-[#6e6a61]">
        保存项目、增删截图时会自动把项目数据和截图原文件同步到飞牛；本机 IndexedDB 继续作为离线工作副本。飞牛存储需要登录后才能同步或恢复。
      </p>

      {auth === null ? (
        <div className="mt-2 rounded-lg border border-[#e6e2da] bg-[#faf9f5] px-3 py-2 text-xs leading-5 text-[#5c5850]">
          {authError ? `检测登录状态失败：${authError.slice(0, 120)}` : '正在检测飞牛存储登录状态…'}
        </div>
      ) : !auth.configured ? (
        <div className="mt-2 rounded-lg border border-[#f3d9a4] bg-[#fef9ee] px-3 py-3 text-xs leading-5 text-[#78350f]">
          后端尚未初始化动态验证码登录。请在 NAS 上运行：
          <code className="mx-1 rounded bg-white/70 px-1 py-0.5">sudo bash ops/generate-code.sh</code>
          生成动态验证码后刷新此页面。
        </div>
      ) : !auth.authenticated ? (
        <form onSubmit={(event) => void handleLogin(event)} className="mt-3 rounded-lg border border-[#e6e2da] bg-[#faf9f5] px-4 py-4">
          <p className="text-sm font-medium text-[#3d3a34]">动态验证码连接</p>
          <p className="mt-1 text-xs leading-5 text-[#6e6a61]">
            动态验证码默认每 60 秒自动更新，可登录管理后台在右上角查看实时验证码，或在 NAS 上运行
            <code className="mx-1 rounded bg-white/70 px-1 py-0.5">sudo bash ops/generate-code.sh</code>
            获取当前验证码。
          </p>
          <input
            className={`${INPUT_CLASS} mt-3 text-center font-mono text-lg tracking-[0.25em]`}
            aria-label="动态验证码"
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={6}
            placeholder="000000"
            value={code}
            disabled={disabled}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <button
            type="submit"
            disabled={loggingIn || disabled}
            className="mt-3 rounded-lg border border-[#0f766e]/25 bg-[#0f766e]/10 px-4 py-2 text-sm font-medium text-[#0f766e] transition-colors hover:bg-[#0f766e]/15 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {loggingIn ? '验证中…' : '验证并连接'}
          </button>
        </form>
      ) : (
        <>
          <div className="mt-2 rounded-lg border border-[#e6e2da] bg-[#faf9f5] px-3 py-2 text-xs leading-5 text-[#5c5850]">
            {health ? (
              <span>
                已连接：飞牛上现有 {health.projectCount} 个系统、{health.imageCount} 张截图
              </span>
            ) : healthError ? (
              <span className="text-[#b45309]">未连接飞牛存储服务：{healthError.slice(0, 120)}</span>
            ) : (
              <span>正在检测飞牛存储服务…</span>
            )}
            <span className="mt-1 block">
              {syncState.syncing ? '正在同步…' : `最近同步：${formatTime(syncState.lastSyncAt)}`}
            </span>
            {syncState.lastError && (
              <span className="mt-1 block text-[#b91c1c]">最近错误：{syncState.lastError.slice(0, 180)}</span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={disabled || busy !== null || syncState.syncing}
              className="rounded-lg border border-[#0f766e]/25 bg-[#0f766e]/10 px-4 py-2 text-sm font-medium text-[#0f766e] transition-colors hover:bg-[#0f766e]/15 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy === 'sync' ? '同步中…' : '立即同步到飞牛'}
            </button>
            <button
              type="button"
              onClick={() => void handleRestore()}
              disabled={disabled || busy !== null || syncState.syncing}
              className={BUTTON_SECONDARY}
            >
              {busy === 'restore' ? '恢复中…' : '从飞牛恢复缺失系统'}
            </button>
            <button type="button" onClick={() => void handleLogout()} disabled={disabled} className={`${BUTTON_SECONDARY} disabled:cursor-not-allowed disabled:opacity-45`}>
              退出登录
            </button>
          </div>
        </>
      )}
    </div>
  );
};
