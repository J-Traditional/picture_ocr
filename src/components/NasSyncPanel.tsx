import React, { useEffect, useState } from 'react';
import { useToast } from './Toast';
import {
  getNasHealth,
  getNasSyncState,
  restoreMissingFromNas,
  subscribeNasState,
  syncAllToNas,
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

export const NasSyncPanel: React.FC = () => {
  const showToast = useToast();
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

  useEffect(() => {
    void refreshHealth();
    return subscribeNasState(setSyncState);
  }, []);

  const handleSync = async () => {
    if (busy) return;
    setBusy('sync');
    try {
      const report = await syncAllToNas();
      await refreshHealth();
      if (report.failed > 0) {
        showToast(`已同步 ${report.projects} 个系统，${report.failed} 项失败，请查看同步状态。`, 'error');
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
    if (busy) return;
    setBusy('restore');
    try {
      const report = await restoreMissingFromNas();
      await refreshHealth();
      const invalidNote = report.invalid > 0 ? `，跳过 ${report.invalid} 个无效条目` : '';
      if (report.failed > 0) {
        showToast(`恢复完成：${report.restored} 个系统，${report.failed} 个失败${invalidNote}。`, 'error');
      } else if (report.restored > 0) {
        showToast(`已从飞牛恢复 ${report.restored} 个系统${invalidNote}，页面即将刷新。`, 'success');
        window.setTimeout(() => window.location.reload(), 900);
      } else {
        showToast(report.skipped > 0 ? `本机已有全部飞牛系统，无需恢复${invalidNote}。` : `飞牛上没有可恢复的系统${invalidNote}。`, 'info');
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
        保存项目、增删截图时会自动把项目数据和截图原文件同步到飞牛；本机 IndexedDB 继续作为离线工作副本。
      </p>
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
          disabled={busy !== null || syncState.syncing}
          className="rounded-lg border border-[#0f766e]/25 bg-[#0f766e]/10 px-4 py-2 text-sm font-medium text-[#0f766e] transition-colors hover:bg-[#0f766e]/15 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {busy === 'sync' ? '同步中…' : '立即同步到飞牛'}
        </button>
        <button
          type="button"
          onClick={() => void handleRestore()}
          disabled={busy !== null || syncState.syncing}
          className={BUTTON_SECONDARY}
        >
          {busy === 'restore' ? '恢复中…' : '从飞牛恢复缺失系统'}
        </button>
      </div>
    </div>
  );
};
