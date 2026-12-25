import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from './Toast';
import {
  disableNas,
  enableNas,
  getNasHealth,
  getNasSyncState,
  restoreMissingFromNas,
  subscribeNasState,
  syncAllToNas,
  type NasHealth,
} from '../utils/nasSync';
import { hasPendingWrites } from '../utils/pendingWrites';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, FIELD_CONTROL, FIELD_ERROR, FIELD_LABEL } from './dialogStyles';

interface NasSyncPanelProps {
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
}

export const NasSyncPanel: React.FC<NasSyncPanelProps> = ({ disabled, onBusyChange }) => {
  const showToast = useToast();
  const { enabled, syncing, lastSyncAt, lastError } = useSyncExternalStore(subscribeNasState, getNasSyncState, getNasSyncState);
  const passwordInput = useRef<HTMLInputElement>(null);
  const [authFailed, setAuthFailed] = useState(false);
  const [health, setHealth] = useState<NasHealth | 'failed' | null>(null);
  const [busy, setBusy] = useState<'enable' | 'sync' | 'restore' | null>(null);
  const [restored, setRestored] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setHealth(null);
      return;
    }
    if (syncing || busy) return;
    let active = true;
    void getNasHealth().then(
      result => { if (active) setHealth(result); },
      () => { if (active) setHealth('failed'); },
    );
    return () => { active = false; };
  }, [enabled, syncing, busy]);

  const handleEnable = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = passwordInput.current;
    if (disabled || busy || enabled || !input?.value) return;
    const password = input.value;
    input.value = '';
    setBusy('enable');
    onBusyChange(true);
    setAuthFailed(false);
    try {
      await enableNas(password);
    } catch {
      setAuthFailed(true);
      input.focus();
    } finally {
      onBusyChange(false);
      setBusy(null);
    }
  };

  const handleSync = async () => {
    if (disabled || !enabled || busy || syncing) return;
    if (hasPendingWrites()) return showToast('请等待本机保存完成后再同步。', 'info');
    setBusy('sync');
    onBusyChange(true);
    try {
      const report = await syncAllToNas();
      if (!getNasSyncState().enabled) return;
      if (report.failed > 0) {
        showToast(`已同步 ${report.projects} 个系统，${report.failed} 项失败，请查看同步状态。`, 'error');
      } else {
        showToast(`已同步到自托管服务：${report.projects} 个系统。`, 'success');
      }
    } catch {
      if (getNasSyncState().enabled) showToast('同步失败，请检查服务连接后重试。', 'error');
    } finally {
      setBusy(null);
      onBusyChange(false);
    }
  };

  const handleRestore = async () => {
    if (disabled || !enabled || busy || syncing) return;
    if (hasPendingWrites()) {
      showToast('请等待本机保存完成后再恢复。', 'info');
      return;
    }
    setBusy('restore');
    onBusyChange(true);
    try {
      const report = await restoreMissingFromNas();
      if (report.restored > 0) setRestored(count => count + report.restored);
      if (report.failed > 0) {
        showToast(`已恢复 ${report.restored} 个系统，${report.failed} 个恢复失败。`, 'error');
      } else if (report.restored === 0 && getNasSyncState().enabled) {
        showToast(report.skipped > 0 ? '已跳过本机已有的系统。' : '远端没有可恢复的系统。', 'info');
      }
    } catch {
      if (getNasSyncState().enabled) showToast('恢复失败，请检查服务连接和镜像完整性。', 'error');
    } finally {
      onBusyChange(false);
      setBusy(null);
    }
  };

  const blocked = disabled || busy !== null || syncing;
  return (
    <section aria-label="自托管镜像" className="mt-5 border-t border-[#ece8e0] pt-5" data-nas-sync-section>
      <h3 className="text-sm font-medium text-[#3d3a34]">自托管镜像 · {enabled ? '已启用' : '未启用'}</h3>
      <p className="mt-1 text-xs leading-5 text-[#6e6a61]">
        启用后，本页会自动上传后续变更和截图原件。全量同步会接收已有系统的手机照片，并上传本机数据。
      </p>
      <p className="mt-1 text-xs leading-5 text-[#6e6a61]">
        删除本机系统不会删除远端副本。远端保留旧图片，可能含敏感信息。关闭镜像或刷新页面后授权失效。
      </p>
      {!enabled ? (
        <form className="mt-3" autoComplete="off" onSubmit={handleEnable}>
          <label className={FIELD_LABEL} htmlFor="nas-password">镜像服务读写密码</label>
          <div className="mt-1 flex flex-wrap gap-2">
            <input
              id="nas-password" ref={passwordInput} required type="password" autoComplete="off"
              readOnly={blocked} aria-invalid={authFailed} aria-describedby={authFailed ? 'nas-auth-error' : undefined}
              onChange={() => setAuthFailed(false)} className={`${FIELD_CONTROL} min-h-11 min-w-0 flex-1 basis-40`}
            />
            <button type="submit" disabled={blocked} className={`${BUTTON_PRIMARY} !min-h-11`}>
              {busy === 'enable' ? '验证中…' : '启用镜像'}
            </button>
          </div>
          {authFailed && <p id="nas-auth-error" role="alert" className={FIELD_ERROR}>未能启用，请检查本站镜像服务和读写密码后重试。</p>}
        </form>
      ) : (
        <>
          <div role="status" className="mt-2 rounded-lg border border-[#e6e2da] bg-[#faf9f5] px-3 py-2 text-xs leading-5 text-[#5c5850] [overflow-wrap:anywhere]">
            {health === 'failed' ? '无法读取镜像状态，请检查连接。' : health ? `远端有 ${health.projectCount} 个系统、${health.imageCount} 张截图` : '正在读取镜像状态…'}
            <span className="mt-1 block">
              {syncing ? '正在同步…' : lastSyncAt ? `最近同步：${new Date(lastSyncAt).toLocaleString('zh-CN', { hour12: false })}` : '尚未同步'}
            </span>
            {lastError && <span className="mt-1 block text-[#b91c1c]">最近错误：{lastError.slice(0, 180)}</span>}
          </div>
          <p className="mt-2 text-xs leading-5 text-[#6e6a61]">恢复只补齐本机缺失的系统，不覆盖已有系统和本机预设。</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" onClick={disableNas} className={`${BUTTON_SECONDARY} !min-h-11`}>关闭镜像</button>
            <button type="button" onClick={handleRestore} disabled={blocked} className={`${BUTTON_SECONDARY} !min-h-11`}>
              {busy === 'restore' ? '恢复中…' : '恢复缺失系统'}
            </button>
            <button type="button" onClick={handleSync} disabled={blocked} className={`${BUTTON_PRIMARY} !min-h-11`}>
              {busy === 'sync' ? '同步中…' : '全量同步'}
            </button>
          </div>
        </>
      )}
      {restored > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#5c5850]">
          <span role="status">已恢复 {restored} 个系统，刷新页面后可在列表中查看。</span>
          <button type="button" className={`${BUTTON_SECONDARY} !min-h-11`} disabled={blocked} onClick={() => {
            if (hasPendingWrites()) showToast('请等待本机保存完成后再刷新。', 'info');
            else window.location.reload();
          }}>完成并刷新</button>
        </div>
      )}
    </section>
  );
};
