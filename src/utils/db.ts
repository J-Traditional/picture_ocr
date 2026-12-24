import type {
  ArchiveInfo,
  Asset,
  Category,
  ImageData,
  ProjectDocument,
  ProjectGroup,
  ProjectGroupSummary,
  ProjectMeta,
  ProjectPreset,
  ProjectSummary,
} from '../types';
import { createDefaultMeta, createPresetAssets } from '../data/defaults';
import { DEFAULT_PRESET, GENERIC_PROFILE, LEGACY_PROFILE, cloneProfile, normalizeProfile, parsePreset, legacyPresetFromDocument } from './preset';
import { recordError } from './errorLog';
import { trackWrite } from './pendingWrites';
import type { OpenedBackup } from './backupFormat';
import { hasLibraryHistory, inspectStorageHistory } from './storageHistory';
import { createEmptyRepairReport, planSummaryRepair, type SummaryRepairReport } from './summaryRepair';
import { validateBackupDocument, validateBackupGroup, validateBackupPreset, validateLibraryBackupSnapshot, type LibraryBackupSnapshot } from './backupValidation';
import {
  IMAGES_PROJECT_INDEX,
  IMAGES_STORE_NAME,
  buildStoredImage,
  collectImageRefs,
  collectInlineImages,
  estimateBase64Bytes,
  imageRecordKey,
  planImageReconcile,
  planMigrationTargets,
  stripInlineImageData,
  type ImageReconcilePlan,
  type MigrationState,
  type StoredImage,
} from './imageStore';

const DB_NAME = 'evidence-collector-db';
const DB_VERSION = 6;
const LEGACY_STORE_NAME = 'project';
const PROJECTS_STORE_NAME = 'projects';
const PROJECT_GROUPS_STORE_NAME = 'projectGroups';
const PROJECT_SUMMARIES_STORE_NAME = 'projectSummaries';
const SETTINGS_STORE_NAME = 'settings';
const DEFAULT_PRESET_KEY = 'defaultPreset';
const LEGACY_PRESET_ONBOARDING_KEY = 'legacyPresetOnboarding';
const LEGACY_PROJECT_ID = 'current';

// 存储操作超时兜底：卡死超过该阈值时以明确错误返回，避免 UI 无限转圈。
const DB_OP_TIMEOUT_MS = 15000;
// openDB 首次打开可能伴随 v3→v4 逐条回填摘要，放宽超时避免大库迁移被误断。
const DB_OPEN_TIMEOUT_MS = 60000;
// 写入整份项目文档（内联 Base64，可能上百 MB）耗时远超读取；用读操作的 15s 卡这里会把
// 「还在写」误判成「保存失败」，而 withTimeout 只是 reject，底层事务并不会取消，因此写路径放宽。
const DB_DOC_TIMEOUT_MS = 120000;

type NasNotifyAction = 'project' | 'project-delete' | 'group' | 'group-delete' | 'preset' | 'image-delete';
/** 通知 NAS 镜像模块（动态导入，避免与 nasSync 循环依赖；失败不影响本地保存）。 */
function notifyNas(action: NasNotifyAction, id: string, extra = ''): void {
  if (typeof window === 'undefined') return;
  void import('./nasSync')
    .then((mod) => mod.notifyLocalChange(action, id, extra))
    .catch(() => undefined);
}

function withTimeout<T>(op: Promise<T>, label: string, timeoutMs = DB_OP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`IndexedDB 操作超时（${label}），数据量过大或数据库被占用`);
      recordError({ type: 'manual', message: error.message, context: `db:${label}` });
      reject(error);
    }, timeoutMs);
    op.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => {
        clearTimeout(timer);
        recordError({
          type: 'manual',
          message: `IndexedDB 操作失败（${label}）：${error instanceof Error ? error.message : String(error)}`,
          stack: error instanceof Error ? error.stack : undefined,
          context: `db:${label}`,
        });
        reject(error);
      }
    );
  });
}

function openDB(signal?: AbortSignal, confirmedRecovery = false): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!(error instanceof DOMException && error.name === 'AbortError')) recordError({ type: 'manual', message: error instanceof Error ? error.message : String(error), context: 'db:openDB' });
      reject(error);
    };
    const cancel = () => fail(new DOMException('已取消数据库打开', 'AbortError'));
    const timer = setTimeout(() => fail(new Error('IndexedDB 操作超时（openDB），数据库被占用或数据量过大')), DB_OPEN_TIMEOUT_MS);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) { cancel(); return; }
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(DB_NAME, DB_VERSION); } catch (error) { fail(error); return; }
    request.onupgradeneeded = (event) => {
      if (settled) { request.transaction?.abort(); return; }
      try {
        if (event.oldVersion === 0 && !confirmedRecovery && hasLibraryHistory()) {
          request.transaction?.abort();
          fail(new Error('检测到历史数据但数据库正在被重新创建，已停止写入。请从存储保护入口恢复备份。'));
          return;
        }
      } catch (error) { request.transaction?.abort(); fail(error); return; }
      // 升级事务里只做「建表 / 建索引」等结构变更，绝不遍历数据。
      // 任何在 versionchange 事务回调里抛出的异常都会中止整个升级并回滚版本，
      // 使 DB 永久卡在旧版本、之后每次 open 都重跑并再次崩溃（v0.6.0 摘要回填游标即因坏记录读 .id 抛错触发此问题）。
      // 因此摘要回填改到 openDB 成功后的普通事务（ensureSummariesBackfilled），并对结构变更整体做 try/catch 兜底。
      const db = request.result;
      const tx = request.transaction!;
      try {
        if (!db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
          const legacyStore = db.createObjectStore(LEGACY_STORE_NAME, { keyPath: 'id' });
          legacyStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(PROJECTS_STORE_NAME)) {
          const projectsStore = db.createObjectStore(PROJECTS_STORE_NAME, { keyPath: 'id' });
          projectsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
          projectsStore.createIndex('groupId', 'groupId', { unique: false });
        } else {
          const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
          if (!projectsStore.indexNames.contains('groupId')) {
            projectsStore.createIndex('groupId', 'groupId', { unique: false });
          }
        }
        if (!db.objectStoreNames.contains(PROJECT_GROUPS_STORE_NAME)) {
          const groupsStore = db.createObjectStore(PROJECT_GROUPS_STORE_NAME, { keyPath: 'id' });
          groupsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        // v3 → v4：只创建空的轻量摘要 store，存量回填延后到升级完成后执行（见 ensureSummariesBackfilled）。
        if (!db.objectStoreNames.contains(PROJECT_SUMMARIES_STORE_NAME)) {
          const summariesStore = db.createObjectStore(PROJECT_SUMMARIES_STORE_NAME, { keyPath: 'id' });
          summariesStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(IMAGES_STORE_NAME)) {
          const imagesStore = db.createObjectStore(IMAGES_STORE_NAME, { keyPath: 'key' });
          imagesStore.createIndex(IMAGES_PROJECT_INDEX, 'projectId', { unique: false });
        }
        // v4 → v5：只创建空的图片字节 store，存量内联图片的搬迁延后到 migrateInlineImages()。
        if (!db.objectStoreNames.contains(SETTINGS_STORE_NAME)) {
          db.createObjectStore(SETTINGS_STORE_NAME, { keyPath: 'id' });
        }
      } catch (error) {
        recordError({
          type: 'manual',
          message: `IndexedDB 升级失败（onupgradeneeded）：${error instanceof Error ? error.message : String(error)}`,
          stack: error instanceof Error ? error.stack : undefined,
          context: 'db:onupgradeneeded',
        });
        try { tx.abort(); } catch { /* 事务可能已中止，忽略 */ }
      }
    };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true;
      cleanup();
      resolve(request.result);
    };
    request.onerror = () => fail(request.error);
    request.onblocked = () => fail(new Error('数据库升级被占用（onblocked），请关闭其他打开本工具的窗口后重试'));
  });
}

// 版本基线与本机库同生命周期；重建或清除 IndexedDB 后不能沿用旧库的覆盖权限。
export async function mirrorRevision(path: string, revision?: string): Promise<string | undefined> {
  const db = await openDB();
  const id = `mirror:v2:${path}`;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SETTINGS_STORE_NAME, revision ? 'readwrite' : 'readonly');
    const settings = tx.objectStore(SETTINGS_STORE_NAME);
    const read = revision ? null : settings.get(id);
    if (revision) settings.put({ id, revision });
    tx.oncomplete = () => { db.close(); resolve(read?.result?.revision); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error('镜像版本记录失败')); };
  });
}

export async function getDefaultPreset(): Promise<ProjectPreset> {
  const db = await openDB();
  try {
    return await withTimeout(new Promise<ProjectPreset>((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, 'readonly');
      const request = tx.objectStore(SETTINGS_STORE_NAME).get(DEFAULT_PRESET_KEY);
      let result: ProjectPreset;
      request.onsuccess = () => {
        try { result = parsePreset(request.result === undefined ? DEFAULT_PRESET : request.result.preset); }
        catch (error) { reject(error); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('读取默认预设失败'));
    }), 'getDefaultPreset');
  } finally { db.close(); }
}

export async function saveDefaultPreset(preset: ProjectPreset): Promise<void> {
  const validated = parsePreset(preset);
  const db = await openDB();
  try {
    await trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, 'readwrite');
      tx.objectStore(SETTINGS_STORE_NAME).put({ id: DEFAULT_PRESET_KEY, preset: validated });
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('保存默认预设失败'));
    }), 'saveDefaultPreset', DB_DOC_TIMEOUT_MS));
    notifyNas('preset', 'default');
  } finally { db.close(); }
}


export async function getLegacyPresetCandidate(signal?: AbortSignal): Promise<ProjectPreset | null> {
  try {
    return await new Promise<ProjectPreset | null>((resolve, reject) => {
      let connection: IDBDatabase | undefined;
      let tx: IDBTransaction | undefined;
      let settled = false;
      const finish = (error: unknown, candidate: ProjectPreset | null = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (error) { try { tx?.abort(); } catch { /* 事务可能已经结束。 */ } }
        connection?.close();
        if (error) reject(error); else resolve(candidate);
      };
      const cancel = () => finish(new DOMException('已取消旧模板检查', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('读取旧项目模板超时，请重试')), DB_DOC_TIMEOUT_MS);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      void openDB(signal).then(db => {
        connection = db;
        if (settled) { db.close(); return; }
        try {
          const transaction = db.transaction([SETTINGS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, PROJECTS_STORE_NAME], 'readonly');
          tx = transaction;
          const settings = transaction.objectStore(SETTINGS_STORE_NAME);
          const defaultRequest = settings.get(DEFAULT_PRESET_KEY);
          const onboardingRequest = settings.get(LEGACY_PRESET_ONBOARDING_KEY);
          let candidate: ProjectPreset | null = null;
          let latestTime = -Infinity;
          let checked = 0;
          const checkSettings = () => {
            if (++checked !== 2 || settled || defaultRequest.result !== undefined || onboardingRequest.result !== undefined) return;
            const summaries = transaction.objectStore(PROJECT_SUMMARIES_STORE_NAME).getAllKeys();
            summaries.onsuccess = () => {
              if (settled || !summaries.result.length || summaries.result.some(key => typeof key !== 'string' || !key)) return;
              const ids = (summaries.result as string[]).sort();
              const idSet = new Set(ids);
              const projects = transaction.objectStore(PROJECTS_STORE_NAME);
              const keys = projects.getAllKeys();
              keys.onsuccess = () => {
                if (settled || keys.result.length !== ids.length || keys.result.some(key => typeof key !== 'string' || !idSet.has(key))) return;
                // ID 升序先读；时间相同时保留先到的模板，不依赖数据库游标顺序。
                const readNext = (index: number) => {
                  if (settled || index >= ids.length) return;
                  const request = projects.get(ids[index]);
                  request.onsuccess = () => {
                    if (settled) return;
                    const raw = request.result;
                    const next = legacyPresetFromDocument(raw);
                    if (!next || raw.id !== ids[index] || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)
                      || raw.updatedAt < 0 || !isInspectableProject(raw) || !raw.meta || typeof raw.meta !== 'object' || Array.isArray(raw.meta)) { candidate = null; return; }
                    if (raw.updatedAt > latestTime) { candidate = next; latestTime = raw.updatedAt; }
                    try { readNext(index + 1); } catch (error) { finish(error); }
                  };
                };
                try { readNext(0); } catch (error) { finish(error); }
              };
            };
          };
          defaultRequest.onsuccess = onboardingRequest.onsuccess = checkSettings;
          transaction.oncomplete = () => finish(null, candidate);
          transaction.onerror = transaction.onabort = () => finish(transaction.error ?? new Error('读取旧项目模板失败'));
        } catch (error) { finish(error); }
      }, error => finish(error));
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) recordError({ type: 'manual', message: error instanceof Error ? error.message : String(error), context: 'db:getLegacyPresetCandidate' });
    throw error;
  }
}

export async function completeLegacyPresetOnboarding(preset: ProjectPreset | null): Promise<ProjectPreset> {
  const validated = preset === null ? null : parsePreset(preset);
  const db = await openDB();
  try {
    const completedPreset = await trackWrite(new Promise<ProjectPreset>((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, 'readwrite');
      const timer = setTimeout(() => { try { tx.abort(); } catch { /* 已完成的事务以真实终态为准。 */ } }, DB_OP_TIMEOUT_MS);
      const store = tx.objectStore(SETTINGS_STORE_NAME);
      const defaultRequest = store.get(DEFAULT_PRESET_KEY);
      const onboardingRequest = store.get(LEGACY_PRESET_ONBOARDING_KEY);
      let result = DEFAULT_PRESET;
      let error: unknown;
      let checked = 0;
      const save = () => {
        if (++checked !== 2) return;
        try {
          if (defaultRequest.result !== undefined) { result = parsePreset(defaultRequest.result.preset); return; }
          if (onboardingRequest.result !== undefined) return;
          result = validated ?? parsePreset(DEFAULT_PRESET);
          if (validated) store.put({ id: DEFAULT_PRESET_KEY, preset: validated });
          store.put({ id: LEGACY_PRESET_ONBOARDING_KEY, choice: validated ? 'legacy' : 'generic' });
        } catch (cause) { error = cause; tx.abort(); }
      };
      defaultRequest.onsuccess = onboardingRequest.onsuccess = save;
      tx.oncomplete = () => { clearTimeout(timer); resolve(result); };
      tx.onerror = tx.onabort = () => { clearTimeout(timer); reject(error ?? tx.error ?? new Error('保存模板选择失败')); };
    }));
    notifyNas('preset', 'default');
    return completedPreset;
  } catch (error) {
    recordError({ type: 'manual', message: error instanceof Error ? error.message : String(error), context: 'db:completeLegacyPresetOnboarding' });
    throw error;
  } finally { db.close(); }
}

// 不用「摘要数 >= 项目数」这种近似判断——数目相等也可能是「补了一条新的、漏了一条旧的」，
// 那条漏掉的项目就会永久从列表消失（v0.6.1 跳过坏记录即造成用户少了一个项目）。
let summariesSyncDone = false;
let lastRepairReport: SummaryRepairReport | null = null;

/** 最近一次存储自检结果，供启动提示与诊断包读取（尚未自检时为 null）。 */
export function getLastSummaryRepairReport(): SummaryRepairReport | null {
  return lastRepairReport;
}

export async function ensureSummariesSynced(force = false): Promise<SummaryRepairReport> {
  if (summariesSyncDone && !force && lastRepairReport) return lastRepairReport;
  const db = await openDB();
  const report = await withTimeout(new Promise<SummaryRepairReport>((resolve, reject) => {
    if (!db.objectStoreNames.contains(PROJECTS_STORE_NAME) || !db.objectStoreNames.contains(PROJECT_SUMMARIES_STORE_NAME)) {
      db.close();
      resolve(createEmptyRepairReport());
      return;
    }
    const result = createEmptyRepairReport();
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME], 'readwrite');
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const summariesStore = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME);
    const projectKeysRequest = projectsStore.getAllKeys();
    const summaryKeysRequest = summariesStore.getAllKeys();
    let projectKeys: IDBValidKey[] | undefined;
    let summaryKeys: IDBValidKey[] | undefined;

    // 逐条补建：一次只把一条项目文档读进内存（文档内联 Base64，单条可能上百 MB），
    // 并发发起全部 get 会造成内存尖峰甚至 OOM。
    const repairNext = (queue: IDBValidKey[], index: number) => {
      if (index >= queue.length) return;
      const key = queue[index];
      const getRequest = projectsStore.get(key);
      getRequest.onsuccess = () => {
        const raw = getRequest.result as (Partial<ProjectDocument> & { id?: string }) | null | undefined;
        if (raw && typeof raw === 'object') {
          // 记录体里的 id 可能缺失或损坏，主键才是权威来源；用主键兜底才不会让整条项目从列表消失。
          summariesStore.put(summaryFromRaw({ ...raw, id: String(key) }));
          result.repaired += 1;
        } else {
          result.damagedIds.push(String(key));
          result.damagedRecords.push({
            projectId: String(key),
            reason: 'invalid-value',
            valueType: raw === null ? 'null' : typeof raw,
          });
        }
        repairNext(queue, index + 1);
      };
      getRequest.onerror = (event) => {
        // 单条记录读失败（值已损坏）不能中止整个事务，否则一条坏记录会让其余修复全部回滚。
        event.preventDefault();
        event.stopPropagation();
        result.damagedIds.push(String(key));
        result.damagedRecords.push({
          projectId: String(key),
          reason: 'read-error',
          errorName: getRequest.error?.name ?? null,
          errorMessage: getRequest.error?.message ?? null,
        });
        repairNext(queue, index + 1);
      };
    };

    // 两个 getAllKeys 完成顺序不可依赖，各自回写结果，齐了再由后完成的回调同步发起修复请求，
    // 保证事务在补建期间保持活跃、不提前提交。
    const maybeSync = () => {
      if (!projectKeys || !summaryKeys) return;
      result.projectCount = projectKeys.length;
      result.summaryCount = summaryKeys.length;
      const plan = planSummaryRepair(projectKeys, summaryKeys);
      result.missing = plan.missing.length;
      plan.orphans.forEach((key) => {
        summariesStore.delete(key);
        result.removedOrphans += 1;
      });
      repairNext(plan.missing, 0);
    };

    projectKeysRequest.onsuccess = () => { projectKeys = projectKeysRequest.result; maybeSync(); };
    summaryKeysRequest.onsuccess = () => { summaryKeys = summaryKeysRequest.result; maybeSync(); };
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }), 'ensureSummariesSynced', DB_DOC_TIMEOUT_MS);

  summariesSyncDone = true;
  lastRepairReport = report;
  if (report.damagedIds.length > 0) {
    recordError({
      type: 'manual',
      message: `存储自检：项目 ${report.projectCount} 条 / 摘要 ${report.summaryCount} 条，补建 ${report.repaired} 条，`
        + `清理孤立摘要 ${report.removedOrphans} 条，无法读取 ${report.damagedIds.length} 条`
        + (report.damagedIds.length ? `（${report.damagedIds.join('、')}）` : ''),
      context: 'db:summaryRepair',
    });
  }
  return report;
}

/** 各 store 的真实条数与遗留数据状态，用于诊断「列表看不到但库里还在」这类漂移。 */
export interface StoreDiagnostics {
  projects: number;
  summaries: number;
  groups: number;
  legacy: number;
  /** images store 里的图片字节条数。 */
  images: number;
  /** 旧版单项目记录仍在 legacy store，且从未迁移进 projects store。 */
  legacyStranded: boolean;
}

/** 诊断专用打开：不指定版本；不存在时中止建库，迟到连接立即关闭。 */
function openDiagnosticsDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => finishError(new Error('诊断打开数据库超时')), DB_OPEN_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(DB_NAME); }
    catch (error) {
      finishError(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    request.onupgradeneeded = () => {
      request.transaction?.abort();
      request.result.close();
      finishError(new DOMException('数据库不存在', 'NotFoundError'));
    };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true;
      clearTimeout(timer);
      resolve(request.result);
    };
    request.onerror = () => finishError(request.error ?? new Error('诊断打开数据库失败'));
    request.onblocked = () => finishError(new Error('诊断打开数据库被占用'));
  });
}

/** 有界只读事务：异常/超时中止事务并释放连接，不触发修复。 */
function diagnosticRead<T>(db: IDBDatabase, stores: string[], read: (tx: IDBTransaction) => () => T, timeoutMs = DB_OP_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction | undefined;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tx?.abort(); } catch { /* 事务可能已结束 */ }
      db.close();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('诊断读取超时')), timeoutMs);
    try {
      tx = db.transaction(stores, 'readonly');
      const result = read(tx);
      tx.oncomplete = () => {
        if (settled) return;
        try {
          const value = result();
          settled = true;
          clearTimeout(timer);
          db.close();
          resolve(value);
        } catch (error) { fail(error); }
      };
      tx.onabort = () => fail(tx?.error ?? new Error('诊断事务已中止'));
      tx.onerror = () => fail(tx?.error ?? new Error('诊断读取失败'));
    } catch (error) { fail(error); }
  });
}

export interface ProjectBackupSnapshot {
  document: ProjectDocument;
  images: StoredImage[];
  group: ProjectGroup | null;
  /** null 明确表示原库未保存默认预设，不使用内置默认值替代。 */
  defaultPreset: { id: 'defaultPreset'; preset: ProjectPreset } | null;
}

export type ProjectBackupReadResult =
  | { status: 'archived'; projectId: string }
  | { status: 'ready'; snapshot: ProjectBackupSnapshot };

/** 不升级、不迁移、不补摘要；一个系统的所有备份输入来自同一只读事务。 */
export async function readProjectBackupSnapshot(projectId: string): Promise<ProjectBackupReadResult> {
  const db = await openDiagnosticsDB();
  let failure: unknown;
  const stores = [PROJECTS_STORE_NAME, IMAGES_STORE_NAME, PROJECT_GROUPS_STORE_NAME, SETTINGS_STORE_NAME]
    .filter(name => db.objectStoreNames.contains(name));
  return diagnosticRead(db, stores, tx => {
    const docRequest = tx.objectStore(PROJECTS_STORE_NAME).get(projectId);
    let result: ProjectBackupReadResult | undefined;
    let groupRequest: IDBRequest | undefined;
    let presetRequest: IDBRequest | undefined;
    const imageRequests: { imageId: string; request: IDBRequest }[] = [];
    docRequest.onsuccess = () => {
      try {
        const raw: unknown = docRequest.result;
        if (!raw || typeof raw !== 'object' || !('id' in raw) || raw.id !== projectId) {
          throw new Error(`系统 ${projectId} 文档不存在或无效`);
        }
        if ('archive' in raw && raw.archive !== undefined && raw.archive !== null) {
          if (!normalizeArchiveInfo(raw.archive)) throw new Error(`系统 ${projectId} 归档标记无效`);
          result = { status: 'archived', projectId };
          return;
        }
        validateBackupDocument(raw, projectId);
        result = { status: 'ready', snapshot: { document: raw, images: [], group: null, defaultPreset: null } };
        if (raw.groupId) groupRequest = tx.objectStore(PROJECT_GROUPS_STORE_NAME).get(raw.groupId);
        if (stores.includes(SETTINGS_STORE_NAME)) presetRequest = tx.objectStore(SETTINGS_STORE_NAME).get(DEFAULT_PRESET_KEY);
        for (const asset of raw.assets) for (const item of asset.items) for (const image of item.images) {
          const inline = buildStoredImage(projectId, image);
          if (inline) result.snapshot.images.push(inline);
          else imageRequests.push({ imageId: image.id, request: tx.objectStore(IMAGES_STORE_NAME).get(imageRecordKey(projectId, image.id)) });
        }
      } catch (error) { failure = error; tx.abort(); }
    };
    return () => {
      if (!result) throw new Error(`系统 ${projectId} 快照读取未完成`);
      if (result.status === 'archived') return result;
      const snapshot = result.snapshot;
      if (groupRequest) {
        const group: unknown = groupRequest.result;
        validateBackupGroup(group);
        if (group.id !== snapshot.document.groupId) throw new Error(`系统 ${projectId} 原项目组缺失或无效`);
        snapshot.group = group;
      }
      if (presetRequest?.result !== undefined) {
        const preset: unknown = presetRequest.result;
        validateBackupPreset(preset);
        if (preset === null) throw new Error('默认预设记录无效');
        snapshot.defaultPreset = preset;
      }
      for (const { imageId, request } of imageRequests) {
        const stored: StoredImage | undefined = request.result;
        if (!stored || stored.key !== imageRecordKey(projectId, imageId) || stored.projectId !== projectId || stored.imageId !== imageId) {
          throw new Error(`系统 ${projectId} 图片缺失或归属错误：${imageId}`);
        }
        snapshot.images.push(stored);
      }
      for (const image of snapshot.images) {
        if (typeof image.data !== 'string' || !/^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
          throw new Error(`系统 ${projectId} 图片字节无效：${image.imageId}`);
        }
      }
      return result;
    };
  }, DB_DOC_TIMEOUT_MS).catch(error => {
    const reason = failure ?? error;
    recordError({ type: 'manual', message: `备份快照失败（${projectId}）：${reason instanceof Error ? reason.message : String(reason)}`, context: 'db:backupSnapshot' });
    throw reason;
  });
}

/** 枚举权威文档主键，不经过摘要修复或图片迁移。 */
export async function listBackupProjectIds(): Promise<string[]> {
  const db = await openDiagnosticsDB();
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(PROJECTS_STORE_NAME)) { db.close(); resolve([]); return; }
    const tx = db.transaction(PROJECTS_STORE_NAME, 'readonly');
    const request = tx.objectStore(PROJECTS_STORE_NAME).getAllKeys();
    const timer = setTimeout(() => { try { tx.abort(); } catch { /* 已结束。 */ } }, DB_DOC_TIMEOUT_MS);
    tx.oncomplete = () => { clearTimeout(timer); db.close(); resolve(request.result.map(String)); };
    tx.onabort = () => { clearTimeout(timer); db.close(); reject(tx.error || new Error('备份系统列表读取失败')); };
  });
}

export interface BackupRestoreResult { status: 'restored' | 'skipped'; message: string }
/** 仅由已校验预览后的确认操作调用；同一系统、图片及摘要要么全部提交，要么全部回滚。 */
function sameBackupGroup(a: unknown, b: ProjectGroup): boolean {
  // 自托管服务会按键排序，字段顺序不应改变归属判断；数组顺序和额外字段仍参与比较。
  const encode = (value: unknown) => JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return encode(a) === encode(b);
}

export async function restoreBackup(opened: OpenedBackup, options: { restoreDefaultPreset: boolean }): Promise<BackupRestoreResult> {
  return restoreSnapshot(opened, options);
}

type RestoreContent = { manifest: { kind: 'project'; project: Omit<ProjectBackupSnapshot, 'images'> } | { kind: 'library'; metadata: LibraryBackupSnapshot }; images: StoredImage[] };

export function restoreMirrorSnapshot({ images, ...project }: ProjectBackupSnapshot): Promise<BackupRestoreResult> {
  return restoreSnapshot({ manifest: { kind: 'project', project }, images }, { restoreDefaultPreset: false, fromMirror: true });
}

async function restoreSnapshot(opened: RestoreContent, options: { restoreDefaultPreset: boolean; fromMirror?: boolean }): Promise<BackupRestoreResult> {
  const manifest = opened.manifest;
  const project = manifest.kind === 'project' ? manifest.project : null;
  if (project) {
    validateBackupDocument(project.document, project.document.id);
    if (project.group) validateBackupGroup(project.group);
    if ((project.document.groupId ?? null) !== (project.group?.id ?? null)) throw new Error('副本的项目组归属不一致');
    validateBackupPreset(project.defaultPreset);
    const ids = collectImageRefs(project.document);
    if (ids.length !== opened.images.length || new Set(opened.images.map(image => image.imageId)).size !== ids.length
      || opened.images.some(image => !ids.includes(image.imageId) || image.projectId !== project.document.id || image.key !== imageRecordKey(project.document.id, image.imageId) || !/^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(image.data))) throw new Error('副本图片集合不完整或归属错误');
  } else if (manifest.kind === 'library') validateLibraryBackupSnapshot(manifest.metadata);
  else throw new Error('不支持的副本类型');
  const db = await openDB(undefined, true);
  return trackWrite(new Promise<BackupRestoreResult>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME, PROJECT_GROUPS_STORE_NAME, SETTINGS_STORE_NAME], 'readwrite');
    const groups = project ? (project.group ? [project.group] : []) : manifest.kind === 'library' ? manifest.metadata.groups : [];
    const settings = tx.objectStore(SETTINGS_STORE_NAME);
    const groupStore = tx.objectStore(PROJECT_GROUPS_STORE_NAME);
    const docRequest = project ? tx.objectStore(PROJECTS_STORE_NAME).get(project.document.id) : null;
    const groupRequests = groups.map(group => groupStore.get(group.id));
    const presetRequest = settings.get(DEFAULT_PRESET_KEY);
    const onboardingRequest = settings.get(LEGACY_PRESET_ONBOARDING_KEY);
    const reads = [...(docRequest ? [docRequest] : []), ...groupRequests, presetRequest, onboardingRequest];
    let remaining = reads.length;
    let failure: unknown;
    let result: BackupRestoreResult = { status: 'restored', message: '已恢复且未覆盖已有数据。' };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { tx.abort(); } catch { /* 以真实终态结算。 */ } }, DB_DOC_TIMEOUT_MS);
    const apply = () => {
      try {
        if (docRequest && docRequest.result !== undefined) { result = { status: 'skipped', message: '同 ID 系统已存在，未覆盖；如需补图请使用原数据包合并导入。' }; return; }
        if (project && groupRequests.some((request, index) => request.result !== undefined && !sameBackupGroup(request.result, groups[index]))) {
          result = { status: 'skipped', message: '已有同 ID 项目组与副本内容冲突，未恢复此系统，请先核对归属。' }; return;
        }
        const conflicts: string[] = [];
        groups.forEach((group, index) => {
          if (groupRequests[index].result === undefined) groupStore.add(group);
          else if (!sameBackupGroup(groupRequests[index].result, group)) conflicts.push(group.projectName);
        });
        const preset = project ? project.defaultPreset : manifest.kind === 'library' ? manifest.metadata.defaultPreset : null;
        if (options.restoreDefaultPreset && preset && presetRequest.result === undefined) settings.add(preset);
        if (options.restoreDefaultPreset && preset && presetRequest.result !== undefined && JSON.stringify(presetRequest.result) !== JSON.stringify(preset)) conflicts.push('默认预设');
        if (manifest.kind === 'library' && manifest.metadata.legacyPresetOnboarding && onboardingRequest.result === undefined) settings.add(manifest.metadata.legacyPresetOnboarding);
        if (project) {
          tx.objectStore(PROJECTS_STORE_NAME).add(project.document);
          tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).add(toProjectSummary(project.document));
          for (const image of opened.images) tx.objectStore(IMAGES_STORE_NAME).add(image);
        }
        if (conflicts.length) result.message = `已恢复无冲突内容；保留已有的${conflicts.join('、')}。`;
      } catch (error) { failure = error; tx.abort(); }
    };
    for (const request of reads) request.onsuccess = () => { if (--remaining === 0) apply(); };
    tx.oncomplete = () => {
      clearTimeout(timer); db.close();
      if (!options.fromMirror && result.status === 'restored') {
        if (project) notifyNas('project', project.document.id);
        groups.forEach(group => notifyNas('group', group.id));
        if (options.restoreDefaultPreset) notifyNas('preset', 'default');
      }
      void inspectStorageHistory(true).then(warning => {
        if (warning) {
          recordError({ type: 'manual', message: warning, context: 'db:restoreBackup:history' });
          result.message += ` 历史标记核对失败：${warning}`;
        }
        resolve(result);
      });
    };
    tx.onabort = () => { clearTimeout(timer); db.close(); const error = failure || tx.error || new Error(timedOut ? '恢复事务超时并已中止' : '恢复事务中止'); recordError({ type: 'manual', message: String(error), context: 'db:restoreBackup' }); reject(error); };
  }));
}

/** 库级副本也覆盖空组及未保存默认预设的状态，不触发普通列表修复。 */
export async function readLibraryBackupSnapshot(): Promise<LibraryBackupSnapshot> {
  const db = await openDiagnosticsDB();
  const stores = [PROJECT_GROUPS_STORE_NAME, SETTINGS_STORE_NAME].filter(name => db.objectStoreNames.contains(name));
  return diagnosticRead(db, stores, tx => {
    const groups = stores.includes(PROJECT_GROUPS_STORE_NAME) ? tx.objectStore(PROJECT_GROUPS_STORE_NAME).getAll() : undefined;
    const settings = stores.includes(SETTINGS_STORE_NAME) ? tx.objectStore(SETTINGS_STORE_NAME) : undefined;
    const preset = settings?.get(DEFAULT_PRESET_KEY);
    const onboarding = settings?.get(LEGACY_PRESET_ONBOARDING_KEY);
    return () => {
      const result = { groups: groups?.result ?? [], defaultPreset: preset?.result === undefined ? null : preset.result, legacyPresetOnboarding: onboarding?.result === undefined ? null : onboarding.result };
      validateLibraryBackupSnapshot(result);
      return result;
    };
  }).catch(error => {
    recordError({ type: 'manual', message: `库级备份快照失败：${error instanceof Error ? error.message : String(error)}`, context: 'db:libraryBackupSnapshot' });
    throw error;
  });
}

export async function listDiagnosticProjectGroups(): Promise<ProjectGroupSummary[]> {
  const db = await openDiagnosticsDB();
  return diagnosticRead(db, [PROJECT_SUMMARIES_STORE_NAME, PROJECT_GROUPS_STORE_NAME], (tx) => {
    const summaries = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).getAll();
    const groups = tx.objectStore(PROJECT_GROUPS_STORE_NAME).getAll();
    return () => groupProjectSummaries(normalizeReadRecords(groups.result, normalizeProjectGroup, '诊断项目组'), normalizeReadRecords(summaries.result, normalizeSummary, '诊断系统列表'));
  });
}

type DiagnosticImageCount =
  | { status: 'ok'; count: number }
  | { status: 'missing' | 'unsupported' | 'error'; count: null; error: string };
type DiagnosticMigrationState =
  | { status: 'ok'; completed: boolean; damaged: boolean }
  | { status: 'missing' | 'invalid' | 'error' };
export interface DamagedProjectDiagnostics {
  projectId: string;
  images: DiagnosticImageCount;
  migration: DiagnosticMigrationState;
}

export async function getDamagedProjectDiagnostics(projectIds: string[]): Promise<DamagedProjectDiagnostics[]> {
  const migration = readMigrationSnapshot();
  const rows: DamagedProjectDiagnostics[] = [];
  for (const projectId of new Set(projectIds)) {
    let images: DiagnosticImageCount;
    try {
      const db = await openDiagnosticsDB();
      if (!db.objectStoreNames.contains(IMAGES_STORE_NAME)) {
        db.close();
        images = { status: 'unsupported', count: null, error: 'images store 不存在' };
      } else {
        images = await diagnosticRead<DiagnosticImageCount>(db, [IMAGES_STORE_NAME], (tx) => {
          const store = tx.objectStore(IMAGES_STORE_NAME);
          if (!store.indexNames.contains(IMAGES_PROJECT_INDEX)) {
            return () => ({ status: 'unsupported', count: null, error: 'by_project 索引不存在' });
          }
          const count = store.index(IMAGES_PROJECT_INDEX).count(projectId);
          return () => ({ status: 'ok', count: count.result });
        });
      }
    } catch (error) {
      images = { status: error instanceof DOMException && error.name === 'NotFoundError' ? 'missing' : 'error', count: null,
        error: error instanceof Error ? error.message : String(error) };
    }
    rows.push({ projectId, images, migration: migration.status === 'ok'
      ? { status: 'ok', completed: migration.state.completedIds.includes(projectId), damaged: migration.state.damagedIds.includes(projectId) }
      : { status: migration.status } });
  }
  return rows;
}

export async function getStoreDiagnostics(): Promise<StoreDiagnostics> {
  const db = await openDiagnosticsDB();
  const result: StoreDiagnostics = { projects: 0, summaries: 0, groups: 0, legacy: 0, images: 0, legacyStranded: false };
  const names = [PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, PROJECT_GROUPS_STORE_NAME, LEGACY_STORE_NAME, IMAGES_STORE_NAME]
    .filter((name) => db.objectStoreNames.contains(name));
  if (names.length === 0) { db.close(); return result; }
  return diagnosticRead(db, names, (tx) => {
    const countInto = (name: string, assign: (value: number) => void) => {
      if (!names.includes(name)) return;
      const request = tx.objectStore(name).count();
      request.onsuccess = () => assign(request.result);
    };
    countInto(PROJECTS_STORE_NAME, (value) => { result.projects = value; });
    countInto(PROJECT_SUMMARIES_STORE_NAME, (value) => { result.summaries = value; });
    countInto(PROJECT_GROUPS_STORE_NAME, (value) => { result.groups = value; });
    countInto(LEGACY_STORE_NAME, (value) => { result.legacy = value; });
    countInto(IMAGES_STORE_NAME, (value) => { result.images = value; });
    if (names.includes(LEGACY_STORE_NAME) && names.includes(PROJECTS_STORE_NAME)) {
      const migratedKey = tx.objectStore(PROJECTS_STORE_NAME).getKey(LEGACY_PROJECT_ID);
      migratedKey.onsuccess = () => { result.legacyStranded = result.legacy > 0 && migratedKey.result === undefined; };
    }
    return () => result;
  });
}

export function createProjectDocument(
  overrides: Partial<ProjectMeta> = {},
  groupId: string | null = null,
  preset: ProjectPreset = DEFAULT_PRESET,
): ProjectDocument {
  const now = Date.now();
  const categories = cloneCategories(preset.categories);
  return normalizeProjectDocument({
    id: genId('project'), groupId,
    meta: normalizeMeta({ ...createDefaultMeta(), ...overrides }),
    profile: cloneProfile(preset.profile), categories,
    assets: createPresetAssets(categories), createdAt: now, updatedAt: now,
  });
}

export function createProjectGroup(overrides: Partial<Omit<ProjectGroup, 'id' | 'createdAt' | 'updatedAt'>> = {}): ProjectGroup {
  const now = Date.now();
  return normalizeProjectGroup({
    id: genId('group'), projectCode: overrides.projectCode ?? '', projectName: overrides.projectName ?? '',
    unitName: overrides.unitName ?? '', reportDate: overrides.reportDate ?? createDefaultMeta().reportDate,
    profile: overrides.profile ?? GENERIC_PROFILE, createdAt: now, updatedAt: now,
  });
}

export function normalizeProjectDocument(doc: Partial<ProjectDocument> & { id?: string }): ProjectDocument {
  const now = Date.now();
  const categories = normalizeCategories(doc.categories);
  const normalizedDoc: ProjectDocument = {
    id: doc.id || genId('project'),
    groupId: typeof doc.groupId === 'string' && doc.groupId.trim() ? doc.groupId : null,
    meta: normalizeMeta(doc.meta),
    profile: normalizeProfile(doc.profile, doc.profile ? GENERIC_PROFILE : LEGACY_PROFILE),
    categories,
    assets: cloneAssets(doc.assets ?? []),
    createdAt: doc.createdAt || doc.updatedAt || now,
    updatedAt: doc.updatedAt || now,
    archive: normalizeArchiveInfo(doc.archive),
  };
  return normalizedDoc;
}

/**
 * 归档标记的运行时校验。所有文档/摘要派生都必须经过这里透传，
 * 漏掉任何一处都会在下次保存时抹掉标记，造成「本地无图片又不显示已归档」。
 */
export function normalizeArchiveInfo(value: unknown): ArchiveInfo | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!isCount(v.archivedAt) || v.archivedAt <= 0) return null;
  if (typeof v.fileName !== 'string' || !v.fileName) return null;
  if (typeof v.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(v.fingerprint)) return null;
  if (!isCount(v.imageCount) || !isCount(v.imageBytes)) return null;
  return {
    archivedAt: v.archivedAt,
    fileName: v.fileName,
    locationLabel: typeof v.locationLabel === 'string' ? v.locationLabel : '',
    imageCount: v.imageCount,
    imageBytes: v.imageBytes,
    fingerprint: v.fingerprint,
  };
}

export function normalizeProjectGroup(group: Partial<ProjectGroup> & { id?: string }): ProjectGroup {
  const now = Date.now();
  return {
    id: group.id || genId('group'),
    projectCode: group.projectCode?.trim() ?? '',
    projectName: group.projectName?.trim() ?? '',
    unitName: group.unitName?.trim() ?? '',
    reportDate: group.reportDate ?? '',
    profile: normalizeProfile(group.profile, group.profile ? GENERIC_PROFILE : LEGACY_PROFILE),
    createdAt: group.createdAt || group.updatedAt || now,
    updatedAt: group.updatedAt || now,
  };
}

function normalizeReadRecords<T extends { id: string }>(records: unknown[], normalize: (record: T) => T, label: string): T[] {
  const values: T[] = [];
  records.forEach((raw, index) => {
    let id = `索引 ${index}`;
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('id' in raw) || typeof raw.id !== 'string' || !raw.id) {
        throw new Error('记录缺少有效 ID');
      }
      id = raw.id;
      values.push(normalize(raw as T));
    } catch (error) {
      recordError({ type: 'manual', message: `${label} 跳过无效记录（${id}）：${error instanceof Error ? error.message : String(error)}`, context: 'db:recordIsolation' });
    }
  });
  return values;
}

export async function listProjects(): Promise<ProjectSummary[]> {
  await migrateLegacyProjectIfNeeded();
  await ensureSummariesSynced();
  const db = await openDB();
  return withTimeout(new Promise<ProjectSummary[]>((resolve, reject) => {
    const tx = db.transaction(PROJECT_SUMMARIES_STORE_NAME, 'readonly');
    const request = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).getAll();
    request.onsuccess = () => {
      db.close();
      resolve(normalizeReadRecords(request.result, normalizeSummary, '系统列表').sort((a, b) => b.updatedAt - a.updatedAt));
    };
    request.onerror = () => {
      db.close();
      reject(request.error);
    };
  }), 'listProjects');
}

export async function listProjectGroups(): Promise<ProjectGroupSummary[]> {
  await migrateLegacyProjectIfNeeded();
  await ensureSummariesSynced();
  const db = await openDB();
  return withTimeout(new Promise<ProjectGroupSummary[]>((resolve, reject) => {
    const tx = db.transaction([PROJECT_SUMMARIES_STORE_NAME, PROJECT_GROUPS_STORE_NAME], 'readonly');
    const summariesRequest = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).getAll();
    const groupsRequest = tx.objectStore(PROJECT_GROUPS_STORE_NAME).getAll();
    tx.oncomplete = () => {
      db.close();
      const systems = normalizeReadRecords(summariesRequest.result, normalizeSummary, '系统列表');
      const groups = normalizeReadRecords(groupsRequest.result, normalizeProjectGroup, '项目组列表');
      resolve(groupProjectSummaries(groups, systems));
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  }), 'listProjectGroups');
}

/**
 * 整份文档写入前的归档守卫（在写事务内执行，读的是轻量摘要）：
 * 库里已归档时，只接受携带同一归档标记且不带新图片字节的写入。工作台/手机采集页可经 URL 绕过列表直接打开
 * 已归档系统，它们构造的文档不带 archive 字段，放行就会把标记写成 null——本地已无字节、列表也不再显示已归档。
 * 归档/恢复只走 commitProjectArchive / commitProjectRestore，不经此路径。
 */
function guardArchivedWrite(
  tx: IDBTransaction,
  doc: ProjectDocument,
  writesImageBytes: boolean,
  write: () => void,
  fail: (error: Error) => void,
): void {
  const request = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).get(doc.id);
  request.onsuccess = () => {
    const existing = normalizeArchiveInfo((request.result as { archive?: unknown } | undefined)?.archive);
    if (existing && (writesImageBytes || doc.archive?.fingerprint !== existing.fingerprint)) {
      fail(new Error(ARCHIVED_READONLY_MESSAGE));
      try { tx.abort(); } catch { /* 已结束 */ }
      return;
    }
    write();
  };
}

export async function saveProject(doc: ProjectDocument): Promise<void> {
  const db = await openDB();
  const normalizedDoc = normalizeProjectDocument(doc);
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    let failure: Error | null = null;
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME], 'readwrite');
    guardArchivedWrite(tx, normalizedDoc, false, () => {
      tx.objectStore(PROJECTS_STORE_NAME).put(normalizedDoc);
      tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(normalizedDoc));
    }, (error) => { failure = error; });
    tx.oncomplete = () => { db.close(); markReferenceFormSaved([normalizedDoc]); notifyNas('project', normalizedDoc.id); resolve(); };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error('保存事务已中止')); };
    tx.onerror = () => { db.close(); reject(failure ?? tx.error); };
  }), 'saveProject', DB_DOC_TIMEOUT_MS));
}

export async function saveProjectGroup(group: ProjectGroup): Promise<void> {
  const db = await openDB();
  const normalizedGroup = normalizeProjectGroup(group);
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PROJECT_GROUPS_STORE_NAME, 'readwrite');
    tx.objectStore(PROJECT_GROUPS_STORE_NAME).put(normalizedGroup);
    tx.oncomplete = () => { db.close(); notifyNas('group', normalizedGroup.id); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }), 'saveProjectGroup', DB_DOC_TIMEOUT_MS));
}

export function splitSystemNames(value: string, splitWhitespace = true): string[] {
  const seen = new Set<string>();
  return value
    .split(splitWhitespace ? /[，,、\s]+/ : /[，,、\r\n]+/)
    .map((name) => name.trim())
    .filter((name) => {
      const key = name.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export async function createProjectGroupWithSystems(
  groupValues: Pick<ProjectGroup, 'projectCode' | 'projectName' | 'unitName' | 'reportDate'> & Partial<Pick<ProjectGroup, 'profile'>>,
  systemNames: string[],
  preset: ProjectPreset = DEFAULT_PRESET
): Promise<ProjectDocument[]> {
  if (systemNames.length === 0) {
    throw new Error('至少需要一个系统名称');
  }

  const group = createProjectGroup({ ...groupValues, profile: groupValues.profile ?? preset.profile });
  const projectPreset: ProjectPreset = { ...DEFAULT_PRESET, categories: cloneCategories(preset.categories), profile: cloneProfile(group.profile ?? preset.profile) };
  const projects = systemNames.map((systemName) => createProjectDocument({ ...group, systemName }, group.id, projectPreset));
  const db = await openDB();
  await runGroupWrite(db, 'createProjectGroupWithSystems', (tx, done) => {
    tx.objectStore(PROJECT_GROUPS_STORE_NAME).put(group);
    projects.forEach((project) => {
      tx.objectStore(PROJECTS_STORE_NAME).put(project);
      tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(project));
    });
    done();
  });
  markReferenceFormSaved(projects);
  notifyNas('group', group.id);
  projects.forEach((project) => notifyNas('project', project.id));
  return projects;
}

async function runGroupWrite(db: IDBDatabase, context: string, write: (tx: IDBTransaction, done: () => void, fail: (error: unknown) => void) => void): Promise<void> {
  try {
    await trackWrite(new Promise<void>((resolve, reject) => {
      const tx = db.transaction([PROJECT_GROUPS_STORE_NAME, PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME], 'readwrite');
      let failure: unknown;
      let ready = false;
      const fail = (error: unknown) => { failure = error; try { tx.abort(); } catch { /* 等待真实事务终态。 */ } };
      const timer = setTimeout(() => fail(new Error('项目组保存超时，已请求中止，请刷新后核对')), DB_DOC_TIMEOUT_MS);
      tx.oncomplete = () => { clearTimeout(timer); if (ready) resolve(); else reject(new Error('项目组保存未完成')); };
      tx.onabort = () => { clearTimeout(timer); reject(failure ?? tx.error ?? new Error('项目组保存已中止')); };
      try { write(tx, () => { ready = true; }, fail); } catch (error) { fail(error); }
    }));
  } catch (error) {
    recordError({ type: 'manual', message: error instanceof Error ? error.message : String(error), context: `db:${context}` });
    throw error;
  } finally { db.close(); }
}

export async function convertIndependentSystemToGroup(sourceId: string, values: ProjectMeta, expectedUpdatedAt: number, preset: ProjectPreset): Promise<ProjectDocument[]> {
  if (!sourceId || !Number.isFinite(expectedUpdatedAt) || ['projectCode', 'projectName', 'unitName', 'reportDate', 'systemName'].some(key => typeof values[key as keyof ProjectMeta] !== 'string')) {
    throw new Error('转组参数无效');
  }
  const names = splitSystemNames(values.systemName, false);
  if (names.length < 2) throw new Error('转组至少需要两个不同的系统名称');
  const validatedPreset = parsePreset(preset);
  let projects: ProjectDocument[] = [];
  const db = await openDB();
  await runGroupWrite(db, 'convertIndependentSystemToGroup', (tx, done, fail) => {
    const request = tx.objectStore(PROJECTS_STORE_NAME).get(sourceId);
    request.onsuccess = () => {
      try {
        const source: unknown = request.result;
        if (!isInspectableProject(source) || source.id !== sourceId || !Array.isArray(source.categories) || !source.meta) throw new Error('原系统不存在或内容无效，请重新加载');
        if (source.groupId) throw new Error('原系统已属于项目组，请重新加载');
        if (source.archive) throw new Error(ARCHIVED_READONLY_MESSAGE);
        if (source.updatedAt !== expectedUpdatedAt) throw new Error('原系统已更新，请重新打开编辑');
        const summary = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).get(sourceId);
        summary.onsuccess = () => {
          try {
            if (summary.result?.archive) throw new Error(ARCHIVED_READONLY_MESSAGE);
            const profile = normalizeProfile(source.profile);
            if (profile.unitFieldRequired && !values.unitName.trim()) throw new Error(`请填写${profile.unitFieldLabel}`);
            const meta = normalizeMeta(values);
            const group = createProjectGroup({ ...meta, profile });
            const original: ProjectDocument = { ...source, groupId: group.id, meta: { ...meta, systemName: names[0] }, updatedAt: Date.now() };
            projects = [original, ...names.slice(1).map(systemName => createProjectDocument({ ...meta, systemName }, group.id, { ...validatedPreset, profile }))];
            tx.objectStore(PROJECT_GROUPS_STORE_NAME).put(group);
            projects.forEach(project => {
              tx.objectStore(PROJECTS_STORE_NAME).put(project);
              tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(project));
            });
            done();
          } catch (error) { fail(error); }
        };
      } catch (error) { fail(error); }
    };
  });
  markReferenceFormSaved(projects);
  if (projects[0]?.groupId) notifyNas('group', projects[0].groupId);
  projects.forEach((project) => notifyNas('project', project.id));
  return projects;
}

export async function createSystemForGroup(group: ProjectGroup, systemName: string, preset?: ProjectPreset): Promise<ProjectDocument> {
  const normalizedGroup = normalizeProjectGroup(group);
  const template = preset ?? await getDefaultPreset();
  const project = createProjectDocument({
    projectCode: normalizedGroup.projectCode,
    projectName: normalizedGroup.projectName,
    unitName: normalizedGroup.unitName,
    reportDate: normalizedGroup.reportDate,
    systemName,
  }, normalizedGroup.id, { ...template, profile: normalizeProfile(normalizedGroup.profile) });
  await saveProject(project);
  return project;
}

export async function updateProjectGroupAndSystems(group: ProjectGroup): Promise<void> {
  const normalizedGroup = normalizeProjectGroup({ ...group, updatedAt: Date.now() });
  const db = await openDB();
  const synchronizedSystemIds: string[] = [];
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECT_GROUPS_STORE_NAME, PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME], 'readwrite');
    const groupsStore = tx.objectStore(PROJECT_GROUPS_STORE_NAME);
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const summariesStore = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME);
    let validationError: Error | undefined;
    const matchingSystems = projectsStore.index('groupId').getAll(normalizedGroup.id);
    matchingSystems.onsuccess = () => {
      const systems = (matchingSystems.result as ProjectDocument[]).map(normalizeProjectDocument);
      synchronizedSystemIds.push(...systems.map((system) => system.id));
      const requiredProfile = normalizeProfile(normalizedGroup.profile).unitFieldRequired
        ? normalizeProfile(normalizedGroup.profile) : systems.map((system) => normalizeProfile(system.profile)).find((profile) => profile.unitFieldRequired);
      if (requiredProfile && !normalizedGroup.unitName.trim()) {
        validationError = new Error(`请填写${requiredProfile.unitFieldLabel}`);
        tx.abort();
        return;
      }
      groupsStore.put(normalizedGroup);
      systems.forEach((normalizedSystem) => {
        const updatedSystem: ProjectDocument = {
          ...normalizedSystem,
          meta: {
            ...normalizedSystem.meta,
            projectCode: normalizedGroup.projectCode,
            projectName: normalizedGroup.projectName,
            unitName: normalizedGroup.unitName,
            reportDate: normalizedGroup.reportDate,
          },
          updatedAt: Date.now(),
        };
        projectsStore.put(updatedSystem);
        summariesStore.put(toProjectSummary(updatedSystem));
      });
    };
    matchingSystems.onerror = () => reject(matchingSystems.error);
    tx.oncomplete = () => {
      db.close();
      notifyNas('group', normalizedGroup.id);
      synchronizedSystemIds.forEach((id) => notifyNas('project', id));
      resolve();
    };
    tx.onerror = tx.onabort = () => { db.close(); reject(validationError ?? tx.error ?? new Error('更新项目组失败')); };
  }), 'updateProjectGroupAndSystems', DB_DOC_TIMEOUT_MS));
}

export async function loadProject(projectId: string, options: { migrateLegacy?: boolean } = {}): Promise<ProjectDocument | null> {
  if (options.migrateLegacy !== false) await migrateLegacyProjectIfNeeded();
  const db = await openDB();
  return withTimeout(new Promise<ProjectDocument | null>((resolve, reject) => {
    const tx = db.transaction(PROJECTS_STORE_NAME, 'readonly');
    const request = tx.objectStore(PROJECTS_STORE_NAME).get(projectId);
    request.onsuccess = () => {
      db.close();
      try {
        const raw: unknown = request.result;
        if (raw === undefined) { resolve(null); return; }
        if (!isInspectableProject(raw) || raw.id !== projectId) throw new Error(`系统 ${projectId} 文档无效，未加载空白项目`);
        resolve(normalizeProjectDocument(raw));
      } catch (error) { reject(error); }
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'loadProject', DB_DOC_TIMEOUT_MS);
}

export async function loadProjectGroup(groupId: string): Promise<ProjectGroup | null> {
  const db = await openDB();
  return withTimeout(new Promise<ProjectGroup | null>((resolve, reject) => {
    const tx = db.transaction(PROJECT_GROUPS_STORE_NAME, 'readonly');
    const request = tx.objectStore(PROJECT_GROUPS_STORE_NAME).get(groupId);
    request.onsuccess = () => {
      db.close();
      try {
        const raw: unknown = request.result;
        if (raw === undefined) { resolve(null); return; }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('id' in raw) || raw.id !== groupId) throw new Error(`项目组 ${groupId} 记录无效`);
        resolve(normalizeProjectGroup({ ...raw, id: groupId }));
      } catch (error) { reject(error); }
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'loadProjectGroup');
}

/** 同事务内清理某个项目的全部图片字节，避免项目删了而几百 MB 字节永久残留。 */
function deleteImagesOfProject(imagesStore: IDBObjectStore, projectId: string): void {
  const keysRequest = imagesStore.index(IMAGES_PROJECT_INDEX).getAllKeys(projectId);
  keysRequest.onsuccess = () => {
    (keysRequest.result as IDBValidKey[]).forEach((key) => imagesStore.delete(key));
  };
}

export async function deleteProject(projectId: string): Promise<void> {
  const db = await openDB();
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    tx.objectStore(PROJECTS_STORE_NAME).delete(projectId);
    tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).delete(projectId);
    deleteImagesOfProject(tx.objectStore(IMAGES_STORE_NAME), projectId);
    tx.oncomplete = () => { db.close(); notifyNas('project-delete', projectId); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }), 'deleteProject', DB_DOC_TIMEOUT_MS));
}

export async function deleteProjectGroup(groupId: string): Promise<void> {
  const db = await openDB();
  const deletedSystemIds: string[] = [];
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECT_GROUPS_STORE_NAME, PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    tx.objectStore(PROJECT_GROUPS_STORE_NAME).delete(groupId);
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const summariesStore = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME);
    const imagesStore = tx.objectStore(IMAGES_STORE_NAME);
    const matchingSystems = projectsStore.index('groupId').getAllKeys(groupId);
    matchingSystems.onsuccess = () => {
      (matchingSystems.result as IDBValidKey[]).forEach((systemId) => {
        deletedSystemIds.push(String(systemId));
        projectsStore.delete(systemId);
        summariesStore.delete(systemId);
        deleteImagesOfProject(imagesStore, String(systemId));
      });
    };
    matchingSystems.onerror = () => reject(matchingSystems.error);
    tx.oncomplete = () => {
      db.close();
      deletedSystemIds.forEach((id) => notifyNas('project-delete', id));
      notifyNas('group-delete', groupId);
      resolve();
    };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }), 'deleteProjectGroup', DB_DOC_TIMEOUT_MS));
}

// ---------- 图片字节独立存储（v5） ----------

/** 读一张图片的字节：未迁移的内联图直接用，已迁移的按主键去 images store 取。 */
export async function resolveImageData(projectId: string, image: ImageData): Promise<string | null> {
  if (typeof image.data === 'string' && image.data.length > 0) return image.data;
  const db = await openDB();
  return withTimeout(new Promise<string | null>((resolve, reject) => {
    const tx = db.transaction(IMAGES_STORE_NAME, 'readonly');
    const request = tx.objectStore(IMAGES_STORE_NAME).get(imageRecordKey(projectId, image.id));
    request.onsuccess = () => {
      db.close();
      try {
        const stored: StoredImage | undefined = request.result;
        if (stored === undefined) { resolve(null); return; }
        if (!stored || stored.key !== imageRecordKey(projectId, image.id) || stored.projectId !== projectId || stored.imageId !== image.id
          || typeof stored.data !== 'string' || !stored.data) throw new Error(`系统 ${projectId} 图片记录无效：${image.id}`);
        resolve(stored.data);
      } catch (error) { reject(error); }
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'resolveImageData');
}

/** 只读某项目 images store 中已有的图片 ID（不读 Base64 字节），供 NAS 镜像对比差异。 */
export async function listProjectImageIds(projectId: string): Promise<string[]> {
  const db = await openDB();
  return withTimeout(new Promise<string[]>((resolve, reject) => {
    const tx = db.transaction(IMAGES_STORE_NAME, 'readonly');
    const request = tx.objectStore(IMAGES_STORE_NAME).index(IMAGES_PROJECT_INDEX).getAllKeys(projectId);
    request.onsuccess = () => {
      db.close();
      const prefix = `${projectId}:`;
      resolve(((request.result as IDBValidKey[]) ?? []).map(String)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length)));
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'listProjectImageIds');
}

/** 取单张图片记录（含 Base64 字节），供 NAS 镜像逐张上传，避免整项目一次性读入内存。 */
export async function getStoredImageRecord(projectId: string, imageId: string): Promise<StoredImage | null> {
  const db = await openDB();
  return withTimeout(new Promise<StoredImage | null>((resolve, reject) => {
    const tx = db.transaction(IMAGES_STORE_NAME, 'readonly');
    const request = tx.objectStore(IMAGES_STORE_NAME).get(imageRecordKey(projectId, imageId));
    request.onsuccess = () => {
      db.close();
      const stored = request.result as StoredImage | undefined;
      if (!stored) { resolve(null); return; }
      if (stored.key !== imageRecordKey(projectId, imageId) || stored.projectId !== projectId || stored.imageId !== imageId
        || typeof stored.data !== 'string' || !stored.data) { resolve(null); return; }
      resolve(stored);
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'getStoredImageRecord');
}

/** 一次性取出某项目的全部图片字节（报告导出、数据包导出用），避免逐张开事务。 */
export async function resolveImagesForProject(projectId: string): Promise<Map<string, string>> {
  const db = await openDB();
  return withTimeout(new Promise<Map<string, string>>((resolve, reject) => {
    const tx = db.transaction(IMAGES_STORE_NAME, 'readonly');
    const request = tx.objectStore(IMAGES_STORE_NAME).index(IMAGES_PROJECT_INDEX).getAll(projectId);
    request.onsuccess = () => {
      const map = new Map<string, string>();
      for (const record of (request.result as StoredImage[]) ?? []) {
        if (record && typeof record.imageId === 'string' && typeof record.data === 'string') {
          map.set(record.imageId, record.data);
        }
      }
      db.close();
      resolve(map);
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'resolveImagesForProject', DB_DOC_TIMEOUT_MS);
}

/**
 * 新增/替换一张图片：字节写 images store，文档只更新元数据引用。
 * 文档从库里现读现改（不接受调用方内存里的整份快照），因此手机上传与电脑端并发写不会互相覆盖。
 */
export async function addImageToProject(
  projectId: string,
  assetId: string,
  itemId: string,
  image: ImageData,
  options: { notify?: boolean } = {}
): Promise<void> {
  const record = buildStoredImage(projectId, image);
  if (!record) throw new Error('图片没有内容，未写入');
  const db = await openDB();
  return trackWrite(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    let failure: Error | null = null;
    const timer = setTimeout(() => {
      failure = new Error('图片保存超时，已请求中止事务，请核对保存结果。');
      // abort 可能撞上已提交的事务；仍以稍后到来的 complete/abort 作为唯一终态。
      try { tx.abort(); } catch { /* 提交已经完成时等待 oncomplete。 */ }
    }, DB_DOC_TIMEOUT_MS);
    const docRequest = projectsStore.get(projectId);
    docRequest.onsuccess = () => {
      try {
      const raw = docRequest.result as ProjectDocument | undefined;
      if (!raw) {
        failure = new Error(`项目 ${projectId} 不存在，图片未保存`);
        tx.abort();
        return;
      }
      const doc = normalizeProjectDocument(raw);
      if (doc.archive) {
        failure = new Error(ARCHIVED_READONLY_MESSAGE);
        tx.abort();
        return;
      }
      const item = doc.assets.find((asset) => asset.id === assetId)?.items.find((entry) => entry.id === itemId);
      if (!item) {
        failure = new Error('检查项已不存在，图片未保存');
        tx.abort();
        return;
      }
      const { data: _inline, ...reference } = image;
      const ref = reference as ImageData;
      const existingIndex = item.images.findIndex((entry) => entry.id === image.id);
      if (existingIndex >= 0) item.images[existingIndex] = ref;
      else item.images.push(ref);
      doc.updatedAt = Date.now();
      tx.objectStore(IMAGES_STORE_NAME).put(record);
      projectsStore.put(doc);
      tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(doc));
      } catch (error) {
        failure = error instanceof Error ? error : new Error('图片保存失败');
        tx.abort();
      }
    };
    docRequest.onerror = () => { failure = docRequest.error ?? new Error('读取项目失败'); };
    tx.oncomplete = () => { clearTimeout(timer); db.close(); if (options.notify !== false) notifyNas('project', projectId); resolve(); };
    tx.onabort = () => {
      clearTimeout(timer); db.close();
      const error = failure ?? tx.error ?? new Error('图片保存事务已中止');
      recordError({ type: 'manual', message: error.message, context: 'db:addImageToProject' });
      reject(error);
    };
    tx.onerror = () => { failure ??= tx.error ?? new Error('图片保存事务出错'); };
  }));
}

/** 删除一张图片：同事务去掉文档引用与 images store 里的字节。 */
export async function removeImageFromProject(
  projectId: string,
  assetId: string,
  itemId: string,
  imageId: string
): Promise<void> {
  const db = await openDB();
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    let failure: Error | null = null;
    const docRequest = projectsStore.get(projectId);
    docRequest.onsuccess = () => {
      const raw = docRequest.result as ProjectDocument | undefined;
      if (!raw) {
        failure = new Error(`项目 ${projectId} 不存在`);
        tx.abort();
        return;
      }
      const doc = normalizeProjectDocument(raw);
      if (doc.archive) {
        failure = new Error(ARCHIVED_READONLY_MESSAGE);
        tx.abort();
        return;
      }
      const item = doc.assets.find((asset) => asset.id === assetId)?.items.find((entry) => entry.id === itemId);
      if (item) item.images = item.images.filter((entry) => entry.id !== imageId);
      doc.updatedAt = Date.now();
      tx.objectStore(IMAGES_STORE_NAME).delete(imageRecordKey(projectId, imageId));
      projectsStore.put(doc);
      tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(doc));
    };
    docRequest.onerror = () => { failure = docRequest.error ?? new Error('读取项目失败'); };
    tx.oncomplete = () => {
      db.close();
      notifyNas('image-delete', projectId, imageId);
      notifyNas('project', projectId);
      resolve();
    };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error('图片删除事务已中止')); };
    tx.onerror = () => { db.close(); reject(failure ?? tx.error); };
  }), 'removeImageFromProject', DB_DOC_TIMEOUT_MS));
}

const ARCHIVED_READONLY_MESSAGE = '该系统已归档，请先恢复再修改';

/**
 * 归档/恢复用的读写事务：与 addImageToProject 相同，超时只请求 abort，
 * 最终以真实 oncomplete/onabort 结算，避免「其实已提交却报失败」。
 * body 内调用 fail() 即中止整个事务并以该原因 reject。
 */
function runArchiveTransaction(
  label: string,
  body: (tx: IDBTransaction, fail: (message: string) => void) => void
): Promise<void> {
  return openDB().then((db) => trackWrite(new Promise<void>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    let failure: Error | null = null;
    const fail = (message: string) => {
      failure ??= new Error(message);
      try { tx.abort(); } catch { /* 已结束 */ }
    };
    const timer = setTimeout(() => fail(`${label}超时，已请求中止，请刷新后核对状态`), DB_DOC_TIMEOUT_MS);
    try { body(tx, fail); } catch (error) { fail(error instanceof Error ? error.message : `${label}失败`); }
    tx.oncomplete = () => { clearTimeout(timer); db.close(); resolve(); };
    tx.onabort = () => {
      clearTimeout(timer); db.close();
      const error = failure ?? tx.error ?? new Error(`${label}事务已中止`);
      recordError({ type: 'manual', message: error.message, context: `db:${label}` });
      reject(error);
    };
    tx.onerror = () => { failure ??= tx.error ?? new Error(`${label}事务出错`); };
  })));
}

function sameIdSet(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === a.length && right.size === b.length && left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * 归档提交：归档文件已写入并读回校验通过后，单事务删除本地图片字节并打标记。
 * 事务内重读文档与 by_project 主键，任一集合与 expectedImageIds 不同（归档期间有上传/删除）就整体取消。
 * 不改 updatedAt，保留「最后修改」语义。
 */
export function commitProjectArchive(projectId: string, expectedImageIds: string[], info: ArchiveInfo): Promise<void> {
  const archive = normalizeArchiveInfo(info);
  if (!archive) return Promise.reject(new Error('归档信息无效，未删除本地数据'));
  return runArchiveTransaction('归档提交', (tx, fail) => {
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const imagesStore = tx.objectStore(IMAGES_STORE_NAME);
    const docRequest = projectsStore.get(projectId);
    const keysRequest = imagesStore.index(IMAGES_PROJECT_INDEX).getAllKeys(projectId);
    keysRequest.onsuccess = () => {
      try {
        const raw: unknown = docRequest.result;
        if (!isInspectableProject(raw)) return fail(`系统 ${projectId} 不存在或文档无效，未删除本地数据`);
        const doc = normalizeProjectDocument(raw);
        if (doc.archive) return fail('该系统已归档');
        if (collectInlineImages(doc).length > 0) return fail('该系统图片尚未整理完成，暂不能归档');
        const storedKeys = keysRequest.result.map(String);
        const storedIds = storedKeys.map((key) => key.slice(projectId.length + 1));
        if (!sameIdSet(collectImageRefs(doc), expectedImageIds) || !sameIdSet(storedIds, expectedImageIds)) {
          return fail('归档期间系统有改动，已取消，本地数据未删除，请重试');
        }
        for (const key of storedKeys) imagesStore.delete(key);
        doc.archive = archive;
        projectsStore.put(doc);
        tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(doc));
      } catch (error) {
        fail(error instanceof Error ? error.message : '归档提交失败');
      }
    };
  }).then(() => { notifyNas('project', projectId); });
}

/**
 * 恢复：把归档文件里的原始图片记录单事务写回并去掉标记。
 * 必须是已归档、指纹一致、且记录集合恰好等于文档引用集合；任一写入失败整体回滚。
 */
export function restoreProjectArchive(projectId: string, fingerprint: string, records: StoredImage[]): Promise<void> {
  const invalid = records.find((record) => !record || record.projectId !== projectId
    || record.key !== imageRecordKey(projectId, record.imageId) || typeof record.data !== 'string' || !record.data.startsWith('data:'));
  if (invalid) return Promise.reject(new Error('归档图片记录与该系统不一致，未恢复'));
  return runArchiveTransaction('归档恢复', (tx, fail) => {
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const imagesStore = tx.objectStore(IMAGES_STORE_NAME);
    const docRequest = projectsStore.get(projectId);
    docRequest.onsuccess = () => {
      try {
        const raw: unknown = docRequest.result;
        if (!isInspectableProject(raw)) return fail(`系统 ${projectId} 不存在或文档无效，无法恢复`);
        const doc = normalizeProjectDocument(raw);
        if (!doc.archive) return fail('该系统未归档，无需恢复');
        if (doc.archive.fingerprint !== fingerprint) return fail('归档文件与该系统的归档记录不匹配');
        if (!sameIdSet(collectImageRefs(doc), records.map((record) => record.imageId))) {
          return fail('归档文件中的图片与系统记录不一致，未恢复');
        }
        for (const record of records) imagesStore.put(record);
        doc.archive = null;
        projectsStore.put(doc);
        tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(doc));
      } catch (error) {
        fail(error instanceof Error ? error.message : '恢复写入失败');
      }
    };
  }).then(() => { notifyNas('project', projectId); });
}

function isInspectableProject(raw: unknown): raw is ProjectDocument {
  if (!raw || typeof raw !== 'object' || !('assets' in raw) || !Array.isArray(raw.assets)) return false;
  return raw.assets.every(asset => asset && typeof asset === 'object' && Array.isArray(asset.items)
    && asset.items.every((item: { images?: unknown }) => item && Array.isArray(item.images)
      && item.images.every(image => image && typeof image === 'object' && typeof image.id === 'string')));
}

/** 对账失败以 reject 表示不可检查，绝不以空差集代表一致。 */
export async function reconcileProjectImages(projectId: string): Promise<ImageReconcilePlan> {
  const db = await openDiagnosticsDB();
  return diagnosticRead(db, [PROJECTS_STORE_NAME, IMAGES_STORE_NAME], (tx) => {
    const docRequest = tx.objectStore(PROJECTS_STORE_NAME).get(projectId);
    const keysRequest = tx.objectStore(IMAGES_STORE_NAME).index(IMAGES_PROJECT_INDEX).getAllKeys(projectId);
    return () => {
      const raw: unknown = docRequest.result;
      if (!isInspectableProject(raw)) throw new Error(`项目 ${projectId} 文档不存在或无效，无法对账`);
      const inlineIds = new Set(collectInlineImages(raw).map((entry) => entry.image.id));
      const plan = planImageReconcile(projectId, collectImageRefs(raw), keysRequest.result);
      // 已归档：字节在归档文件里，本地无字节属正常；孤立字节仍如实报告。
      if (normalizeArchiveInfo((raw as { archive?: unknown }).archive)) {
        return { missing: [], orphans: plan.orphans, archived: true };
      }
      return { missing: plan.missing.filter(id => !inlineIds.has(id)), orphans: plan.orphans };
    };
  });
}

export interface ProjectImageMeasure {
  count: number;
  /** images store 中该项目图片 byteSize 合计。 */
  bytes: number;
}

/** 只数条数（by_project 索引 count，不读字节），用于判断统计缓存是否仍有效。 */
export async function countProjectImages(projectId: string): Promise<number> {
  const db = await openDB();
  return withTimeout(new Promise<number>((resolve, reject) => {
    const request = db.transaction(IMAGES_STORE_NAME, 'readonly').objectStore(IMAGES_STORE_NAME).index(IMAGES_PROJECT_INDEX).count(projectId);
    request.onsuccess = () => { db.close(); resolve(request.result); };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'countProjectImages');
}

/** 逐条游标累加 byteSize：一次只持有一条记录，不把整个系统的字节读进内存。 */
export async function measureProjectImages(projectId: string): Promise<ProjectImageMeasure> {
  const db = await openDB();
  return withTimeout(new Promise<ProjectImageMeasure>((resolve, reject) => {
    const measure: ProjectImageMeasure = { count: 0, bytes: 0 };
    const request = db.transaction(IMAGES_STORE_NAME, 'readonly').objectStore(IMAGES_STORE_NAME).index(IMAGES_PROJECT_INDEX).openCursor(projectId);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { db.close(); resolve(measure); return; }
      const record = cursor.value as Partial<StoredImage> | undefined;
      measure.count += 1;
      measure.bytes += typeof record?.byteSize === 'number' && record.byteSize > 0
        ? record.byteSize
        : typeof record?.data === 'string' ? estimateBase64Bytes(record.data) : 0;
      cursor.continue();
    };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'measureProjectImages', DB_DOC_TIMEOUT_MS);
}

/** 给定系统中尚未完成图片整理（未搬迁或搬迁失败）的那些；只读 localStorage 状态，不读文档。 */
export function getProjectsNeedingMigration(projectIds: string[]): Set<string> {
  return new Set(planMigrationTargets(projectIds, { ...readMigrationState(), damagedIds: [] }));
}

const MIGRATION_STATE_KEY = 'evidence-image-migration-v5';

function readMigrationSnapshot(): { status: 'ok'; state: MigrationState } | { status: 'missing' | 'invalid' | 'error' } {
  let raw: string | null;
  try { raw = localStorage.getItem(MIGRATION_STATE_KEY); }
  catch { return { status: 'error' }; }
  if (raw === null) return { status: 'missing' };
  try {
    const parsed = JSON.parse(raw) as Partial<MigrationState> | null;
    if (!parsed || !Array.isArray(parsed.completedIds) || !Array.isArray(parsed.damagedIds)
      || !parsed.completedIds.every(id => typeof id === 'string') || !parsed.damagedIds.every(id => typeof id === 'string')) {
      return { status: 'invalid' };
    }
    return { status: 'ok', state: { completedIds: [...new Set(parsed.completedIds)], damagedIds: [...new Set(parsed.damagedIds)] } };
  } catch { return { status: 'invalid' }; }
}

function readMigrationState(): MigrationState {
  const snapshot = readMigrationSnapshot();
  const state = snapshot.status === 'ok' ? snapshot.state : { completedIds: [], damagedIds: [] };
  const knownDamaged = new Set([...state.damagedIds, ...(lastRepairReport?.damagedIds ?? [])]);
  state.completedIds = state.completedIds.filter(id => !knownDamaged.has(id));
  return state;
}

function writeMigrationState(state: MigrationState): void {
  try {
    localStorage.setItem(MIGRATION_STATE_KEY, JSON.stringify(state));
  } catch {
    // 写不进（隐私模式/配额）只会导致下次重新扫描，不影响正确性。
  }
}

/**
 * 已提交的文档若没有内联字节，就是搜迁的终态：直接记为已整理。
 * 否则新建、导入的系统要等列表页后台搜迁跑过一轮，在此之前存储统计与归档明细会把它当成「待整理」。
 * 与后台搜迁并发时这里的记录可能被覆盖，最多退回到下一轮搜迁再确认，不影响数据。
 */
function markReferenceFormSaved(docs: ProjectDocument[]): void {
  const state = readMigrationState();
  const done = new Set(state.completedIds);
  const added = docs.filter((doc) => !done.has(doc.id) && collectInlineImages(doc).length === 0).map((doc) => doc.id);
  if (added.length === 0) return;
  state.completedIds.push(...added);
  writeMigrationState(state);
}

async function listProjectKeys(): Promise<string[]> {
  const db = await openDB();
  return withTimeout(new Promise<string[]>((resolve, reject) => {
    const tx = db.transaction(PROJECTS_STORE_NAME, 'readonly');
    const request = tx.objectStore(PROJECTS_STORE_NAME).getAllKeys();
    request.onsuccess = () => { db.close(); resolve(((request.result as IDBValidKey[]) ?? []).map(String)); };
    request.onerror = () => { db.close(); reject(request.error); };
  }), 'listProjectKeys');
}

/**
 * 搬迁单个项目的内联图片：同一事务内「写字节 → 读回校验 → 通过后才剥离文档里的 data」。
 * 任何一步失败都 abort，该项目原样保留内联字节，绝不会出现「字节没写成却把 data 删了」。
 */
async function migrateProjectImages(projectId: string): Promise<boolean> {
  const db = await openDB();
  return trackWrite(withTimeout(new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const imagesStore = tx.objectStore(IMAGES_STORE_NAME);
    let migrated = false;
    let failure: Error | null = null;
    const docRequest = projectsStore.get(projectId);
    docRequest.onsuccess = () => {
      const raw = docRequest.result as ProjectDocument | undefined;
      if (raw === undefined) return; // get 未命中：项目已删除
      if (!isInspectableProject(raw)) {
        failure = new Error(`项目 ${projectId} 文档无效，未搬迁图片`);
        tx.abort();
        return;
      }
      const inline = collectInlineImages(raw);
      if (inline.length === 0) return; // 已是引用形态

      const verified = new Set<string>();
      let pending = inline.length;
      const finish = () => {
        if (verified.size !== inline.length) {
          failure = new Error(`项目 ${projectId} 有 ${inline.length - verified.size} 张图片写入后未通过校验`);
          tx.abort();
          return;
        }
        const strippedDoc = stripInlineImageData(raw, verified);
        const normalized = normalizeProjectDocument(strippedDoc);
        projectsStore.put(normalized);
        tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(normalized));
        migrated = true;
      };
      for (const entry of inline) {
        const record = buildStoredImage(projectId, entry.image);
        if (!record) {
          pending -= 1;
          continue;
        }
        imagesStore.put(record);
        // 读回校验：字节确实落库了才允许剥离原始 data。
        const readBack = imagesStore.get(record.key);
        readBack.onsuccess = () => {
          const stored = readBack.result as StoredImage | undefined;
          if (stored && stored.data === record.data) verified.add(entry.image.id);
          pending -= 1;
          if (pending === 0) finish();
        };
        readBack.onerror = () => {
          pending -= 1;
          if (pending === 0) finish();
        };
      }
      if (pending === 0) finish();
    };
    docRequest.onerror = () => { failure = docRequest.error ?? new Error('读取项目失败'); };
    tx.oncomplete = () => { db.close(); if (migrated) notifyNas('project', projectId); resolve(migrated); };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error('图片搬迁事务已中止')); };
    tx.onerror = () => { db.close(); reject(failure ?? tx.error); };
  }), 'migrateProjectImages', DB_DOC_TIMEOUT_MS));
}

/**
 * 把引用形态文档补齐成内联形态（导出报告、导出数据包、批量压缩用）。
 * 结果只在内存中使用，不写回库，避免把字节又塞回文档。
 */
export async function hydrateAssets(projectId: string, assets: Asset[]): Promise<Asset[]> {
  const needsBytes = assets.some((asset) =>
    asset.items.some((item) => item.images.some((image) => typeof image.data !== 'string' || image.data.length === 0))
  );
  if (!needsBytes) return assets; // 全部尚未迁移，无需补齐
  const bytes = await resolveImagesForProject(projectId);
  return assets.map((asset) => ({
    ...asset,
    items: asset.items.map((item) => ({
      ...item,
      images: item.images.map((image) => {
        if (typeof image.data === 'string' && image.data.length > 0) return image;
        const data = bytes.get(image.id);
        return data ? { ...image, data } : image;
      }),
    })),
  }));
}

export async function hydrateProjectImages(doc: ProjectDocument): Promise<ProjectDocument> {
  return { ...doc, assets: await hydrateAssets(doc.id, doc.assets) };
}

/**
 * 保存一份可能含内联字节的文档（数据包导入、批量压缩回写等外部来源）：
 * 同事务把字节拆进 images store，库里的文档只留引用，不会把上百 MB 的 Base64 写回项目文档。
 */
export async function saveProjectWithImages(doc: ProjectDocument): Promise<void> {
  const inline = collectInlineImages(doc);
  if (inline.length === 0) return saveProject(doc);

  const records: StoredImage[] = [];
  const migratedIds = new Set<string>();
  for (const entry of inline) {
    const record = buildStoredImage(doc.id, entry.image);
    if (!record) continue;
    records.push(record);
    migratedIds.add(entry.image.id);
  }
  const stripped = normalizeProjectDocument(stripInlineImageData(doc, migratedIds));

  const db = await openDB();
  return trackWrite(withTimeout(new Promise<void>((resolve, reject) => {
    let failure: Error | null = null;
    const tx = db.transaction([PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME, IMAGES_STORE_NAME], 'readwrite');
    guardArchivedWrite(tx, stripped, records.length > 0, () => {
      const imagesStore = tx.objectStore(IMAGES_STORE_NAME);
      for (const record of records) imagesStore.put(record);
      tx.objectStore(PROJECTS_STORE_NAME).put(stripped);
      tx.objectStore(PROJECT_SUMMARIES_STORE_NAME).put(toProjectSummary(stripped));
    }, (error) => { failure = error; });
    tx.oncomplete = () => { db.close(); markReferenceFormSaved([stripped]); notifyNas('project', stripped.id); resolve(); };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error('保存事务已中止')); };
    tx.onerror = () => { db.close(); reject(failure ?? tx.error); };
  }), 'saveProjectWithImages', DB_DOC_TIMEOUT_MS));
}

/**
 * 打开项目前的单项目搬迁：保证内存里的文档是轻量引用形态，后续每次自动保存只写 KB 级文档。
 * 搬迁失败不阻塞打开：文档保持内联形态仍可正常使用（只是没享受到性能改善）。
 */
export async function ensureProjectImagesMigrated(projectId: string): Promise<boolean> {
  try {
    return await migrateProjectImages(projectId);
  } catch (error) {
    recordError({
      type: 'manual',
      message: `项目 ${projectId} 的图片搬迁未完成，已保持原有存储形态：${error instanceof Error ? error.message : String(error)}`,
      context: 'db:ensureProjectImagesMigrated',
    });
    return false;
  }
}

export interface ImageMigrationReport {
  /** 本轮检查过的项目数。 */
  scanned: number;
  /** 实际发生搬迁的项目数。 */
  migrated: number;
  /** 搬迁失败、保持内联形态的项目。 */
  damagedIds: string[];
  /** 是否已把待办项目全部处理完。 */
  done: boolean;
}

export interface ImageMigrationProgress {
  /** 库里的系统总数。 */
  total: number;
  /** 已完成搬迁检查的系统数。 */
  completed: number;
  /** 搬迁失败、仍保持内联形态的系统数。 */
  damaged: number;
  /** 还没处理的系统数。 */
  pending: number;
}

/** 给存储面板用的搬迁进度（不触发搬迁，只读状态）。 */
export async function getImageMigrationProgress(): Promise<ImageMigrationProgress> {
  const state = readMigrationState();
  const keys = await listProjectKeys();
  const known = new Set(keys);
  const completed = state.completedIds.filter((id) => known.has(id)).length;
  const damaged = state.damagedIds.filter((id) => known.has(id)).length;
  const pending = planMigrationTargets(keys, state).length;
  return { total: keys.length, completed, damaged, pending };
}

let migrationRunning = false;

/**
 * 存量内联图片搬迁：按项目逐个处理，每个项目一个事务，处理完立刻落盘进度。
 * 中途强制退出最多损失当前这一个项目的进度（数据仍是完好的内联形态），重启后从断点继续。
 */
export async function migrateInlineImages(
  force = false,
  onProgress?: (done: number, total: number) => void
): Promise<ImageMigrationReport> {
  const report: ImageMigrationReport = { scanned: 0, migrated: 0, damagedIds: [], done: false };
  if (migrationRunning) return report;
  migrationRunning = true;
  try {
    const state = readMigrationState();
    if (force) state.damagedIds = [];
    writeMigrationState(state);
    const targets = planMigrationTargets(await listProjectKeys(), state);
    onProgress?.(0, targets.length);
    for (const projectId of targets) {
      report.scanned += 1;
      try {
        if (await migrateProjectImages(projectId)) report.migrated += 1;
        state.completedIds.push(projectId);
      } catch (error) {
        // 单个项目失败不影响其余：该项目保持内联形态照常可用，只是暂时享受不到性能改善。
        state.damagedIds.push(projectId);
        report.damagedIds.push(projectId);
        recordError({
          type: 'manual',
          message: `项目 ${projectId} 的图片搬迁失败，已保持原样：${error instanceof Error ? error.message : String(error)}`,
          context: 'db:migrateInlineImages',
        });
      }
      writeMigrationState(state);
      onProgress?.(report.scanned, targets.length);
    }
    report.done = true;
  } finally {
    migrationRunning = false;
  }
  return report;
}

async function migrateLegacyProjectIfNeeded(): Promise<void> {
  const db = await openDB();
  return withTimeout(new Promise<void>((resolve, reject) => {
    if (!db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
      db.close();
      resolve();
      return;
    }
    const tx = db.transaction([LEGACY_STORE_NAME, PROJECTS_STORE_NAME, PROJECT_SUMMARIES_STORE_NAME], 'readwrite');
    const legacyStore = tx.objectStore(LEGACY_STORE_NAME);
    const projectsStore = tx.objectStore(PROJECTS_STORE_NAME);
    const summariesStore = tx.objectStore(PROJECT_SUMMARIES_STORE_NAME);
    const countRequest = projectsStore.count();
    countRequest.onsuccess = () => {
      if (countRequest.result > 0) return;
      const legacyRequest = legacyStore.get(LEGACY_PROJECT_ID);
      legacyRequest.onsuccess = () => {
        if (!legacyRequest.result) return;
        const migrated = normalizeProjectDocument({ ...legacyRequest.result, id: LEGACY_PROJECT_ID, groupId: null });
        projectsStore.put(migrated);
        summariesStore.put(toProjectSummary(migrated));
      };
      legacyRequest.onerror = () => reject(legacyRequest.error);
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  }), 'migrateLegacyProjectIfNeeded', DB_DOC_TIMEOUT_MS);
}

function groupProjectSummaries(groups: ProjectGroup[], systems: ProjectSummary[]): ProjectGroupSummary[] {
  const systemsByGroup = new Map<string, ProjectSummary[]>();
  const ungrouped: ProjectSummary[] = [];
  systems.forEach((system) => {
    if (system.groupId) {
      const current = systemsByGroup.get(system.groupId) ?? [];
      current.push(system);
      systemsByGroup.set(system.groupId, current);
    } else {
      ungrouped.push(system);
    }
  });

  const summaries: ProjectGroupSummary[] = groups.map((group) => ({
    id: group.id,
    group,
    systems: (systemsByGroup.get(group.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt),
  }));
  systemsByGroup.forEach((orphanedSystems, groupId) => {
    if (!groups.some((group) => group.id === groupId)) {
      summaries.push({ id: groupId, group: null, systems: orphanedSystems.sort((a, b) => b.updatedAt - a.updatedAt) });
    }
  });
  // 未分组的独立系统各自成为一行，避免多个互不相关的单系统被合并成一个“未分组/单系统项目”伪分组。
  ungrouped.forEach((system) => {
    summaries.push({ id: system.id, group: null, systems: [system] });
  });
  return summaries.sort((a, b) => getGroupUpdatedAt(b) - getGroupUpdatedAt(a));
}

function getGroupUpdatedAt(summary: ProjectGroupSummary): number {
  return Math.max(summary.group?.updatedAt ?? 0, ...summary.systems.map((system) => system.updatedAt));
}

function normalizeMeta(meta: Partial<ProjectMeta> | undefined): ProjectMeta {
  if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta)
    || !['projectCode', 'projectName', 'unitName', 'systemName', 'reportDate'].every(key => Reflect.get(meta, key) === undefined || typeof Reflect.get(meta, key) === 'string'))) {
    throw new Error('项目元数据字段无效');
  }
  const legacyMeta = meta as (Partial<ProjectMeta> & { evaluator?: string }) | undefined;
  const defaults = createDefaultMeta();
  return {
    projectCode: legacyMeta?.projectCode ?? '',
    projectName: legacyMeta?.projectName ?? defaults.projectName,
    unitName: legacyMeta?.unitName ?? defaults.unitName,
    systemName: legacyMeta?.systemName ?? '',
    reportDate: legacyMeta?.reportDate ?? defaults.reportDate,
  };
}

function normalizeCategories(categories: Category[] | undefined): Category[] {
  return categories === undefined ? cloneCategories(DEFAULT_PRESET.categories) : cloneCategories(categories);
}

function toProjectSummary(doc: ProjectDocument): ProjectSummary {
  return {
    id: doc.id,
    groupId: doc.groupId,
    meta: doc.meta,
    profile: cloneProfile(doc.profile ?? LEGACY_PROFILE),
    assetCount: doc.assets.length,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    archive: normalizeArchiveInfo(doc.archive),
  };
}

/** 从摘要 store 读出的记录做一次防御性归一（补默认 meta / groupId / 计数），兼容旧记录。 */
function normalizeSummary(summary: Partial<ProjectSummary> & { id: string }): ProjectSummary {
  const now = Date.now();
  return {
    id: summary.id,
    groupId: typeof summary.groupId === 'string' && summary.groupId.trim() ? summary.groupId : null,
    meta: normalizeMeta(summary.meta),
    profile: normalizeProfile(summary.profile, summary.profile ? GENERIC_PROFILE : LEGACY_PROFILE),
    assetCount: typeof summary.assetCount === 'number' && summary.assetCount >= 0 ? summary.assetCount : 0,
    createdAt: summary.createdAt || summary.updatedAt || now,
    updatedAt: summary.updatedAt || now,
    archive: normalizeArchiveInfo(summary.archive),
  };
}

/** 直接从未归一的原始文档记录派生摘要，不深拷贝 assets（仅取张数），供升级回填逐条游标使用。 */
function summaryFromRaw(raw: Partial<ProjectDocument> & { id: string }): ProjectSummary {
  const now = Date.now();
  return {
    id: raw.id,
    groupId: typeof raw.groupId === 'string' && raw.groupId.trim() ? raw.groupId : null,
    meta: normalizeMeta(raw.meta),
    profile: normalizeProfile(raw.profile, raw.profile ? GENERIC_PROFILE : LEGACY_PROFILE),
    assetCount: Array.isArray(raw.assets) ? raw.assets.length : 0,
    createdAt: raw.createdAt || raw.updatedAt || now,
    updatedAt: raw.updatedAt || now,
    archive: normalizeArchiveInfo(raw.archive),
  };
}

function cloneCategories(categories: Category[]): Category[] {
  return cloneCategoriesFromPreset(categories);
}

function cloneCategoriesFromPreset(categories: Category[]): Category[] {
  return categories.map((category) => ({ ...category, defaultItems: (category.defaultItems ?? []).map((item) => ({ ...item })) }));
}

function cloneAssets(assets: Asset[]): Asset[] {
  return assets.map((asset) => ({
    ...asset,
    items: (asset.items ?? []).map((item) => ({ ...item, images: (item.images ?? []).map((image) => ({ ...image })) })),
  }));
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
