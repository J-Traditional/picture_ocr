import { LanPhotoBatch } from './LanPhotoBatch';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_COMPRESS_OPTIONS } from '../utils/imageCompression';
import { requestJson, withDeadline } from '../utils/asyncDeadline';
import { createUploadId, decodeLanSnapshot, queryUploadStatus, synchronizeUpload, UploadError, type PendingUpload, type UploadPhase } from '../utils/lanUpload';
import { useConfirmDialog } from './ConfirmDialog';

interface LanMobileCollectorProps {
  token: string;
}

type CaptureSourceMode = 'system' | 'separate';
type CaptureTarget = { projectId: string; token: string; assetId: string; itemId: string };

interface ResolvedSelection {
  systemId: string | null;
  categoryId: string | null;
  assetId: string | null;
}

const ACCEPTED_IMAGE_TYPES = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
const CAPTURE_SOURCE_MODE_KEY = 'lan-capture-source-mode';

function getCaptureSourceMode(): CaptureSourceMode {
  return window.localStorage.getItem(CAPTURE_SOURCE_MODE_KEY) === 'separate' ? 'separate' : 'system';
}

/** 由组快照与上一次选择解析出稳定的“系统 → 分类 → 资产”选择，尽量保持已选、缺失才回退首项。 */
function resolveSelection(
  snapshot: LanCollectorSnapshot,
  prevSystemId: string | null,
  prevCategoryId: string | null,
  prevAssetId: string | null
): ResolvedSelection {
  const system = snapshot.systems.find((entry) => entry.projectId === prevSystemId) ?? snapshot.systems[0] ?? null;
  if (!system) return { systemId: null, categoryId: null, assetId: null };
  const categoryId = system.categories.some((category) => category.id === prevCategoryId)
    ? prevCategoryId
    : system.categories[0]?.id ?? null;
  const assetId = system.assets.some((asset) => asset.id === prevAssetId && asset.categoryId === categoryId)
    ? prevAssetId
    : system.assets.find((asset) => asset.categoryId === categoryId)?.id ?? null;
  return { systemId: system.projectId, categoryId, assetId };
}

const LanMobileCollector: React.FC<LanMobileCollectorProps> = ({ token }) => {
  const [snapshot, setSnapshot] = useState<LanCollectorSnapshot | null>(null);
  const [activeSystemId, setActiveSystemId] = useState<string | null>(null);
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(null);
  const [activeAssetId, setActiveAssetId] = useState<string | null>(null);
  const [message, setMessage] = useState('正在验证采集会话...');
  const [uploadingItemId, setUploadingItemId] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [phase, setPhase] = useState<UploadPhase>('processing');
  const [originalUrl, setOriginalUrl] = useState('');
  const [preview, setPreview] = useState<{ files: File[]; target: CaptureTarget } | null>(null);
  const batch = useRef<{ remaining: File[]; total: number } | null>(null);
  const pendingRef = useRef<PendingUpload | null>(null);
  const operationRef = useRef<AbortController | null>(null);
  const resumeRequestedRef = useRef(false);
  const statusProbeRef = useRef<AbortController | null>(null);
  const fileTargetRef = useRef<CaptureTarget | null>(null);
  const cameraEncodingRef = useRef<AbortController | null>(null);
  const [cameraEncoding, setCameraEncoding] = useState(false);
  const { confirm, dialog } = useConfirmDialog();
  const inLanApp = navigator.userAgent.includes('PictureOCR-LAN');
  const [captureSourceMode, setCaptureSourceMode] = useState<CaptureSourceMode>(getCaptureSourceMode);
  const [captureTarget, setCaptureTarget] = useState<CaptureTarget | null>(null);
  const [cameraTarget, setCameraTarget] = useState<CaptureTarget | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraFallbackAvailable, setCameraFallbackAvailable] = useState(false);
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const cameraInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const galleryInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const snapshotRef = useRef<LanCollectorSnapshot | null>(null);
  const activeSystemIdRef = useRef<string | null>(null);
  const activeCategoryIdRef = useRef<string | null>(null);
  const activeAssetIdRef = useRef<string | null>(null);
  const refreshInFlightRef = useRef<symbol | null>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const activeSystem = useMemo(() => snapshot?.systems.find((system) => system.projectId === activeSystemId) ?? null, [snapshot, activeSystemId]);
  const activeAsset = useMemo(() => activeSystem?.assets.find((asset) => asset.id === activeAssetId) ?? null, [activeSystem, activeAssetId]);
  const visibleAssets = useMemo(() => activeSystem?.assets.filter((asset) => asset.categoryId === activeCategoryId) ?? [], [activeSystem, activeCategoryId]);

  const applySelection = useCallback((selection: ResolvedSelection) => {
    activeSystemIdRef.current = selection.systemId;
    activeCategoryIdRef.current = selection.categoryId;
    activeAssetIdRef.current = selection.assetId;
    setActiveSystemId(selection.systemId);
    setActiveCategoryId(selection.categoryId);
    setActiveAssetId(selection.assetId);
  }, []);

  const stopCameraStream = useCallback(() => {
    const stream = cameraStreamRef.current;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
    if (cameraVideoRef.current) cameraVideoRef.current.srcObject = null;
  }, []);

  const refreshSnapshot = useCallback(async (initialLoad: boolean, signal?: AbortSignal) => {
    if (refreshInFlightRef.current || signal?.aborted) return;
    const refreshId = Symbol();
    refreshInFlightRef.current = refreshId;
    try {
      const { response, data } = await requestJson(`/api/session?token=${encodeURIComponent(token)}`, { cache: 'no-store' }, 8000, signal);
      if (!response.ok) throw new Error(typeof data.message === 'string' ? data.message : '会话无效或已结束。');
      const nextSnapshot = decodeLanSnapshot(data);
      if (signal?.aborted || tokenRef.current !== token) return;
      const previousSystemId = activeSystemIdRef.current;
      const selection = resolveSelection(nextSnapshot, previousSystemId, activeCategoryIdRef.current, activeAssetIdRef.current);
      const selectionChanged = !initialLoad && (
        selection.systemId !== previousSystemId
        || selection.categoryId !== activeCategoryIdRef.current
        || selection.assetId !== activeAssetIdRef.current
      );

      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      applySelection(selection);
      if (initialLoad) setMessage('');
      else if (selectionChanged) setMessage('电脑端项目结构已更新，当前选择已调整。');
    } catch (error) {
      if (!signal?.aborted && tokenRef.current === token && !snapshotRef.current) setMessage(error instanceof Error ? error.message : '无法连接采集会话。');
    } finally {
      if (refreshInFlightRef.current === refreshId) refreshInFlightRef.current = null;
    }
  }, [applySelection, token]);

  useEffect(() => {
    operationRef.current?.abort();
    operationRef.current = null;
    resumeRequestedRef.current = false;
    cameraEncodingRef.current?.abort();
    setUploadingItemId(null);
    setCameraTarget(null);
    setCaptureTarget(null);
    setPreview(null);
    if (pendingRef.current && pendingRef.current.token !== token) setPhase('expired');
    return () => { operationRef.current?.abort(); cameraEncodingRef.current?.abort(); };
  }, [token]);

  useEffect(() => {
    if (!pending) { setOriginalUrl(''); return; }
    const url = URL.createObjectURL(pending.original);
    setOriginalUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pending]);

  useEffect(() => {
    snapshotRef.current = null;
    refreshInFlightRef.current = null;
    applySelection({ systemId: null, categoryId: null, assetId: null });
    setSnapshot(null);
    setMessage('正在验证采集会话...');
    const controller = new AbortController();
    void refreshSnapshot(true, controller.signal);
    const timer = window.setInterval(() => void refreshSnapshot(false, controller.signal), 2000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [refreshSnapshot, applySelection]);

  useEffect(() => {
    if (!cameraTarget) return;
    let active = true;
    let stream: MediaStream | null = null;
    setCameraReady(false);

    const openCamera = async () => {
      try {
        const nextStream = await navigator.mediaDevices?.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (!nextStream) throw new Error('当前浏览器不支持网页相机。');
        if (!active) {
          nextStream.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = nextStream;
        cameraStreamRef.current = nextStream;
        if (cameraVideoRef.current) cameraVideoRef.current.srcObject = nextStream;
      } catch {
        if (!active) return;
        setCameraTarget(null);
        setCameraFallbackAvailable(true);
        setCaptureTarget(cameraTarget);
        setMessage('网页相机无法启动。可使用系统相机回退，或从相册选择图片。');
      }
    };

    void openCamera();
    return () => {
      active = false;
      if (stream) stream.getTracks().forEach((track) => track.stop());
      if (cameraStreamRef.current === stream) cameraStreamRef.current = null;
      if (cameraVideoRef.current) cameraVideoRef.current.srcObject = null;
    };
  }, [cameraTarget]);

  useEffect(() => () => stopCameraStream(), [stopCameraStream]);

  const selectSystem = (systemId: string) => {
    const system = snapshotRef.current?.systems.find((entry) => entry.projectId === systemId) ?? null;
    const categoryId = system?.categories[0]?.id ?? null;
    const assetId = system?.assets.find((asset) => asset.categoryId === categoryId)?.id ?? null;
    applySelection({ systemId, categoryId, assetId });
  };

  const selectCategory = (categoryId: string) => {
    const system = snapshotRef.current?.systems.find((entry) => entry.projectId === activeSystemIdRef.current) ?? null;
    const assetId = system?.assets.find((asset) => asset.categoryId === categoryId)?.id ?? null;
    applySelection({ systemId: activeSystemIdRef.current, categoryId, assetId });
  };

  const selectAsset = (assetId: string) => {
    activeAssetIdRef.current = assetId;
    setActiveAssetId(assetId);
  };

  const completeUpload = useCallback((job: PendingUpload) => {
    if (job !== pendingRef.current || job.token !== tokenRef.current) return;
    const original = batch.current?.remaining.shift();
    if (original) {
      const next: PendingUpload = { token: job.token, projectId: job.projectId, assetId: job.assetId, itemId: job.itemId,
        recovery: job.recovery, targetLabel: job.targetLabel, original, requestId: createUploadId(), sent: false };
      pendingRef.current = next;
      setPhase('processing');
      setPending(next);
      return;
    }
    pendingRef.current = null;
    setPending(null);
    setMessage(batch.current ? `${batch.current.total} 张图片已同步到电脑。` : '图片已同步到电脑。');
    batch.current = null;
    void refreshSnapshot(false);
  }, [refreshSnapshot]);

  const runUpload = useCallback(async (job: PendingUpload, mode: 'send' | 'check' = 'send'): Promise<void> => {
    if (operationRef.current || job !== pendingRef.current) return;
    statusProbeRef.current?.abort();
    if (job.token !== tokenRef.current) { setPhase('expired'); return; }
    const controller = new AbortController();
    operationRef.current = controller;
    resumeRequestedRef.current = false;
    let canResume = false;
    setUploadingItemId(job.itemId);
    setMessage('');
    try {
      await synchronizeUpload(job, next => { if (!controller.signal.aborted) setPhase(next); }, controller.signal, mode);
      if (controller.signal.aborted || job !== pendingRef.current) return;
      completeUpload(job);
    } catch (error) {
      if (controller.signal.aborted || job !== pendingRef.current) return;
      const nextPhase = error instanceof UploadError ? error.phase : job.sent ? 'unconfirmed' : 'failed';
      canResume = nextPhase === 'unconfirmed';
      setPhase(nextPhase);
      setMessage(error instanceof UploadError ? error.message : job.sent
        ? '连接中断或等待超时，尚未确认电脑保存结果。恢复页面或网络后会自动核对，也可手动重新核对。'
        : error instanceof Error ? error.message : '暂时无法确认保存结果，请重新核对。');
    } finally {
      if (operationRef.current === controller) {
        operationRef.current = null;
        setUploadingItemId(null);
        // 恢复事件可能先于旧请求的超时处理到达；结算后合并核对一次。
        if (canResume && resumeRequestedRef.current && !controller.signal.aborted) void runUpload(job, 'check');
      }
    }
  }, [completeUpload]);

  useEffect(() => {
    // 电脑单独暂停时手机没有前台恢复事件；低频只读核对，不重新发送图片。
    if (phase !== 'unconfirmed' || !pending?.sent || pending.token !== token || (!pending.recovery && !pending.serverRequestId)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const probe = async () => {
      const controller = new AbortController();
      statusProbeRef.current = controller;
      try {
        if (document.visibilityState === 'hidden' || navigator.onLine === false || operationRef.current) return;
        const state = await queryUploadStatus(pending, controller.signal);
        if (controller.signal.aborted || stopped || pending !== pendingRef.current || token !== tokenRef.current) return;
        if (state === 'saved') completeUpload(pending);
        else if (state === 'failed') { setPhase('failed'); setMessage('电脑端未能保存图片，请检查电脑提示后重试。'); }
      } catch (error) {
        if (!controller.signal.aborted && !stopped && token === tokenRef.current && error instanceof UploadError && error.phase !== 'unconfirmed') {
          setPhase(error.phase);
          setMessage(error.message);
        }
      } finally {
        if (statusProbeRef.current === controller) statusProbeRef.current = null;
        if (!stopped) timer = setTimeout(() => void probe(), 5000);
      }
    };
    timer = setTimeout(() => void probe(), 5000);
    return () => { stopped = true; clearTimeout(timer); statusProbeRef.current?.abort(); };
  }, [completeUpload, pending, phase, token]);

  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
      const job = pendingRef.current;
      if (!job?.sent || job.token !== token || phase === 'failed' || phase === 'expired') return;
      if (operationRef.current) { resumeRequestedRef.current = true; return; }
      void runUpload(job, 'check');
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [phase, runUpload, token]);

  useEffect(() => {
    if (pending && !pending.sent && batch.current && batch.current.remaining.length < batch.current.total - 1 && pending.token === token) void runUpload(pending);
  }, [pending, runUpload, token]);

  const chooseFiles = (projectId: string, assetId: string, itemId: string, list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (files.length < 2) return void uploadImage(projectId, assetId, itemId, files[0]);
    const target = fileTargetRef.current ?? { projectId, assetId, itemId, token };
    fileTargetRef.current = null;
    if (!pendingRef.current && target.token === token) setPreview({ files, target });
  };

  const uploadImage = async (systemId: string, assetId: string, itemId: string, file: File | undefined) => {
    if (!file || pendingRef.current) return;
    const target = fileTargetRef.current ?? { projectId: systemId, assetId, itemId, token };
    fileTargetRef.current = null;
    const system = snapshotRef.current?.systems.find(system => system.projectId === target.projectId);
    const asset = system?.assets.find(asset => asset.id === target.assetId);
    const item = asset?.items.find(item => item.id === target.itemId);
    const job: PendingUpload = {
      ...target, requestId: createUploadId(), original: file, sent: false,
      recovery: snapshotRef.current?.uploadRecovery === 1,
      targetLabel: `${system?.title ?? '原系统'} / ${asset?.name ?? '原资产'} / ${item?.label ?? '原检查项'}`,
    };
    pendingRef.current = job;
    setPending(job);
    if (!file.type.startsWith('image/') || file.size > 10 * 1024 * 1024) {
      setPhase('failed');
      setMessage('请选择不超过 10MB 的图片。当前原文件仍可保存。');
      return;
    }
    await runUpload(job);
  };

  const closeCameraPreview = () => {
    cameraEncodingRef.current?.abort();
    setCameraEncoding(false);
    stopCameraStream();
    setCameraReady(false);
    setCameraTarget(null);
  };

  const setSourceMode = (mode: CaptureSourceMode) => {
    window.localStorage.setItem(CAPTURE_SOURCE_MODE_KEY, mode);
    setCaptureSourceMode(mode);
    setCaptureTarget(null);
    setCameraFallbackAvailable(false);
    closeCameraPreview();
  };

  const openImagePicker = (assetId: string, itemId: string) => {
    if (pendingRef.current || !activeSystemIdRef.current) return;
    const target = { projectId: activeSystemIdRef.current, token, assetId, itemId };
    fileTargetRef.current = target;
    if (captureSourceMode === 'system') {
      inputRefs.current[itemId]?.click();
      return;
    }
    setCameraFallbackAvailable(false);
    setCaptureTarget(target);
  };

  const startWebCamera = () => {
    if (!captureTarget || uploadingItemId) return;
    const target = captureTarget;
    setCaptureTarget(null);
    setCameraFallbackAvailable(false);
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      cameraInputRefs.current[target.itemId]?.click();
      return;
    }
    setCameraTarget(target);
  };

  const chooseGallery = () => {
    const target = captureTarget;
    if (!target || uploadingItemId) return;
    setCaptureTarget(null);
    galleryInputRefs.current[target.itemId]?.click();
  };

  const useCameraInputFallback = () => {
    const target = captureTarget;
    if (!target || uploadingItemId) return;
    setCaptureTarget(null);
    setCameraFallbackAvailable(false);
    cameraInputRefs.current[target.itemId]?.click();
  };

  const captureCameraFrame = () => {
    const target = cameraTarget;
    const systemId = activeSystemIdRef.current;
    const video = cameraVideoRef.current;
    if (!target || !systemId || !video || !cameraReady || uploadingItemId) return;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) {
      setMessage('相机预览尚未就绪，请稍后再试。');
      return;
    }
    // 先保留本次画面的完整像素，上传再共用压缩入口；失败后可保存这份原图。
    const size = { width, height };
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) {
      setMessage('当前浏览器无法处理相机画面，请改用从相册选择。');
      return;
    }
    context.drawImage(video, 0, 0, size.width, size.height);
    const controller = new AbortController();
    cameraEncodingRef.current = controller;
    setCameraEncoding(true);
    void withDeadline(() => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', DEFAULT_COMPRESS_OPTIONS.quality)), 15000, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      if (!blob) throw new Error('拍照失败，请重试或从相册选择。');
      const file = new File([blob], `mobile-camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
      fileTargetRef.current = target;
      closeCameraPreview();
      void uploadImage(target.projectId, target.assetId, target.itemId, file);
    }).catch(error => {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : '拍照失败，请重试。');
    }).finally(() => { if (cameraEncodingRef.current === controller) { cameraEncodingRef.current = null; setCameraEncoding(false); } });
  };

  const phaseLabel: Record<UploadPhase, string> = { processing: '正在处理图片…', uploading: '正在上传图片…', waiting: '正在等待电脑保存…', unconfirmed: '尚未确认保存结果', failed: '本次同步未完成', expired: '原采集会话已结束' };
  const primaryBtn = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[10px] border border-[#96dcd4] bg-[#e2f5f2] px-4 text-sm font-semibold text-[#0b665f] shadow-[inset_0_1px_0_rgba(255,255,255,0.85),0_1px_2px_rgba(13,148,136,0.10)] transition-all hover:border-[#78cfc5] hover:bg-[#d1efe9] active:translate-y-px focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0d9488] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:translate-y-0';
  const secondaryBtn = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[10px] border border-[#d8dee8] bg-white px-4 text-sm font-medium text-[#3b4454] shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.05)] transition-all hover:bg-[#f6f8fb] active:translate-y-px focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0d9488] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:translate-y-0';
  const recoveryPanel = pending && <section aria-labelledby="upload-recovery-title" className="rounded-[16px] border border-[#e3e7ef] bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_6px_18px_rgba(15,23,42,0.035)]">
    <h2 id="upload-recovery-title" role="status" className="text-base font-semibold text-[#1c2230]">{batch.current && `第 ${batch.current.total - batch.current.remaining.length}/${batch.current.total} 张 · `}{phaseLabel[phase]}</h2>
    <p className="mt-2 break-words text-sm text-[#475266]">原目标：{pending.targetLabel}</p>
    <p className="mt-2 text-sm leading-6 text-[#647084]">照片仅保留在当前页面，刷新、关闭或浏览器回收后无法恢复。离开前请保存原图。尚未确认不代表电脑没有保存。</p>
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={uploadingItemId !== null || phase === 'expired'} onClick={() => void runUpload(pending)} className={primaryBtn}>重新核对并重试</button>
      <a href={originalUrl || undefined} download={pending.original.name} className={secondaryBtn}>保存原图</a>
      <button type="button" disabled={uploadingItemId !== null} className={secondaryBtn} onClick={() => {
        const job = pending;
        void confirm({ title: batch.current ? `放弃当前及后续共 ${batch.current.remaining.length + 1} 张照片？` : '放弃当前待处理照片？', message: '这不会取消电脑端可能已开始的保存。请先保存原图；放弃后本页无法再核对此照片。', confirmText: '放弃当前照片' }).then(ok => {
          if (ok && pendingRef.current === job) { batch.current = null; pendingRef.current = null; setPending(null); setMessage('已放弃本页待处理照片，电脑端可能仍在保存。'); }
        });
      }}>放弃当前照片</button>
    </div>
  </section>;

  if (!snapshot) return <main className="craft-canvas min-h-dvh p-5 text-base text-[#556072]"><div className="mx-auto max-w-xl space-y-4"><div className="rounded-[16px] border border-[#e3e7ef] bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)]" role="status">{message}</div>{recoveryPanel}</div>{dialog}</main>;

  const multiSystem = snapshot.systems.length > 1;

  return (
    <main className="craft-canvas min-h-dvh pb-8 text-[#1c2230]">
      <header className="sticky top-0 z-10 border-b border-[#e3e7ef] bg-white/90 px-4 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)] backdrop-blur-md">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[#bde6e0] bg-[#e6f6f4] text-[#0d7c73] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]" aria-hidden="true">
            <svg className="h-[18px] w-[18px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1zm3 15h2" />
            </svg>
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-base font-bold tracking-[-0.01em] text-[#1c2230] sm:text-lg">{snapshot.groupTitle}</h1>
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-[#647084]">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#10b981] shadow-[0_0_0_2.5px_rgba(16,185,129,0.16)]" aria-hidden="true" />
              <span className="truncate">局域网实时采集 · 图片会同步到电脑{activeSystem ? ` · 当前系统：${activeSystem.title}` : ''}</span>
            </p>
          </div>
          {!pending && /Android/i.test(navigator.userAgent) && !inLanApp &&
            <a className="shrink-0 py-3 text-sm font-medium text-blue-700" href={`intent://${location.host}/lan/${token}#Intent;scheme=pictureocr;package=com.galact.pictureocr.mobile;end`}>用 APP 采集</a>}
        </div>
      </header>
      <div className="mx-auto max-w-3xl space-y-3.5 px-4 pt-4">
        {message && <p role="status" className="rounded-[12px] border border-[#bde6e0] bg-[#eef9f7] px-3.5 py-2.5 text-sm text-[#0b665f]">{message}</p>}
        {preview && preview.target.token === token && <LanPhotoBatch files={preview.files} cancel={() => setPreview(null)} send={() => {
          const { files, target } = preview;
          setPreview(null);
          batch.current = { remaining: files.slice(1), total: files.length };
          fileTargetRef.current = target;
          void uploadImage(target.projectId, target.assetId, target.itemId, files[0]);
        }} />}
        {recoveryPanel}
        {snapshot.systems.length === 0 ? <p className="rounded-[16px] border border-[#e3e7ef] bg-white p-4 text-sm text-[#647084] shadow-[0_1px_2px_rgba(15,23,42,0.04)]">电脑端项目组暂无系统，请先在电脑端创建系统。</p> : <>
        {multiSystem && <section aria-labelledby="system-picker-title" className="rounded-[16px] border border-[#e3e7ef] bg-white p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_6px_18px_rgba(15,23,42,0.03)]"><h2 id="system-picker-title" className="text-xs font-semibold text-[#7b8496]">采集系统</h2><nav aria-label="选择系统" className="mt-2 flex gap-2 overflow-x-auto pb-1">{snapshot.systems.map((system) => <button key={system.projectId} type="button" onClick={() => selectSystem(system.projectId)} aria-pressed={system.projectId === activeSystemId} className={`min-h-11 shrink-0 rounded-[10px] border px-3.5 text-sm font-medium transition-all ${system.projectId === activeSystemId ? 'border-[#96dcd4] bg-[#e2f5f2] font-semibold text-[#0b665f] shadow-[0_1px_2px_rgba(13,148,136,0.08)]' : 'border-[#e3e7ef] bg-[#f8fafc] text-[#556072] hover:bg-[#edf1f6]'}`}>{system.title}</button>)}</nav></section>}
        {!inLanApp && <section aria-labelledby="capture-source-mode-title" className="rounded-[16px] border border-[#e3e7ef] bg-white p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_6px_18px_rgba(15,23,42,0.03)]"><h2 id="capture-source-mode-title" className="text-xs font-semibold text-[#7b8496]">图片来源方式</h2><div className="mt-2 grid gap-2 sm:grid-cols-2"><button type="button" onClick={() => setSourceMode('system')} aria-pressed={captureSourceMode === 'system'} className={`min-h-11 rounded-[12px] border p-3 text-left text-sm transition-all ${captureSourceMode === 'system' ? 'border-[#96dcd4] bg-[#eef9f7] font-semibold text-[#0b665f]' : 'border-[#e3e7ef] bg-[#f8fafc] text-[#475266] hover:bg-[#f1f4f9]'}`}>系统选择（推荐）<span className="mt-1 block text-xs font-normal text-[#647084]">适合微信、华为和雨云等会自行提供拍照或选图的浏览器。</span></button><button type="button" onClick={() => setSourceMode('separate')} aria-pressed={captureSourceMode === 'separate'} className={`min-h-11 rounded-[12px] border p-3 text-left text-sm transition-all ${captureSourceMode === 'separate' ? 'border-[#96dcd4] bg-[#eef9f7] font-semibold text-[#0b665f]' : 'border-[#e3e7ef] bg-[#f8fafc] text-[#475266] hover:bg-[#f1f4f9]'}`}>拍照/相册分开选择<span className="mt-1 block text-xs font-normal text-[#647084]">拍照或从相册选择，适合 Chrome 等浏览器。</span></button></div></section>}
        <nav aria-label="检查分类" className="flex gap-2 overflow-x-auto pb-1">{(activeSystem?.categories ?? []).map((category) => <button key={category.id} type="button" onClick={() => selectCategory(category.id)} className={`min-h-11 shrink-0 rounded-[10px] border px-3.5 text-sm font-medium transition-all ${category.id === activeCategoryId ? 'border-[#96dcd4] bg-[#e2f5f2] font-semibold text-[#0b665f] shadow-[0_1px_2px_rgba(13,148,136,0.08)]' : 'border-[#e3e7ef] bg-white text-[#556072] hover:bg-[#f6f8fb]'}`}>{category.name}</button>)}</nav>
        <section aria-label="资产" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">{visibleAssets.map((asset) => {
          const hasMissing = asset.items.some((i) => i.required && i.imageCount === 0);
          const hasRequired = asset.items.some((i) => i.required);
          return (
            <button key={asset.id} type="button" onClick={() => selectAsset(asset.id)} className={`min-h-16 rounded-[14px] border p-3 text-left text-sm transition-all ${asset.id === activeAsset?.id ? 'border-[#78cfc5] bg-[#f3fbf9] font-semibold text-[#0b665f] shadow-[0_0_0_2px_rgba(13,148,136,0.10),0_4px_12px_rgba(15,23,42,0.04)]' : 'border-[#e3e7ef] bg-white text-[#1c2230] shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-[#cfd6e2]'}`}>
              <span className="flex items-start gap-2">
                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${hasMissing ? 'bg-[#ef4444]' : hasRequired ? 'bg-[#10b981]' : 'bg-[#cbd3df]'}`} aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{asset.name}</span>
              </span>
              <span className="mt-1.5 block pl-4 text-xs font-normal text-[#8a94a6] tabular-nums">{asset.items.length} 项</span>
            </button>
          );
        })}</section>
        {(!activeAsset || !activeSystem) ? <p className="rounded-[16px] border border-[#e3e7ef] bg-white p-4 text-sm text-[#647084] shadow-[0_1px_2px_rgba(15,23,42,0.04)]">请选择资产。</p> : <section className="space-y-3">{activeAsset.items.length === 0 ? <p className="rounded-[16px] border border-[#e3e7ef] bg-white p-4 text-sm text-[#647084] shadow-[0_1px_2px_rgba(15,23,42,0.04)]">此资产暂无检查项，请联系电脑端补充。</p> : activeAsset.items.map((item) => <article key={item.id} className={inLanApp ? 'flex items-center gap-2.5 rounded-[14px] border border-[#e3e7ef] bg-white p-3 shadow-sm' : 'rounded-[16px] border border-[#e3e7ef] bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_6px_18px_rgba(15,23,42,0.035)]'}>
          <div className="min-w-0 flex-1 break-words"><div className="flex items-start justify-between gap-3"><div className="flex min-w-0 items-center gap-2"><span className={`h-2 w-2 shrink-0 rounded-full ${item.required ? (item.imageCount > 0 ? 'bg-[#10b981] shadow-[0_0_0_2.5px_rgba(16,185,129,0.14)]' : 'bg-[#ef4444] shadow-[0_0_0_2.5px_rgba(239,68,68,0.13)]') : 'bg-[#cbd3df]'}`} aria-hidden="true" /><h2 className="text-[15px] font-semibold leading-6 text-[#1c2230]">{item.label}</h2></div>{item.required && <span className={`shrink-0 rounded-[7px] border px-2 py-0.5 text-xs font-semibold ${item.imageCount > 0 ? 'border-[#c4eae5] bg-[#eef9f7] text-[#0b665f]' : 'border-[#f5c6ca] bg-[#fff5f5] text-[#c53030]'}`}>必填</span>}</div><p className="mt-2 text-xs text-[#647084] tabular-nums">已同步 {item.imageCount} 张</p></div><input ref={(node) => { inputRefs.current[item.id] = node; }} type="file" multiple accept={ACCEPTED_IMAGE_TYPES} className="hidden" onChange={(event) => { chooseFiles(activeSystem.projectId, activeAsset.id, item.id, event.target.files); event.currentTarget.value = ''; }} /><input ref={(node) => { cameraInputRefs.current[item.id] = node; }} type="file" accept={ACCEPTED_IMAGE_TYPES} capture="environment" className="hidden" onChange={(event) => { void uploadImage(activeSystem.projectId, activeAsset.id, item.id, event.target.files?.[0]); event.currentTarget.value = ''; }} /><input ref={(node) => { galleryInputRefs.current[item.id] = node; }} type="file" multiple accept={ACCEPTED_IMAGE_TYPES} className="hidden" onChange={(event) => { chooseFiles(activeSystem.projectId, activeAsset.id, item.id, event.target.files); event.currentTarget.value = ''; }} />{inLanApp ? <div className="flex shrink-0 gap-1.5">
            {(['拍照', '相册'] as const).map(label => <button key={label} type="button" disabled={!!pending} className={`min-h-11 rounded-[10px] border px-2.5 text-xs font-semibold disabled:opacity-50 ${label === '拍照' ? 'border-[#b8e6e0] bg-[#eef9f7] text-[#0d7c73]' : 'border-[#e3e7ef] bg-white text-[#475266]'}`} onClick={() => {
              fileTargetRef.current = { projectId: activeSystem.projectId, token, assetId: activeAsset.id, itemId: item.id };
              const inputs = label === '拍照' ? cameraInputRefs : galleryInputRefs;
              inputs.current[item.id]?.click();
            }}>{label}</button>)}
          </div> : <><button type="button" onClick={() => openImagePicker(activeAsset.id, item.id)} disabled={pending !== null} className={`${primaryBtn} mt-3 w-full`}>{uploadingItemId === item.id ? '正在同步...' : '拍照 / 选择图片'}</button>{captureSourceMode === 'system' && <p className="mt-2 text-xs leading-5 text-[#8a94a6]">若未出现拍照选项，请切换“拍照/相册分开选择”；vivo 自带浏览器仍可能只提供相册。</p>}</>}</article>)}</section>}
        </>}
      </div>
      {captureSourceMode === 'separate' && captureTarget && <div className="fixed inset-0 z-20 flex items-end bg-slate-900/20 p-4 backdrop-blur-[3px] sm:items-center sm:justify-center"><section role="dialog" aria-modal="true" aria-labelledby="capture-source-title" className="w-full max-w-sm rounded-[18px] border border-[#e3e7ef] bg-white p-5 shadow-[0_16px_44px_rgba(15,23,42,0.14)]"><h2 id="capture-source-title" className="text-base font-semibold text-[#1c2230]">选择图片来源</h2><p className="mt-1 text-sm text-[#647084]">{cameraFallbackAvailable ? '网页相机不可用，可使用系统相机回退或从相册选择。' : '拍摄新照片，或从相册选择已有图片。'}</p><div className="mt-4 grid gap-2">{cameraFallbackAvailable ? <button type="button" onClick={useCameraInputFallback} disabled={uploadingItemId !== null} className={primaryBtn}>使用系统相机回退</button> : <button type="button" onClick={startWebCamera} disabled={uploadingItemId !== null} className={primaryBtn}>拍照</button>}<button type="button" onClick={chooseGallery} disabled={uploadingItemId !== null} className={secondaryBtn}>从相册选择</button><button type="button" onClick={() => { setCaptureTarget(null); setCameraFallbackAvailable(false); }} disabled={uploadingItemId !== null} className="min-h-11 rounded-[10px] px-4 text-sm font-medium text-[#647084] hover:bg-[#edf1f6] disabled:opacity-50">取消</button></div></section></div>}
      {cameraTarget && <div className="fixed inset-0 z-30 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[3px]"><section role="dialog" aria-modal="true" aria-labelledby="camera-preview-title" className="w-full max-w-lg rounded-[18px] border border-[#e3e7ef] bg-white p-5 shadow-[0_16px_44px_rgba(15,23,42,0.16)]"><h2 id="camera-preview-title" className="text-base font-semibold text-[#1c2230]">相机预览</h2><p className="mt-1 text-sm text-[#647084]">确认画面后点击“确认拍照”。</p><video ref={cameraVideoRef} autoPlay muted playsInline onLoadedMetadata={(event) => { void event.currentTarget.play().then(() => setCameraReady(true)).catch(() => setMessage('相机预览无法播放，请改用系统相机或从相册选择。')); }} className="mt-4 aspect-[4/3] w-full rounded-[12px] bg-[#1c2230] object-cover" /><div className="mt-4 grid gap-2 sm:grid-cols-2"><button type="button" onClick={captureCameraFrame} disabled={!cameraReady || cameraEncoding || uploadingItemId !== null} className={primaryBtn}>确认拍照</button><button type="button" onClick={closeCameraPreview} disabled={uploadingItemId !== null} className={secondaryBtn}>取消</button></div></section></div>}
      {dialog}
    </main>
  );
};

export default LanMobileCollector;
