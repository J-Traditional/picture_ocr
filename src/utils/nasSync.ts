/**
 * 飞牛 NAS 自动同步（方案 A：IndexedDB 仍是本地工作库，飞牛保存项目 JSON + 截图原文件）。
 *
 * - 本地保存/增删项目、图片、项目组、默认预设后由 db.ts 触发；
 * - 每项目防抖上传，图片逐张上传，不一次性把整个项目 Base64 读进内存；
 * - 提供手动全量同步和从飞牛恢复本机缺失项目。
 */
import type { ImageData, ProjectDocument, ProjectGroup, ProjectPreset } from '../types';
import {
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

export interface NasHealth {
  ok: boolean;
  projectCount: number;
  imageCount: number;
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
  const mimeType = record.mimeType || blob.type || 'application/octet-stream';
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
    throw new Error(`截图上传失败（${response.status}）`);
  }
}

interface RemoteImage { imageId: string; mimeType: string; size: number }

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

  await nasJson<{ ok: boolean }>(`/projects/${enc(projectId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(stripped),
  });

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
  return enqueue(projectChains, projectId, async () => {
    try {
      await syncProject(projectId);
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      setState({ lastError: messageOf(error) });
    }
  });
}

function runGroupSync(groupId: string): Promise<void> {
  return enqueue(groupChains, groupId, async () => {
    try {
      const group = await loadProjectGroup(groupId);
      if (group) await putGroup(group);
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      setState({ lastError: messageOf(error) });
    }
  });
}

function runPresetSync(): void {
  presetChain = presetChain.catch(() => undefined).then(async () => {
    try {
      await putPreset(await getDefaultPreset());
      setState({ lastSyncAt: Date.now(), lastError: '' });
    } catch (error) {
      setState({ lastError: messageOf(error) });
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
    void nasFetch(`/projects/${enc(id)}`, { method: 'DELETE' }).catch((error) => setState({ lastError: messageOf(error) }));
    return;
  }
  if (action === 'group-delete') {
    const timer = groupTimers.get(id);
    if (typeof window !== 'undefined' && timer !== undefined) { window.clearTimeout(timer); groupTimers.delete(id); }
    void nasFetch(`/groups/${enc(id)}`, { method: 'DELETE' }).catch((error) => setState({ lastError: messageOf(error) }));
    return;
  }
  if (action === 'image-delete') {
    void nasFetch(`/projects/${enc(id)}/images/${enc(extra)}`, { method: 'DELETE' }).catch((error) => setState({ lastError: messageOf(error) }));
  }
}

export interface NasSyncReport {
  projects: number;
  failed: number;
}

/** 全量同步本机库到飞牛（初始同步/手动按钮）。 */
export async function syncAllToNas(): Promise<NasSyncReport> {
  if (state.syncing) return { projects: 0, failed: 0 };
  setState({ syncing: true, lastError: '' });
  let projects = 0;
  let failed = 0;
  try {
    await nasFetch('/health');
    const preset = await getDefaultPreset();
    try { await putPreset(preset); } catch (error) { failed += 1; setState({ lastError: messageOf(error) }); }
    for (const entry of await listProjectGroups()) {
      if (!entry.group) continue;
      try {
        await putGroup(entry.group);
      } catch (error) {
        failed += 1;
        setState({ lastError: messageOf(error) });
      }
    }
    for (const projectId of await listBackupProjectIds()) {
      try {
        await syncProject(projectId);
        projects += 1;
      } catch (error) {
        failed += 1;
        setState({ lastError: messageOf(error) });
      }
    }
    setState({ lastSyncAt: Date.now(), lastError: failed > 0 ? state.lastError : '' });
    return { projects, failed };
  } catch (error) {
    setState({ lastError: messageOf(error) });
    return { projects, failed: failed + 1 };
  } finally {
    setState({ syncing: false });
  }
}

export interface NasRestoreReport {
  restored: number;
  skipped: number;
  invalid: number;
  failed: number;
}

/** 从飞牛恢复本机上不存在的项目（不覆盖已有项目）。 */
export async function restoreMissingFromNas(): Promise<NasRestoreReport> {
  const library = await nasJson<{
    projects: Array<{ document: ProjectDocument; images: Array<{ imageId: string; mimeType: string; size: number }> }>;
    groups: ProjectGroup[];
  }>('/library');
  const localIds = new Set(await listBackupProjectIds());
  const groups = new Map((library.groups ?? []).map((group) => [group.id, group]));
  const preset = await getDefaultPreset();
  let restored = 0;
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
      failed += 1;
      setState({ lastError: messageOf(error) });
    }
  }
  return { restored, skipped, invalid, failed };
}
