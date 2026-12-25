import type { ImageData, ProjectDocument, ProjectGroup } from '../types';
import { addImageToProject, listBackupProjectIds, mirrorRevision, readLibraryBackupSnapshot, readProjectBackupSnapshot, restoreMirrorSnapshot } from './db';
import { validateBackupDocument, validateBackupGroup } from './backupValidation';
import { buildStoredImage, stripInlineImageData, type StoredImage } from './imageStore';
import { blobToDataUrl, dataUrlToBlob } from './imageCompression';
import { sha256Hex } from './archiveFormat';

export interface NasSyncState {
  enabled: boolean;
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string;
}
export interface NasHealth { protocol: number; ok: boolean; projectCount: number; imageCount: number }
interface Session { authorization: string; controller: AbortController }
interface RemoteImage { imageId: string; size: number; mimeType: string; sha256: string }
interface Library {
  projects: { document: ProjectDocument; images: RemoteImage[]; revision: string }[];
  groups: ProjectGroup[];
  groupRevisions: Record<string, string>;
}
const initial: NasSyncState = { enabled: false, syncing: false, lastSyncAt: null, lastError: '' };
let state = initial;
let session: Session | undefined;
const listeners = new Set<() => void>();
const timers = new Map<string, number>();
export function getNasSyncState() { return state; }
export function subscribeNasState(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(patch: Partial<NasSyncState>) {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
}
function active() {
  if (!session || !state.enabled) throw new Error('请先启用自托管镜像');
  return session;
}
function id(value: string) {
  if (!value || value === '.' || value === '..') throw new Error('镜像标识无效');
  return encodeURIComponent(value);
}
function digest(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('镜像摘要或版本无效');
  return value;
}
async function request(s: Session, path: string, init: RequestInit = {}) {
  const response = await fetch(`/api/nas/${path}`, {
    ...init, credentials: 'omit', cache: 'no-store', mode: 'same-origin', redirect: 'error',
    headers: { ...init.headers, Authorization: s.authorization },
    signal: AbortSignal.any([s.controller.signal, AbortSignal.timeout(90000)]),
  });
  if (response.status === 412) throw new Error('远端版本冲突，未覆盖。请先导出本机数据包并核对远端内容。');
  if (!response.ok) throw new Error(`镜像请求失败（${response.status}），请检查授权和数据完整性。`);
  return response;
}
async function health(s: Session): Promise<NasHealth> {
  const data = await (await request(s, 'health')).json();
  if (!data.ok || data.protocol !== 2) throw new Error('自托管服务版本不兼容');
  return data;
}
export async function getNasHealth() { return health(active()); }
export function disableNas() {
  session?.controller.abort();
  session = undefined;
  timers.forEach(timer => window.clearTimeout(timer));
  timers.clear();
  update(initial);
}
export async function enableNas(password: string) {
  if (!window.isSecureContext || window.evidenceData || !/^https?:$/.test(location.protocol) || !password.trim()) throw new Error('需要安全的 Web 环境和读写密码');
  disableNas();
  const bytes = new TextEncoder().encode(`writer:${password}`);
  const s = { authorization: `Basic ${btoa(String.fromCharCode(...bytes))}`, controller: new AbortController() };
  session = s;
  try {
    await health(s);
    s.controller.signal.throwIfAborted();
    update({ enabled: true });
  } catch (error) {
    if (session === s) disableNas();
    throw error;
  }
}

// 只有本机成功发布或实际恢复的版本可作下一次条件写的基线，不能直接采用刚查询的远端版本。
async function publish(s: Session, path: string, payload: unknown, mergedRevision?: string) {
  const previous = mergedRevision ?? await mirrorRevision(path);
  const response = await request(s, path, {
    method: 'PUT', body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json', ...(previous ? { 'If-Match': `"${digest(previous)}"` } : { 'If-None-Match': '*' }) },
  });
  const result = await response.json();
  await mirrorRevision(path, digest(result.revision));
}
function imagePath(path: string, image: RemoteImage) {
  return `${path}/images/${id(image.imageId)}?sha256=${digest(image.sha256)}`;
}
interface ImageListing {
  images: RemoteImage[];
  revision: string;
  mobile?: { base: string; uploads: { previous: string; assetId: string; itemId: string; ref: ImageData }[] };
}

async function mergeMobile(s: Session, path: string, baseline: string, list: ImageListing, doc: ProjectDocument) {
  const pending = list.mobile;
  if (!pending || !Array.isArray(pending.uploads) || !pending.uploads.length ||
      (baseline !== list.revision && baseline !== pending.base && !pending.uploads.some(row => row.previous === baseline))) {
    throw new Error('手机采集版本与本机不一致，未覆盖远端数据。');
  }
  const revision = digest(list.revision);
  const manifest = new Map(list.images.map(meta => [meta.imageId, meta]));
  for (const { assetId, itemId, ref } of pending.uploads) {
    const meta = manifest.get(ref.id);
    const target = doc.assets.find(a => a.id === assetId)?.items.find(i => i.id === itemId);
    if (!meta || !target || typeof ref.id !== 'string' || !ref.id || ref.data !== undefined ||
        ![ref.fileName, ref.caption, ref.uploadedAt].every(v => typeof v === 'string')) {
      throw new Error('手机照片或目标检查项无效，未确认同步。');
    }
    if (target.images.some(image => image.id === ref.id)) continue;
    const blob = await (await request(s, imagePath(path, meta))).blob();
    if (blob.size !== meta.size || blob.type !== meta.mimeType || await sha256Hex(await blob.arrayBuffer()) !== meta.sha256) {
      throw new Error('手机照片校验失败');
    }
    const data = await blobToDataUrl(blob);
    s.controller.signal.throwIfAborted();
    await addImageToProject(doc.id, assetId, itemId, { ...ref, data }, 'mirror');
  }
  return revision;
}

async function syncProject(s: Session, projectId: string, manual = false) {
  let result = await readProjectBackupSnapshot(projectId);
  if (result.status === 'archived') return false;
  const path = `projects/${id(projectId)}`;
  const known = new Set<string>();
  const baseline = await mirrorRevision(path);
  let mergedRevision: string | undefined;
  if (baseline) {
    const list: ImageListing = await (await request(s, `${path}/images`)).json();
    for (const meta of list.images) known.add(imagePath(path, meta));
    if (list.mobile) {
      if (!manual) throw new Error('有手机照片待接收，请返回首页执行全量同步。');
      mergedRevision = await mergeMobile(s, path, baseline, list, result.snapshot.document);
      result = await readProjectBackupSnapshot(projectId);
      if (result.status === 'archived') return false;
    }
  }
  const { document, group, images } = result.snapshot;
  const manifest: RemoteImage[] = [];
  for (const record of images) {
    const blob = dataUrlToBlob(record.data);
    const meta = { imageId: record.imageId, size: blob.size, mimeType: blob.type, sha256: await sha256Hex(await blob.arrayBuffer()) };
    const url = imagePath(path, meta);
    if (!known.has(url)) await request(s, url, { method: 'PUT', body: blob });
    manifest.push(meta);
  }
  if (group) await publish(s, `groups/${id(group.id)}`, group);
  const stripped = stripInlineImageData(document, new Set(images.map(image => image.imageId)));
  await publish(s, path, { document: stripped, images: manifest }, mergedRevision);
  return true;
}
function message(error: unknown) {
  return error instanceof Error ? error.message : '镜像操作失败，请重试。';
}
// 手动同步、恢复和后台写共用跨标签页锁，获取锁之后才读取本机快照。
async function exclusive<T>(s: Session, run: () => Promise<T>) {
  return navigator.locks.request('picture-ocr:mirror', { signal: s.controller.signal }, async () => {
    update({ syncing: true });
    try { return await run(); }
    catch (error) {
      if (s === session) update({ lastError: message(error) });
      throw error;
    } finally { if (s === session) update({ syncing: false }); }
  });
}
export function notifyLocalChange(action: string, key: string) {
  const s = session;
  if (!s || !state.enabled) return;
  const timerKey = `${action.replace('-delete', '')}:${key}`;
  window.clearTimeout(timers.get(timerKey));
  timers.delete(timerKey);
  if (action.endsWith('-delete')) return;
  timers.set(timerKey, window.setTimeout(() => {
    timers.delete(timerKey);
    void exclusive(s, async () => {
      if (action === 'project') {
        if (!await syncProject(s, key)) return;
      } else {
        const { groups, defaultPreset } = await readLibraryBackupSnapshot();
        if (action === 'group') {
          const group = groups.find(item => item.id === key);
          if (group) await publish(s, `groups/${id(key)}`, group);
        } else if (defaultPreset) await publish(s, 'presets/default', defaultPreset.preset);
      }
      if (session === s) update({ lastSyncAt: Date.now() });
    }).catch(() => { /* 错误由 exclusive 显示，关闭页面授权导致的取消不再提示。 */ });
  }, 1200));
}
export async function syncAllToNas() {
  const s = active();
  return exclusive(s, async () => {
    const { groups, defaultPreset } = await readLibraryBackupSnapshot();
    let projects = 0;
    const failures: string[] = [];
    const attempt = async (task: () => Promise<void>) => {
      s.controller.signal.throwIfAborted();
      try { await task(); } catch (error) { failures.push(message(error)); }
    };
    if (defaultPreset) await attempt(() => publish(s, 'presets/default', defaultPreset.preset));
    for (const group of groups) await attempt(() => publish(s, `groups/${id(group.id)}`, group));
    for (const key of await listBackupProjectIds()) await attempt(async () => { if (await syncProject(s, key, true)) projects++; });
    if (s === session) update(failures.length ? { lastError: failures[0] } : { lastSyncAt: Date.now(), lastError: '' });
    return { projects, failed: failures.length };
  });
}
export async function restoreMissingFromNas() {
  const s = active();
  return exclusive(s, async () => {
    const library: Library = await (await request(s, 'library')).json();
    if (session === s) update({ lastError: '' });
    const local = new Set(await listBackupProjectIds());
    const groups = new Map(library.groups.map(group => [group.id, group]));
    const report = { restored: 0, skipped: 0, failed: 0 };
    for (const entry of library.projects) {
      s.controller.signal.throwIfAborted();
      try {
        const doc = entry.document;
        if (local.has(doc.id)) { report.skipped++; continue; }
        validateBackupDocument(doc, doc.id);
        const path = `projects/${id(doc.id)}`;
        const revision = digest(entry.revision);
        const group = doc.groupId ? groups.get(doc.groupId) : null;
        if (group === undefined) throw new Error('镜像缺少所属项目组');
        if (group) validateBackupGroup(group);
        const groupRevision = group && digest(library.groupRevisions[group.id]);
        const refs = new Map(doc.assets.flatMap(asset => asset.items.flatMap(item => item.images.map(image => [image.id, image] as const))));
        const images: StoredImage[] = [];
        for (const meta of entry.images) {
          const ref = refs.get(meta.imageId);
          if (!ref || ref.data !== undefined) throw new Error('镜像图片引用无效');
          refs.delete(meta.imageId);
          const blob = await (await request(s, imagePath(path, meta))).blob();
          if (blob.size !== meta.size || blob.type !== meta.mimeType || await sha256Hex(await blob.arrayBuffer()) !== meta.sha256) throw new Error('镜像图片校验失败');
          const record = buildStoredImage(doc.id, { ...ref, data: await blobToDataUrl(blob) });
          if (!record) throw new Error('镜像图片不可用');
          images.push(record);
        }
        if (refs.size) throw new Error('镜像缺少图片');
        s.controller.signal.throwIfAborted();
        const result = await restoreMirrorSnapshot({ document: doc, images, group, defaultPreset: null });
        if (result.status !== 'restored') throw new Error(result.message);
        await mirrorRevision(path, revision);
        if (group && groupRevision) await mirrorRevision(`groups/${id(group.id)}`, groupRevision);
        report.restored++;
      } catch (error) {
        report.failed++;
        if (s === session) update({ lastError: message(error) });
      }
    }
    return report;
  });
}
