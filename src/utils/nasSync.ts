/**
 * 飞牛 NAS 自动同步（方案 A：IndexedDB 仍是本地工作库，飞牛保存项目 JSON + 截图原文件）。
 *
 * - 本地保存/增删项目、图片、项目组、默认预设后由 db.ts 触发；
 * - 每项目防抖上传，图片逐张上传，不一次性把整个项目 Base64 读进内存；
 * - 提供手动全量同步和从飞牛恢复本机缺失项目。
 */
import type { ImageData, ProjectDocument, ProjectGroup, ProjectPreset } from '../types';
import {
  addImageToProject,
  getDefaultPreset,
  getStoredImageRecord,
  listBackupProjectIds,
  listProjectGroups,
  listProjectImageIds,
  loadProject,
  loadProjectGroup,
  restoreBackup,
} from './db';
import {
  buildStoredImage,
  collectInlineImages,
  stripInlineImageData,
  type StoredImage,
} from './imageStore';
import { blobToDataUrl, dataUrlToBlob } from './imageCompression';
import { detectImageMime } from './imageMime';
import type { OpenedBackup } from './backupFormat';
import { validateBackupDocument, validateBackupGroup } from './backupValidation';

const API = '/api/nas';
const PROJECT_SYNC_DELAY_MS = 1200;
const GROUP_SYNC_DELAY_MS = 600;
const PRESET_SYNC_DELAY_MS = 600;

export interface NasSyncState {
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string;
}

let state: NasSyncState = { syncing: false, lastSyncAt: null, lastError: '' };
const listeners = new Set<(value: NasSyncState) => void>();

function setState(patch: Partial<NasSyncState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener(state);
}

export function getNasSyncState(): NasSyncState {
  return state;
}

export function subscribeNasState(listener: (value: NasSyncState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export class NasAuthError extends Error {
  readonly status: number;
  constructor(message = '需要登录飞牛存储') {
    super(message);
    this.name = 'NasAuthError';
    this.status = 401;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuthError(error: unknown): boolean {
  return error instanceof NasAuthError;
}

async function nasFetch(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`${API}${path}`, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...init,
  });
  if (!response.ok) {
    let detail = '';
    try {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as { error?: string };
        detail = parsed.error || text;
      } catch {
        detail = text;
      }
    } catch {
      detail = '';
    }
    if (response.status === 401) throw new NasAuthError(detail || '需要登录飞牛存储');
    throw new Error(`飞牛存储请求失败（${response.status}）${detail ? `：${detail.slice(0, 120)}` : ''}`);
  }
  return response;
}

async function nasJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await nasFetch(path, init);
  return await response.json() as T;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

let localSyncLock: Promise<void> = Promise.resolve();

/** 同一浏览器多标签页 / 手动与自动同步并发时串行执行，避免旧文档覆盖新合并的手机照片。 */
async function withSyncLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return await locks.request('picture-ocr-nas-sync', task);
  }
  const previous = localSyncLock;
  let release: () => void = () => undefined;
  localSyncLock = new Promise<void>((resolve) => { release = resolve; });
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
  }
}

export interface NasHealth {
  ok: boolean;
  projectCount: number;
  imageCount: number;
}

export interface NasAuthStatus {
  ok: boolean;
  configured: boolean;
  authenticated: boolean;
  mode?: string;
  username?: string | null;
}

export async function getNasAuthStatus(): Promise<NasAuthStatus> {
  return await nasJson<NasAuthStatus>('/auth/status');
}

export async function loginNas(code: string): Promise<void> {
  await nasJson<{ ok: boolean }>('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('nas-auth-changed'));
}

export async function logoutNas(): Promise<void> {
  await nasJson<{ ok: boolean }>('/auth/logout', { method: 'POST' });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('nas-auth-changed'));
}

export async function getNasHealth(): Promise<NasHealth> {
  return await nasJson<NasHealth>('/health');
}

function findImageRef(doc: ProjectDocument, imageId: string): ImageData | undefined {
  for (const asset of doc.assets ?? []) {
    for (const item of asset.items ?? []) {
      const found = item.images?.find((image) => image.id === imageId);
      if (found) return found;
    }
  }
  return undefined;
}

async function uploadImage(projectId: string, imageId: string, record: StoredImage): Promise<void> {
  const blob = dataUrlToBlob(record.data);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // 兼容旧版/旧数据包导入后 data URL 类型缺失或错误的情况：按真实文件头决定 Content-Type。
  const detected = detectImageMime(bytes);
  const mimeType = detected || record.mimeType || blob.type || 'application/octet-stream';
  const response = await fetch(`${API}/projects/${enc(projectId)}/images/${enc(imageId)}`, {
    method: 'PUT',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      'Content-Type': mimeType,
      'X-File-Name': encodeURIComponent(record.fileName || imageId),
    },
    body: blob,
  });
  if (!response.ok) {
    let detail = '';
    try {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as { error?: string };
        detail = parsed.error || text;
      } catch {
        detail = text;
      }
    } catch {
      detail = '';
    }
    const fileLabel = record.fileName || imageId;
    throw new Error(`截图上传失败（${response.status}）${detail ? `：${detail.slice(0, 120)}` : ''}（${fileLabel}，${mimeType}）`);
  }
}

interface RemoteImage { imageId: string; mimeType: string; size: number }

interface MobileUploadRecord {
  imageId: string;
  projectId: string;
  assetId: string;
  itemId: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  uploadedAt?: string;
}

function localContainsImage(doc: ProjectDocument, imageId: string): boolean {
  for (const asset of doc.assets ?? []) {
    for (const item of asset.items ?? []) {
      if ((item.images ?? []).some((image) => image.id === imageId)) return true;
    }
  }
  return false;
}

function localItemExists(doc: ProjectDocument, assetId: string, itemId: string): boolean {
  return Boolean((doc.assets ?? []).find((asset) => asset.id === assetId)?.items.find((item) => item.id === itemId));
}

/** 拉取手机 APK 直接上传到飞牛的照片，写入本机 IndexedDB 后确认消费，避免本机删除后再次被拉回。 */
async function pullMobileUploads(): Promise<number> {
  const data = await nasJson<{ uploads: MobileUploadRecord[] }>('/mobile/uploads');
  const uploads = Array.isArray(data.uploads) ? data.uploads : [];
  if (!uploads.length) return 0;
  let merged = 0;
  const touchedProjects = new Set<string>();
  const acknowledged: string[] = [];
  const errors: string[] = [];
  for (const upload of uploads) {
    if (!upload || typeof upload.imageId !== 'string' || typeof upload.projectId !== 'string'
      || typeof upload.assetId !== 'string' || typeof upload.itemId !== 'string') {
      continue;
    }
    try {
      const local = await loadProject(upload.projectId, { migrateLegacy: false });
      if (!local) continue;
      if (localContainsImage(local, upload.imageId)) {
        const stored = await getStoredImageRecord(upload.projectId, upload.imageId);
        if (stored) { acknowledged.push(upload.imageId); continue; }
      }
      if (local.archive) throw new Error(`系统 ${upload.projectId} 已归档，无法合并手机照片`);
      if (!localItemExists(local, upload.assetId, upload.itemId)) {
        throw new Error(`手机照片 ${upload.imageId} 对应的检查项在本机不存在`);
      }
      const response = await nasFetch(`/projects/${enc(upload.projectId)}/images/${enc(upload.imageId)}`);
      const bytes = await response.blob();
      const dataUrl = await blobToDataUrl(new Blob([bytes], { type: upload.mimeType || bytes.type || 'image/jpeg' }));
      await addImageToProject(upload.projectId, upload.assetId, upload.itemId, {
        id: upload.imageId,
        fileName: upload.fileName || `${upload.imageId}.jpg`,
        data: dataUrl,
        caption: '',
        uploadedAt: upload.uploadedAt || new Date().toISOString(),
      }, { notify: false });
      merged += 1;
      touchedProjects.add(upload.projectId);
      acknowledged.push(upload.imageId);
    } catch (error) {
      if (isAuthError(error)) throw error;
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  // ACK 前重新读取本机库核对：文档里确实有引用、images store 里确实有字节，才允许从飞牛队列删除。
  const verified: string[] = [];
  const docs = new Map<string, ProjectDocument | null>();
  for (const upload of uploads) {
    if (!acknowledged.includes(upload.imageId)) continue;
    try {
      let doc = docs.get(upload.projectId);
      if (doc === undefined) {
        doc = await loadProject(upload.projectId, { migrateLegacy: false });
        docs.set(upload.projectId, doc);
      }
      if (!doc || !localContainsImage(doc, upload.imageId)) throw new Error(`本机项目文档未包含手机照片 ${upload.imageId}`);
      const stored = await getStoredImageRecord(upload.projectId, upload.imageId);
      if (!stored) throw new Error(`本机图片库缺少手机照片 ${upload.imageId} 的原始字节`);
      verified.push(upload.imageId);
    } catch (error) {
      if (isAuthError(error)) throw error;
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (verified.length > 0) {
    await nasJson<{ ok: boolean }>('/mobile/uploads/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageIds: verified }),
    });
  }
  if (errors.length > 0) throw new Error(`合并手机照片失败：${errors[0].slice(0, 160)}`);
  return merged;
}
async function syncProject(projectId: string): Promise<void> {
  const doc = await loadProject(projectId);
  if (!doc) return;

  const inlineEntries = collectInlineImages(doc);
  const inlineIds = new Set(inlineEntries.map((entry) => entry.image.id));
  const inlineRecords = new Map<string, StoredImage>();
  for (const entry of inlineEntries) {
    const record = buildStoredImage(projectId, entry.image);
    if (record) inlineRecords.set(entry.image.id, record);
  }
  const stripped = stripInlineImageData(doc, inlineIds) as ProjectDocument;

  // 先写项目文档，再上传图片：后端要求项目已存在才允许写图片。
  await nasJson<{ ok: boolean }>(`/projects/${enc(projectId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(stripped),
  });

  const remoteList = await nasJson<{ images: RemoteImage[] }>(`/projects/${enc(projectId)}/images`);
  const remote = new Map(remoteList.images.map((image) => [image.imageId, image]));
  const storedIds = await listProjectImageIds(projectId);
  const localIds = new Set<string>([...storedIds, ...inlineIds]);

  for (const imageId of localIds) {
    const existing = remote.get(imageId);
    if (existing) continue;
    const record = inlineRecords.get(imageId) ?? await getStoredImageRecord(projectId, imageId);
    if (!record) continue;
    await uploadImage(projectId, imageId, record);
  }

  if (stripped.groupId) {
    const group = await loadProjectGroup(stripped.groupId);
    if (group) await putGroup(group);
  }
}

async function putGroup(group: ProjectGroup): Promise<void> {
  await nasJson<{ ok: boolean }>(`/groups/${enc(group.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(group),
  });
}

async function putPreset(preset: ProjectPreset): Promise<void> {
  await nasJson<{ ok: boolean }>('/presets/default', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(preset),
  });
}

const projectTimers = new Map<string, number>();
const groupTimers = new Map<string, number>();
let presetTimer: number | null = null;
const projectChains = new Map<string, Promise<void>>();
const groupChains = new Map<string, Promise<void>>();
let presetChain: Promise<void> = Promise.resolve();

function enqueue(map: Map<string, Promise<void>>, key: string, task: () => Promise<void>): Promise<void> {
  const previous = map.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  map.set(key, next);
  return next.finally(() => {
    if (map.get(key) === next) map.delete(key);
  });
}

function runProjectSync(projectId: string): Promise<void> {
  return enqueue(projectChains, projectId, () => withSyncLock(async () => {
    try {
      await syncProject(projectId);
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      if (!isAuthError(error)) setState({ lastError: messageOf(error) });
    }
  }));
}

function runGroupSync(groupId: string): Promise<void> {
  return enqueue(groupChains, groupId, async () => {
    try {
      const group = await loadProjectGroup(groupId);
      if (group) await putGroup(group);
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      if (!isAuthError(error)) setState({ lastError: messageOf(error) });
    }
  });
}

function runPresetSync(): void {
  presetChain = presetChain.catch(() => undefined).then(async () => {
    try {
      await putPreset(await getDefaultPreset());
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      if (!isAuthError(error)) setState({ lastError: messageOf(error) });
    }
  });
}

function scheduleProject(projectId: string): void {
  if (typeof window === 'undefined') return;
  const existing = projectTimers.get(projectId);
  if (existing !== undefined) window.clearTimeout(existing);
  projectTimers.set(projectId, window.setTimeout(() => {
    projectTimers.delete(projectId);
    void runProjectSync(projectId);
  }, PROJECT_SYNC_DELAY_MS));
}

function scheduleGroup(groupId: string): void {
  if (typeof window === 'undefined') return;
  const existing = groupTimers.get(groupId);
  if (existing !== undefined) window.clearTimeout(existing);
  groupTimers.set(groupId, window.setTimeout(() => {
    groupTimers.delete(groupId);
    void runGroupSync(groupId);
  }, GROUP_SYNC_DELAY_MS));
}

function schedulePreset(): void {
  if (typeof window === 'undefined') return;
  if (presetTimer !== null) window.clearTimeout(presetTimer);
  presetTimer = window.setTimeout(() => {
    presetTimer = null;
    runPresetSync();
  }, PRESET_SYNC_DELAY_MS);
}

export type NasChangeAction = 'project' | 'project-delete' | 'group' | 'group-delete' | 'preset' | 'image-delete';

/** 由 db.ts 在本地事务成功后调用；网络失败只记录状态，不阻塞本地操作。 */
export function notifyLocalChange(action: NasChangeAction, id: string, extra = ''): void {
  if (action === 'project') {
    scheduleProject(id);
    return;
  }
  if (action === 'group') {
    scheduleGroup(id);
    return;
  }
  if (action === 'preset') {
    schedulePreset();
    return;
  }
  if (action === 'project-delete') {
    const timer = projectTimers.get(id);
    if (typeof window !== 'undefined' && timer !== undefined) { window.clearTimeout(timer); projectTimers.delete(id); }
    void nasFetch(`/projects/${enc(id)}`, { method: 'DELETE' }).catch((error) => { if (!isAuthError(error)) setState({ lastError: messageOf(error) }); });
    return;
  }
  if (action === 'group-delete') {
    const timer = groupTimers.get(id);
    if (typeof window !== 'undefined' && timer !== undefined) { window.clearTimeout(timer); groupTimers.delete(id); }
    void nasFetch(`/groups/${enc(id)}`, { method: 'DELETE' }).catch((error) => { if (!isAuthError(error)) setState({ lastError: messageOf(error) }); });
    return;
  }
  if (action === 'image-delete') {
    void nasFetch(`/projects/${enc(id)}/images/${enc(extra)}`, { method: 'DELETE' }).catch((error) => { if (!isAuthError(error)) setState({ lastError: messageOf(error) }); });
  }
}

export interface NasSyncReport {
  projects: number;
  failed: number;
  merged: number;
}

/** 全量同步本机库到飞牛（初始同步/手动按钮）。 */
export async function syncAllToNas(): Promise<NasSyncReport> {
  if (state.syncing) return { projects: 0, failed: 0, merged: 0 };
  try {
    const auth = await getNasAuthStatus();
    if (!auth.authenticated) return { projects: 0, failed: 0, merged: 0 };
  } catch {
    return { projects: 0, failed: 0, merged: 0 };
  }
  return await withSyncLock(syncAllToNasLocked);
}

async function syncAllToNasLocked(): Promise<NasSyncReport> {
  if (state.syncing) return { projects: 0, failed: 0, merged: 0 };
  setState({ syncing: true, lastError: '' });
  let projects = 0;
  let failed = 0;
  let merged = 0;
  try {
    await nasFetch('/health');
    merged += await pullMobileUploads();
    const preset = await getDefaultPreset();
    try { await putPreset(preset); } catch (error) { failed += 1; setState({ lastError: messageOf(error) }); }
    for (const entry of await listProjectGroups()) {
      if (!entry.group) continue;
      try {
        await putGroup(entry.group);
      } catch (error) {
        if (isAuthError(error)) throw error;
        failed += 1;
        setState({ lastError: messageOf(error) });
      }
    }
    for (const projectId of await listBackupProjectIds()) {
      try {
        await syncProject(projectId);
        projects += 1;
      } catch (error) {
        if (isAuthError(error)) throw error;
        failed += 1;
        setState({ lastError: messageOf(error) });
      }
    }
    setState({ lastSyncAt: Date.now(), lastError: failed > 0 ? state.lastError : '' });
    return { projects, failed, merged };
  } catch (error) {
    setState({ lastError: messageOf(error) });
    return { projects, failed: failed + 1, merged };
  } finally {
    setState({ syncing: false });
  }
}

export interface NasRestoreReport {
  restored: number;
  merged: number;
  skipped: number;
  invalid: number;
  failed: number;
}

/** 从飞牛恢复本机上不存在的项目，并把飞牛上新增的图片合并到已有项目（不覆盖本机照片）。 */
export async function restoreMissingFromNas(): Promise<NasRestoreReport> {
  return await withSyncLock(restoreMissingFromNasLocked);
}

async function restoreMissingFromNasLocked(): Promise<NasRestoreReport> {
  const library = await nasJson<{
    projects: Array<{ document: ProjectDocument; images: Array<{ imageId: string; mimeType: string; size: number }> }>;
    groups: ProjectGroup[];
  }>('/library');
  const localIds = new Set(await listBackupProjectIds());
  const groups = new Map((library.groups ?? []).map((group) => [group.id, group]));
  const preset = await getDefaultPreset();
  let restored = 0;
  let merged = 0;
  let skipped = 0;
  let invalid = 0;
  let failed = 0;

  for (const entry of library.projects ?? []) {
    const doc = entry.document;
    if (!doc?.id) { invalid += 1; continue; }
    if (localIds.has(doc.id)) { skipped += 1; continue; }
    try {
      try {
        validateBackupDocument(doc, doc.id);
        const docGroup = doc.groupId ? groups.get(doc.groupId) ?? null : null;
        if (docGroup) validateBackupGroup(docGroup);
      } catch {
        invalid += 1;
        continue;
      }
      const records: StoredImage[] = [];
      for (const meta of entry.images ?? []) {
        const response = await nasFetch(`/projects/${enc(doc.id)}/images/${enc(meta.imageId)}`);
        const bytes = await response.blob();
        const data = await blobToDataUrl(new Blob([bytes], { type: meta.mimeType || bytes.type || 'image/jpeg' }));
        const ref = findImageRef(doc, meta.imageId);
        const record = buildStoredImage(doc.id, {
          id: meta.imageId,
          fileName: ref?.fileName || `${meta.imageId}.jpg`,
          data,
          caption: ref?.caption || '',
          uploadedAt: ref?.uploadedAt || new Date().toISOString(),
        });
        if (!record) throw new Error(`飞牛图片记录无效：${meta.imageId}`);
        records.push(record);
      }
      const group = doc.groupId ? groups.get(doc.groupId) ?? null : null;
      if (doc.groupId && !group) throw new Error('飞牛上缺少该项目所属的项目组');
      const manifest = {
        format: 'evidence-backup',
        version: 1,
        libraryId: 'nas',
        generationId: 'nas',
        createdAt: Date.now(),
        appVersion: 'nas',
        kind: 'project',
        project: { document: doc, group, defaultPreset: { id: 'defaultPreset', preset } },
        packageChecksum: '0'.repeat(64),
        archiveChecksum: '0'.repeat(64),
        signature: '0'.repeat(64),
        checksum: '0'.repeat(64),
      };
      const opened = { manifest, images: records } as unknown as OpenedBackup;
      const result = await restoreBackup(opened, { restoreDefaultPreset: false });
      if (result.status === 'restored') restored += 1;
      else skipped += 1;
    } catch (error) {
      if (isAuthError(error)) throw error;
      failed += 1;
      setState({ lastError: messageOf(error) });
    }
  }
  try {
    merged = await pullMobileUploads();
  } catch (error) {
    if (isAuthError(error)) throw error;
    failed += 1;
    setState({ lastError: messageOf(error) });
  }
  return { restored, merged, skipped, invalid, failed };
}
