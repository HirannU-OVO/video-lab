// Video Lab 后端领域模块：扫描缓存、项目注册表、TXT 版本树与配置读写
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const {
  APP_ROOT,
  VIDEO_EXTS,
  EXCLUDED_TOP_DIRS,
  LOG_NAME_RE,
  BACKUP_NAME_RE,
  REPLICA_MODES,
  REPLICA_PROJECT,
  REPLICA_MARK,
  FFMPEG_REQUIRED_FILTERS,
  FFMPEG_REQUIRED_ENCODERS,
  ENV_PROBE_TIMEOUT_MS,
  IDLE_BOOT_GRACE_MS,
  IDLE_FOREGROUND_HOLD_MS,
  IDLE_JOB_TIMEOUT_MS,
  SCAN_FULL_MIN_INTERVAL_MS,
  HAS_OUTPUT_PERSIST_TTL_MS,
  PRUNE_PROBE_LIMIT,
  DEFAULT_CONFIG,
  TEXT_CACHE_MAX_BYTES,
  setTextCacheBackend,
  getTextCacheBackend,
  readText,
  contentHash,
  atomicWrite,
  stripQuotes,
  dateSortKey,
  compareDateSortKey,
  relativeDateLabel,
  isChengpianFile,
  walkFiles,
  walkFilesAsync,
  dedupeByDir,
  taskElapsed,
  zhLiveLine,
} = require('./shared');

// 通过临时类承载原方法体，确保所有方法保持简洁语法并挂载到 Api.prototype
class DomainMethods {
  getRoot() { return this.root; }

  setRoot(newRoot) {
    // 相同路径（如启动时 ensureConfig 每次都调用 setRoot(同 root)）：仅同步内存，不清缓存——
    // 否则会清掉已保存的主流水印设置（watermark_cache 被误删，用户需重新设置）
    if (String(newRoot || '') === String(this.root || '')) {
      this.root = newRoot || '';
      return;
    }
    // 更换工作目录（即使重选相同目录）：仅清内存触发重载，不物理删除文件——水印/默认分组数按 root+项目 隔离保存，属设置数据，不能被换目录/清缓存抹掉
    this._wmCache = null;
    this._wmCacheLoadedRoot = null;
    this.root = newRoot;
    this._rootGen = (this._rootGen || 0) + 1;
    this._videoCache = null;
    this._videoInfoCache.clear();
    this._invalidateCaches();
    // 切根时清理与 root 绑定的缓存
    this._hasOutputMemo.clear();
    this._replicaLogCache = null;
    this._lnkCache.clear();
    this._scanCache = new Map();
    this._scanLoadedRoot = '';
    this._scanDirty = false;
    this._scanDirtyKeys.clear();
    this._scanRemovedKeys.clear();
    // 成片索引随工作目录重置：清内存并取消进行中的后台重建，避免旧目录写入新缓存
    this._clipIndex = new Map();
    this._clipIndexRoot = '';
    this._clipIndexDirty = false;
    // 预检测缓存库随 root 重建连接：root 前缀隔离在库内以 gcPlan / 载入过滤体现
    if (this._cacheStore) { try { this._cacheStore.close(); } catch (e) {} }
    this._cacheStore = null;
    this._cacheBackendMode = '';
    this._videoCacheDirtyKeys.clear();
    this._videoCacheRemovedKeys.clear();
    this._rebuildingClip = false;
    // 预检测随工作目录取消：旧路径的探测结果不写入新目录缓存
    this._precheckToken++;
  }

  // 手动取消进行中的预检测（前端"缩到后台"后点击 ✕、或再次重置/换路径时自动取消防重复）
  cancelPrecheck() {
    this._precheckToken++;
    return { ok: true };
  }

  // 清理项目/TXT 相关内存缓存（保存配置、重建列表时调用；不清持久化指纹缓存）
  // dropPersist=true 时连持久化条目一并删除 —— 供「强制重扫」（force）使用：
  //   否则内存清了、持久化指纹仍在，重扫会直接读回旧缓存，force 语义失效。
  _invalidateCaches(dropPersist = false) {
    this._txtTree = null;
    this._txtTreeRoot = null;
    this._projectsCache = null;
    this._projectsInflight = null;
    this._projectsSeq = (this._projectsSeq || 0) + 1;   // 在跑的旧任务结果作废
    this._versionsCache.clear();
    this._versionsFp.clear();
    this._logCache = null;
    this._logCacheRoot = '';
    if (dropPersist && this._useDbCache()) {
      try { this._cacheStore.removeKv('log_index:' + this.root); } catch (e) {}
      try { this._cacheStore.removeKv('txt_tree:' + this.root); } catch (e) {}
    }
  }

  // 配置文件写操作统一收口：清缓存 + 广播，前端据此即时自愈版本/日期分支/侧栏徽章。
  // ⚠ 关键是「刚存的配置前端必须立刻能看到」：用户已在交互，此后按真实语义读取，不能继续吃启动期缓存。
  _markConfigModified(...paths) {
    const list = paths.filter(Boolean);
    // 主流水印按项目统计，配置变更后重算
    for (const p of list) {
      try {
        const pr = this._projectOf(p);
        if (pr && this._wmCache) delete this._wmCache[this.root + '\u0000' + pr];
      } catch (e) {}
    }
    let merged = 0;
    for (const p of list) { try { if (this._upsertTxtTreeEntry(p)) merged++; } catch (e) {} }
    if (!list.length || merged < list.length) {
      // 有未并入的变更（或批量变更）→ 丢弃持久化配置树，保证下次读取是真扫结果
      try { if (this._useDbCache()) this._cacheStore.removeKv('txt_tree:' + this.root); } catch (e) {}
      this._invalidateCaches();
    } else {
      // ✅ 并入完整：**保留**更新后的配置树（_upsertTxtTreeEntry 已把它写回持久化）。
      //    ⚠ 这里不要无条件 _invalidateCaches()：会把刚并入并落盘的树清掉 —— 而新增/改动配置
      //    常发生在二级/三级目录、**不改变一级目录 mtime**（见上方注释）→ 指纹不变 → 只能失效「项目列表 / 版本 / 日志」等派生缓存。
      this._projectsCache = null;
      this._projectsInflight = null;
      this._projectsSeq = (this._projectsSeq || 0) + 1;   // 在跑的旧任务结果作废
      this._versionsCache.clear();
      this._versionsFp.clear();
      this._logCache = null;
      this._logCacheRoot = '';
    }
    if (typeof this.onVersionsChanged === 'function') { try { this.onVersionsChanged(); } catch (e) {} }
  }

  // 配置写操作后把该文件**就地并入**配置树缓存（增量刷新）：列表与版本立刻反映新/改/删的配置，无需等下一次全量扫描。返回是否已并入。
  _upsertTxtTreeEntry(filePath) {
    if (!Array.isArray(this._txtTree) || this._txtTreeRoot !== this.root) return false;
    const full = path.resolve(String(filePath || ''));
    const rel = path.relative(this.root, full);
    if (!rel || rel.startsWith('..')) return false;
    const segs = rel.split(path.sep);
    if (segs.length < 2) return false;                        // 必须位于一级项目目录下才算配置
    const pdir = path.join(this.root, segs[0]);
    const name = path.basename(full, path.extname(full));
    const parts = segs.slice(1, -1);
    const idx = this._txtTree.findIndex((t) => t && t.full === full);
    let st = null;
    try { st = fs.statSync(full); } catch (e) { st = null; }
    if (!st) {                                                // 文件已不在 → 从缓存移除
      if (idx < 0) return false;
      this._txtTree.splice(idx, 1);
    } else {
      const entry = { pdir, name, full, parts, mtimeMs: st.mtimeMs, size: st.size, hash: this._hashFor(full, st.mtimeMs, st.size) };
      if (idx >= 0) this._txtTree[idx] = entry; else this._txtTree.push(entry);
    }
    this._saveTxtTree(this._txtTree, '');                     // 增量更新不带全量指纹
    this._projectsCache = null;                               // 项目列表缓存作废，下次重建即含新项
    return true;
  }

  // ── 扫描指纹缓存（scan_cache 表）：文件 (mtime,size) 未变则复用已算的 hash，变了才重读 ──
  // 库不可用时退化为纯内存：本次会话内仍可复用，仅跨启动失效（代价只是首次扫描重算指纹）
  _loadScanCache() {
    if (this._scanLoadedRoot === this.root) return;
    this._scanLoadedRoot = this.root;
    this._scanCache = new Map();
    this._scanDirtyKeys.clear();
    this._scanRemovedKeys.clear();
    if (!this._useDbCache()) return;
    try {
      for (const row of this._cacheStore.listScans(this.root + '\n')) {
        let extra = {};
        try { extra = JSON.parse(row.payload || '{}') || {}; } catch (e) { extra = {}; }
        this._scanCache.set(row.key, Object.assign({ mtimeMs: 0, size: 0 }, extra, { hash: row.fingerprint }));
      }
    } catch (e) {}
  }

  // 增量落盘：只写新增/变更的键、删失效键（不重写整份 JSON）
  _saveScanCache() {
    this._scanDirty = false;
    if (!this._useDbCache()) { this._scanDirtyKeys.clear(); this._scanRemovedKeys.clear(); return; }
    const store = this._cacheStore;
    try {
      store.transaction(() => {
        for (const k of this._scanDirtyKeys) {
          const v = this._scanCache.get(k);
          if (!v) continue;
          store.setScan(k, String(v.hash == null ? '' : v.hash), JSON.stringify({ mtimeMs: v.mtimeMs || 0, size: v.size || 0 }));
        }
        if (this._scanRemovedKeys.size) store.deleteScans(Array.from(this._scanRemovedKeys));
      });
    } catch (e) {}
    this._scanDirtyKeys.clear();
    this._scanRemovedKeys.clear();
  }

  // ── 日志 txt 缓存（cache_kv，键 log_index:<root>）：刷新配置时一并收集 ──
  // 存 { files, fp }：fp 仅供排查参考，不做指纹比对。
  // 兼容旧格式（纯数组）——读到数组时视为无指纹，回退一次全量扫描后自动升级。
  _loadLogCache() {
    if (this._logCacheRoot === this.root) return;
    this._logCacheRoot = this.root;
    this._logCache = { files: [], fp: '' };
    if (!this._useDbCache()) return;
    try {
      const raw = this._cacheStore.getKv('log_index:' + this.root);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (Array.isArray(data)) this._logCache.files = data;                       // 旧格式
      else if (data && Array.isArray(data.files)) {                               // 新格式
        this._logCache.files = data.files;
        this._logCache.fp = String(data.fp || '');
      }
    } catch (e) {}
  }

  _saveLogCache(root, cache) {
    if (!this._useDbCache()) return;
    try {
      const r = root || this.root;
      const c = cache || this._logCache || { files: [], fp: '' };
      const payload = { files: c.files || [], fp: c.fp || '' };
      this._cacheStore.setKv('log_index:' + r, JSON.stringify(payload));
    } catch (e) {}
  }

  // 一次性收集根目录下所有非复刻日志 txt（刷新时写入日志缓存）。
  // 返回 { files:[{ project, name, path, date, config }] }；归属规则：date 取路径中最近的 4 位 MMdd 目录，project 取路径第一级目录。
  _collectLogFiles(force = false) {
    // **缓存优先（默认行为）**：内存 → 持久化缓存直接用，随后排入空闲队列做后台校验；
    // 只有「缓存缺失（首次运行 / 新机器）」或 force（用户主动刷新）才真扫。
    // 没有「启动期」专有分支：启动与运行走同一条路，行为不随 60 秒边界变化。
    if (!force) {
      const cached = (this._logCache && this._logCacheRoot === this.root) ? this._logCache : this._cachedLogFiles();
      if (cached && cached.files && cached.files.length) { this._enqueueScanVerify(); return cached; }
    }
    const files = [];
    if (this.root && fs.existsSync(this.root)) {
      const skip = new Set(EXCLUDED_TOP_DIRS);
      for (const full of walkFiles(this.root)) {
        const base = path.basename(full);
        if (!base.toLowerCase().endsWith('.txt')) continue;
        if (!LOG_NAME_RE.test(base)) continue;
        const config = this._configNameFromLog(full);
        if (!config) continue; // 复刻/无归属日志单独处理
        const rel = path.relative(this.root, full).split(path.sep);
        if (skip.has(rel[0])) continue;
        files.push({ project: rel[0], name: base, path: full, date: this._dateBranchOf(full), config });
      }
    }
    this._logCache = { files, fp: this._logTreeFingerprint() };
    this._logCacheRoot = this.root;
    this._saveLogCache();
    return this._logCache;
  }

  // 日志树指纹：根目录 + 各一级目录（排除项除外）的 mtimeMs 摘要。目录增删子项会更新父目录 mtime —— 够用且只读少量目录（非全量 walkFiles）。
  _logTreeFingerprint() {
    try {
      const parts = [];
      const st = fs.statSync(this.root);
      parts.push(String(st.mtimeMs));
      const skip = new Set(EXCLUDED_TOP_DIRS);
      for (const ent of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('.') || ent.name.startsWith('_') || skip.has(ent.name)) continue;
        let m = '';
        try { m = String(fs.statSync(path.join(this.root, ent.name)).mtimeMs); } catch (e) { m = '?'; }
        parts.push(ent.name + ':' + m);
      }
      return parts.join('|');
    } catch (e) { return ''; }
  }

  // 日志树指纹（异步版）：语义与 _logTreeFingerprint 完全一致，供异步路径使用。
  // ⚠ 启动路径必须用这个：工作目录在机械盘时，系统重启后首次同步访问该盘可冻结主进程上百秒
  //   （窗口、托盘全都出不来）；异步版只让出等待、不阻塞。
  async _logTreeFingerprintAsync(root = this.root) {
    try {
      const parts = [];
      const st = await fs.promises.stat(root);
      parts.push(String(st.mtimeMs));
      const skip = new Set(EXCLUDED_TOP_DIRS);
      let ents = [];
      try { ents = await fs.promises.readdir(root, { withFileTypes: true }); } catch (e) { ents = []; }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('.') || ent.name.startsWith('_') || skip.has(ent.name)) continue;
        let m = '';
        try { m = String((await fs.promises.stat(path.join(root, ent.name))).mtimeMs); } catch (e) { m = '?'; }
        parts.push(ent.name + ':' + m);
      }
      return parts.join('|');
    } catch (e) { return ''; }
  }

  // 文件所属日期分支：取相对根目录各路径段中「最近的 4 位 MMdd 目录」，否则返回空串
  _dateBranchOf(full) {
    const rel = path.relative(this.root, full).split(path.sep);
    let d = '';
    for (const seg of rel) if (/^\d{4}$/.test(seg)) d = seg;
    return d;
  }

  // 文件所属项目：取相对根目录的第一段目录名
  _projectOf(p) {
    try { return path.relative(this.root, path.resolve(String(p))).split(path.sep)[0]; }
    catch (e) { return ''; }
  }

  // ⚠ 键分隔符禁用 \u0000：SQLite 的 TEXT 在 NUL 处截断，会把所有文件指的纹键
  //   压成同一个「根目录」字符串（既互相覆盖、又读不回来），导致指纹缓存全量失效。
  //   改用 \n —— Windows 路径非法字符，路径中不可能出现，语义等价且可安全持久化。
  _scanKey(full) { return this.root + '\n' + full; }

  _hashFor(full, mtimeMs, size) {
    this._loadScanCache();
    const key = this._scanKey(full);
    const cached = this._scanCache.get(key);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.hash;
    const h = contentHash(full);
    this._scanCache.set(key, { mtimeMs, size, hash: h });
    this._scanDirty = true;
    this._scanDirtyKeys.add(key);
    return h;
  }

  // 一次性收集根目录下所有项目的配置 TXT（每项目仅递归扫描一次）：结果按「目录树指纹」持久化复用。
  // 指纹 = 各一级项目目录的 mtimeMs 摘要：目录增删子项即变化；指纹未变则跳过全部遍历与读文件。
  _collectAllTxt(force) {
    // **缓存优先（默认行为）**：内存 → 持久化缓存直接用，并排入空闲队列做后台校验；
    // 仅「缓存缺失」或 force（用户主动刷新）才真扫。
    if (!force) {
      const cached = (this._txtTree && this._txtTreeRoot === this.root) ? this._txtTree : this._cachedTxtTree();
      if (cached) { this._enqueueScanVerify(); return cached; }
    }
    const fp = this._logTreeFingerprint();   // 只有真要扫时才算指纹
    this._loadScanCache();
    const out = [];
    const active = new Set();
    const stopped = false;   // 同步版不中断（保留同名变量，与异步版共用落盘逻辑）
    if (fs.existsSync(this.root) && fs.statSync(this.root).isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(this.root); } catch (e) { entries = []; }
      for (const name of entries) {
        if (name.startsWith('.') || name.startsWith('_')) continue;
        if (EXCLUDED_TOP_DIRS.has(name)) continue;
        const pdir = path.join(this.root, name);
        if (!fs.existsSync(pdir) || !fs.statSync(pdir).isDirectory()) continue;
        const files = walkFiles(pdir);
        for (const full of files) {
          if (!path.basename(full).toLowerCase().endsWith('.txt')) continue;
          if (LOG_NAME_RE.test(path.basename(full))) continue;
          if (BACKUP_NAME_RE.test(path.basename(full))) continue;
          let st;
          try { st = fs.statSync(full); } catch (e) { continue; }
          const mtimeMs = st.mtimeMs, size = st.size;
          const hash = this._hashFor(full, mtimeMs, size);
          active.add(this._scanKey(full));
          const rel = path.relative(pdir, path.dirname(full));
          const parts = rel === '' ? [] : rel.split(path.sep);
          out.push({ pdir, name: path.basename(full, path.extname(full)), full, parts, mtimeMs, size, hash });
        }
      }
    }
    this._txtTree = out;
    this._txtTreeRoot = this.root;
    this._txtTreeSeq = (this._txtTreeSeq || 0) + 1;   // 作废扫描期间在跑的异步全量结果
    if (this._scanDirty) {
      const prefix = this.root + '\n';
      for (const k of [...this._scanCache.keys()]) {
        if (k.startsWith(prefix) && !active.has(k)) { this._scanCache.delete(k); this._scanRemovedKeys.add(k); }
      }
      this._scanDirty = false;
      this._saveScanCache();
    }
    if (!stopped) this._saveTxtTree(out, fp);   // ★ 被中断则不写缓存（避免残缺结果覆盖完整数据）
    return out;
  }

  // 配置 TXT 树缓存原文（items + 指纹）：只读库、零 stat。启动快速路径与指纹校验都用它。
  _txtTreeCacheRaw() {
    if (!this._useDbCache()) return null;
    try {
      const raw = this._cacheStore.getKv('txt_tree:' + this.root);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.items)) return null;
      return { items: data.items, fp: String(data.fp || '') };
    } catch (e) { return null; }
  }

  // 把「配置树 / 日志索引」的后台校验排入空闲队列（后台检测 + 自愈）。
  // ⚠ 必须**无条件重建**，不能只靠指纹判变：指纹只看「根 + 一级目录 mtime」，而外部新增/删除
  //   几乎都发生在「项目\月\日」这类**子目录**里 —— 子目录变化不改变父目录 mtime，指纹发现不了。
  _enqueueScanVerify(force) {
    const forceFull = force === true;
    let lastFull = 0;
    try { if (this._useDbCache()) lastFull = Number(this._cacheStore.getKv('scan_full_at:' + this.root) || 0) || 0; } catch (e) { lastFull = 0; }
    // 入队前节流：内存缓存与持久缓存都已命中、且距上次全扫不足间隔 → 直接返回，避免空闲队列反复入全盘重扫。
    // 开机首次（!lastFull）、间隔已过、缓存缺失或显式 force 仍照常入队。
    if (!forceFull && lastFull && (Date.now() - lastFull) < SCAN_FULL_MIN_INTERVAL_MS) {
      const txtHit = (this._txtTree && this._txtTreeRoot === this.root && Array.isArray(this._txtTree))
        || !!this._txtTreeCacheRaw();
      let logHit = !!(this._logCache && this._logCacheRoot === this.root && Array.isArray(this._logCache.files));
      if (!logHit && this._useDbCache()) {
        try {
          const raw = this._cacheStore.getKv('log_index:' + this.root);
          if (raw) {
            const d = JSON.parse(raw);
            logHit = !!(Array.isArray(d) || (d && Array.isArray(d.files)));
          }
        } catch (e) {}
      }
      if (txtHit && logHit) return false;
    }
    return this._verifyEnqueue('scanverify', this.root, async () => {
      // 频率控制：距上次全量重扫不足间隔就跳过（显式 force 不受限）
      let fullAt = lastFull;
      if (!forceFull) {
        try { if (this._useDbCache()) fullAt = Number(this._cacheStore.getKv('scan_full_at:' + this.root) || 0) || 0; } catch (e) { fullAt = lastFull; }
        if (fullAt && (Date.now() - fullAt) < SCAN_FULL_MIN_INTERVAL_MS) return;
      }
      // 让路/中断：**只在有任务运行/排队时**中断（执行层）——前台活动只影响"何时开始"（队列调度层的 _idleKick），不该让已经开始的重扫半途而废。
      const shouldStop = () => {
        try { return !!(this.hasRunningTask() || this.hasQueuedTask()); } catch (e) { return false; }
      };
      const _t = Date.now();
      let rebuilt = false;
      // 收走送站中断留下的 `.deleting` 临时件（独立于重扫成败，失败了也不影响重扫判定）
      try { await this._sweepDeletingResidue(); } catch (e) {}
      try {
        // 按 truncated 判定成败，不完整不记时间
        try { await this._collectAllTxtAsync({ force: true, shouldStop }); rebuilt = this._txtTreeTruncated !== true; } catch (e) { rebuilt = false; }
        if (rebuilt) {
          try { await this._collectLogFilesAsync({ force: true, shouldStop }); rebuilt = this._logTruncated !== true; } catch (e) { rebuilt = false; }
        }
      } catch (e) { /* 重建失败不记时间，留待下次空闲重试 */ }
      if (!rebuilt) return;                                          // 被中断/不完整：不记时间，下次继续补
      try { if (this._useDbCache()) this._cacheStore.setKv('scan_full_at:' + this.root, String(Date.now())); } catch (e) {}
      this._projectsCache = null;
      this._replicaLogCache = null;   // 复刻日志清单同步重算
      try { this._emitTasks(); } catch (e) {}
      this._notifyTreeChanged();   // 后台重建完成 → 前端重拉列表（外部改动/自愈的最终可见结果）
      try {
        if (this._lg) this._lg('MOD', 'scan.verify',
          '空闲期已重建配置/日志索引（无条件重扫，不依赖目录树指纹）· ' + (Date.now() - _t) + 'ms',
          { ms: Date.now() - _t });
      } catch (e) {}
    });
  }

  // 配置 TXT 树持久化（cache_kv，键 txt_tree:<root>）：存 { fp, items }
  // fp 为"上次扫描时目录长什么样"的记录，仅供排查；读取不做指纹比对
  // （指纹粒度与写入粒度不匹配，比对反而会命中旧值）——校验统一交给 _enqueueScanVerify。

  _saveTxtTree(items, fp) {
    if (!this._useDbCache()) return;
    try {
      this._cacheStore.setKv('txt_tree:' + this.root, JSON.stringify({ fp: fp || '', items: items || [] }));
    } catch (e) {}
  }

  // ── 启动期只读缓存（「直接用缓存里的内容渲染前端，不要动 磁盘，
  //    哪怕 磁盘里的内容全没了，也是之后再自愈/重新检测的事」）──
  // 缓存命中 → 立即返回；**缓存没有 → 返回 null，由调用方按空列表渲染**，绝不回退到扫描。
  _cachedTxtTree() {
    if (this._txtTree && this._txtTreeRoot === this.root) return this._txtTree;
    const raw = this._txtTreeCacheRaw();
    if (raw) {
      this._txtTree = raw.items;
      this._txtTreeRoot = this.root;
      this._enqueueScanVerify();
      return raw.items;
    }
    return null;
  }

  _cachedLogFiles() {
    if (this._logCache && this._logCacheRoot === this.root) return this._logCache;
    this._loadLogCache();
    if (this._logCache && this._logCacheRoot === this.root && this._logCache.files && this._logCache.files.length) {
      this._enqueueScanVerify();
      return this._logCache;
    }
    return null;
  }

  // 缓存缺失（首次运行 / 新机器 / 缓存被清）→ 后台重建（扫描在空闲队列里做，不阻塞渲染）
  _enqueueScanRebuild() {
    this._verifyEnqueue('scanrebuild', this.root, async () => {
      try {
        try { await this._collectAllTxtAsync({ force: true }); } catch (e) {}
        try { await this._collectLogFilesAsync({ force: true }); } catch (e) {}
      } catch (e) { /* 失败留待下次空闲重试 */ }
      this._projectsCache = null;
      try { this._emitTasks(); } catch (e) {}
      this._notifyTreeChanged();   // 通知前端重拉项目/配置列表（否则界面继续吃旧列表）
      try {
        if (this._lg) this._lg('ADD', 'scan.rebuild', '配置树/日志索引缺失 → 已后台重建并刷新界面', { root: this.root });
      } catch (e) {}
    });
  }

  // 配置树/日志索引发生实质变化后通知前端重拉列表（main 注入 onVersionsChanged → versions_changed）
  _notifyTreeChanged() {
    try { if (typeof this.onVersionsChanged === 'function') this.onVersionsChanged(); } catch (e) {}
  }

  // 扫描缓存是否新鲜（异步版，启动专用）：判定缓存是否可直接用。
  async isScanCacheFreshAsync() {
    const timing = { db: 0, fp: 0, kv: 0, total: 0 };
    const _all = process.hrtime.bigint();
    const _ms = (t0) => Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
    // 判定结果落进 _lastFreshTiming.reason：缓存命中（hit:idx / hit:tree）或未命中的具体分支。
    // 未命中时把关键量（fp 长度、缓存 fp、kv 长度）一并带上，便于一次冷启动就定位到根因。
    let reason = '';
    try {
      if (!this.root) { reason = 'no-root'; return false; }
      let t0 = process.hrtime.bigint();
      const useDb = this._useDbCache();
      timing.db = _ms(t0);
      if (!useDb) { reason = 'no-db'; return false; }
      // **不算指纹（默认行为）**：指纹要 stat 根 + 各一级目录，冷态机械盘上开销明显。
      // 有持久化缓存即视为新鲜 → 主窗口直接显示、扫描小窗不弹；真正的校验交给空闲队列
      // （_enqueueScanVerify：无条件重扫 + 频率控制 + 前台让路），发现变化再重建并刷新界面（自愈）。
      t0 = process.hrtime.bigint();
      const rawIdx = this._cacheStore.getKv('log_index:' + this.root);
      const rawTree = this._cacheStore.getKv('txt_tree:' + this.root);
      timing.kv = _ms(t0);
      timing.idxLen = rawIdx ? rawIdx.length : 0;
      timing.treeLen = rawTree ? rawTree.length : 0;
      if (rawIdx || rawTree) { this._enqueueScanVerify(); reason = 'hit:cache'; return true; }
      reason = 'no-cache';
      return false;
    } catch (e) {
      reason = 'throw:' + ((e && e.message) || e);
      return false;
    } finally {
      timing.total = _ms(_all);
      timing.reason = reason;
      this._lastFreshTiming = timing;
    }
  }

  // 是否已有完整的项目列表结果（供 main 判断「唤起时是否还需要扫描」）
  get hasProjectsCache() { return !!this._projectsCache; }

  // ── 异步扫描路径（启动专用）──
  // 与同步版同语义，但全程用 fs.promises + 分片让位，不阻塞主进程事件循环。
  // 缓存未命中（首次启动 / 目录结构变化）时走这里，窗口可先显示、扫描期间 UI 不卡。
  async _collectAllTxtAsync(opts) {
    const force = !!(opts && opts.force);
    const root = this.root;
    const rootGen = this._rootGen || 0;
    const rootStale = () => root !== this.root || (this._rootGen || 0) !== rootGen;
    // **缓存优先（默认行为）**：内存 → 持久化缓存直接用，并排入空闲队列做后台校验；
    // 仅「缓存缺失」或 force（用户主动刷新配置）才真扫 —— 启动与运行同一条路。
    if (!force) {
      const cached = (this._txtTree && this._txtTreeRoot === this.root) ? this._txtTree : this._cachedTxtTree();
      if (cached) { this._enqueueScanVerify(); return cached; }
    }
    // 只有真要扫时才计算指纹（读取路径不算 —— 那是"启动期零 IO"的前提）：指纹随扫描结果一起落库，仅作为"上次扫描时目录长什么样"的记录。
    const fp = await this._logTreeFingerprintAsync(root);
    if (rootStale()) return [];
    this._loadScanCache();
    const out = [];
    const active = new Set();
    const onTick = (opts && opts.onTick) || null;
    const userStop = (opts && opts.shouldStop) || null;
    const shouldStop = () => rootStale() || !!(userStop && userStop());
    const seq0 = this._txtTreeSeq || 0;   // 扫描期间若有定向更新，本次结果作废
    let stopped = false;   // 被中断（用户操作/任务抢占）→ 本次结果不覆盖内存、不落盘
    let rootOk = false;
    try { const st = await fs.promises.stat(root); rootOk = st.isDirectory(); } catch (e) { rootOk = false; }
    if (rootOk) {
      let entries = [];
      try { entries = await fs.promises.readdir(root); } catch (e) { entries = []; }
      for (const name of entries) {
        if (shouldStop()) { stopped = true; break; }
        if (name.startsWith('.') || name.startsWith('_')) continue;
        if (EXCLUDED_TOP_DIRS.has(name)) continue;
        const pdir = path.join(root, name);
        let isDir = false;
        try { isDir = (await fs.promises.stat(pdir)).isDirectory(); } catch (e) { isDir = false; }
        if (!isDir) continue;
        const files = await walkFilesAsync(pdir, { onTick, shouldStop, onTruncated: () => { stopped = true; } });
        for (const full of files) {
          if (rootStale()) { stopped = true; break; }
          if (!path.basename(full).toLowerCase().endsWith('.txt')) continue;
          if (LOG_NAME_RE.test(path.basename(full))) continue;
          if (BACKUP_NAME_RE.test(path.basename(full))) continue;
          let st2;
          try { st2 = await fs.promises.stat(full); } catch (e) { continue; }
          if (rootStale()) { stopped = true; break; }
          const mtimeMs = st2.mtimeMs, size = st2.size;
          const hash = await this._hashForAsync(full, mtimeMs, size);
          if (rootStale()) { stopped = true; break; }
          active.add(this._scanKey(full));
          const rel = path.relative(pdir, path.dirname(full));
          const parts = rel === '' ? [] : rel.split(path.sep);
          out.push({ pdir, name: path.basename(full, path.extname(full)), full, parts, mtimeMs, size, hash });
        }
        if (stopped) break;
      }
    }
    // 扫描期间切换了工作根：旧根结果不写入内存或持久缓存
    if (rootStale()) return out;
    // 被中断或有定向更新时不覆盖内存树
    const staleSeq = stopped || (this._txtTreeSeq || 0) !== seq0;
    if (!staleSeq) {
      this._txtTree = out;
      this._txtTreeRoot = root;
      this._txtTreeSeq = seq0 + 1;
    }
    this._txtTreeTruncated = stopped;
    if (this._scanDirty) {
      const prefix = root + '\n';
      for (const k of [...this._scanCache.keys()]) {
        if (k.startsWith(prefix) && !active.has(k)) { this._scanCache.delete(k); this._scanRemovedKeys.add(k); }
      }
      this._scanDirty = false;
      this._saveScanCache();
    }
    if (!stopped) this._saveTxtTree(out, fp);   // ★ 被中断则不写缓存（避免残缺结果覆盖完整数据）
    return out;
  }

  // 异步指纹：命中 (mtime,size) 直接复用；未命中才读文件内容算 hash，并周期性让位
  async _hashForAsync(full, mtimeMs, size) {
    const root = this.root;
    this._loadScanCache();
    const key = this._scanKey(full);
    const cached = this._scanCache.get(key);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.hash;
    let h = null;
    try { h = crypto.createHash('md5').update(await fs.promises.readFile(full)).digest('hex'); } catch (e) { h = null; }
    if (root !== this.root) return h;
    this._scanCache.set(key, { mtimeMs, size, hash: h });
    this._scanDirty = true;
    this._scanDirtyKeys.add(key);
    return h;
  }

  // 异步版 listProjects：缓存命中时与同步版等价；未命中走异步扫描，不阻塞主进程。
  // 返回值与 listProjects 完全一致（供 IPC / HTTP 路由替换）。
  // 前台活动打点：渲染/读取等前台请求会让空闲队列让路（照预检测的「行内优先、后台让路」）
  _touchForeground() { this._lastForegroundAt = Date.now(); }

  async listProjectsAsync(force = false, opts) {
    // 缓存读不打前台时间戳
    if (force) {
      this._emitScan('clear');
      // force = 用户主动「刷新配置」：读取端天然绕过缓存（force 透传给收集器），此处只做必要清场。
      // 只清内存缓存、**持久化缓存保留**：异步扫描期间旧数据仍可兜底（扫描完成后覆盖写回；
      // 即使扫描中断也不会把列表清空）。
      this._invalidateCaches(false);
      this._rebuildClipIndexAsync();
      try { setImmediate(() => { this._emitScan('mark'); this._warmWatermarkCache(); }); } catch (e) {}
    }
    if (!force && this._projectsCache) return this._projectsCache;
    // 并发合并：启动预热、托盘唤起、前端 IPC / HTTP 首次加载几乎同时调用，不合并则同一份扫描并发跑多遍（各自遍历工作目录 + 读文件），冷态下代价成倍放大。
    if (!force && this._projectsInflight) return this._projectsInflight;
    const seq = this._projectsSeq || 0;
    // ⚠ force 必须**透传给收集器**：否则它们会「指纹未变 → 命中持久化缓存」，刷新等于什么都没做（新增配置位于日期子目录，只改变子目录 mtime，一级目录指纹发现不了）。
    const copts = force ? Object.assign({}, opts, { force: true }) : opts;
    const run = (async () => {
      this._emitScan('walk');
      await this._collectLogFilesAsync(copts);
      this._emitScan('log');
      await this._collectAllTxtAsync(copts);
      this._emitScan('list');
      const data = this._buildProjectsData();
      if (seq === (this._projectsSeq || 0)) this._projectsCache = data;   // 期间被 force 刷新过则丢弃本次结果
      return data;
    })();
    if (!force) {
      this._projectsInflight = run;
      const clear = () => { if (this._projectsInflight === run) this._projectsInflight = null; };
      run.then(clear, clear);
    }
    return run;
  }

  // 异步版日志收集：**缓存优先（默认）**；缓存缺失或 force 才异步遍历
  async _collectLogFilesAsync(opts) {
    const forceA = !!(opts && opts.force);
    const root = this.root;
    const rootGen = this._rootGen || 0;
    const rootStale = () => root !== this.root || (this._rootGen || 0) !== rootGen;
    if (!forceA) {
      const cached = (this._logCache && this._logCacheRoot === this.root) ? this._logCache : this._cachedLogFiles();
      if (cached && cached.files && cached.files.length) { this._enqueueScanVerify(); return cached; }
    }
    const files = [];
    let rootOk = false;
    let stopped = false;
    try { rootOk = (await fs.promises.stat(root)).isDirectory(); } catch (e) { rootOk = false; }
    if (rootOk) {
      const skip = new Set(EXCLUDED_TOP_DIRS);
      const userStop = opts && opts.shouldStop;
      const walkOpts = Object.assign({}, opts, {
        shouldStop: () => rootStale() || (typeof userStop === 'function' && !!userStop()),
        onTruncated: () => { stopped = true; },
      });
      const all = await walkFilesAsync(root, walkOpts);
      for (const full of all) {
        const base = path.basename(full);
        if (!base.toLowerCase().endsWith('.txt')) continue;
        if (!LOG_NAME_RE.test(base)) continue;
        const config = this._configNameFromLog(full);
        if (!config) continue;
        const rel = path.relative(root, full).split(path.sep);
        if (skip.has(rel[0])) continue;
        files.push({ project: rel[0], name: base, path: full, date: this._dateBranchOf(full), config });
      }
    }
    // 扫描期间切换了工作根：旧根结果不写入内存或持久缓存
    if (rootStale()) return (this._logCache && this._logCacheRoot === this.root) ? this._logCache : { files: [], fp: '' };
    // 被中断 → 残缺清单不覆盖内存、不落盘
    this._logTruncated = stopped;
    if (!stopped) {
      const fp = await this._logTreeFingerprintAsync(root);
      if (rootStale()) return (this._logCache && this._logCacheRoot === this.root) ? this._logCache : { files: [], fp: '' };
      this._logCache = { files, fp };
      this._logCacheRoot = root;
      this._saveLogCache(root, this._logCache);
    }
    return this._logCache;
  }

  // 扫描/重建环节状态上报：phase ∈ clear/walk/log/clip/mark/list/done，前端按阶段映射中文提示
  _emitScan(phase, done, total) {
    if (typeof this.onScanProgress !== 'function') return;
    try { this.onScanProgress({ phase: String(phase || ''), done: done || 0, total: total || 0 }); } catch (e) {}
  }

  listProjects(force = false) {
    if (force) {
      this._emitScan('clear');
      // 同 listProjectsAsync：force 由读取端绕过缓存，此处只清内存缓存、保留持久化兜底
      this._invalidateCaches(false);
      // 重建成片索引：后台分批重建（解析日志+写大缓存），不阻塞本次列表返回；搜索仍走按目录惰性命中
      this._rebuildClipIndexAsync();
      // 刷新配置时预填充水印缓存：缺失项目归属补算，已有条目不动（后台，不阻塞本次列表返回）
      try { setImmediate(() => { this._emitScan('mark'); this._warmWatermarkCache(); }); } catch (e) {}
    }
    if (!force && this._projectsCache) {
      return this._projectsCache;
    }
    this._emitScan('walk');
    this._collectLogFiles(force); // 刷新配置时一并收集日志 txt 缓存（force 透传：真扫）
    this._emitScan('log');
    const data = this._buildProjectsData(force);
    this._emitScan('list');
    this._projectsCache = data;
    return data;
  }

  // ── 项目登记表：软件内新建、但还没有任何 TXT 配置的项目 ──
  // 项目列表按扫描到的 TXT 反推（见 _buildProjectsData），新建项目在放素材前扫不到，故登记进 cache_kv：
  // 键 = proj_reg:<kind>:<工作根>（batch / mask 是两套工作根，分开存）；只登记名字，路径按当前根现拼。
  _projRegKey(root, kind) { return root ? ('proj_reg:' + (kind || 'batch') + ':' + root) : ''; }
  _loadProjReg(root, kind) {
    const k = this._projRegKey(root, kind);
    if (!k) return [];
    if (!this._projRegMem) this._projRegMem = {};
    if (!this._useDbCache()) return this._projRegMem[k] || [];
    try {
      const raw = this._cacheStore.getKv(k);
      const o = raw ? JSON.parse(raw) : null;
      return (o && Array.isArray(o.names)) ? o.names.map(String).filter(Boolean) : (this._projRegMem[k] || []);
    } catch (e) { return this._projRegMem[k] || []; }
  }
  _saveProjReg(root, kind, names) {
    const uniq = Array.from(new Set((names || []).map((x) => String(x || '').trim()).filter(Boolean)));
    const k = this._projRegKey(root, kind);
    if (!k) return;
    if (!this._projRegMem) this._projRegMem = {};
    this._projRegMem[k] = uniq;                 // 内存兜底：库缓存不可用时本会话内仍生效
    if (!this._useDbCache()) return;
    try { this._cacheStore.setKv(k, JSON.stringify({ names: uniq })); } catch (e) {}
  }
  _addProjReg(root, kind, name) {
    const n = String(name || '').trim();
    if (!n) return;
    const cur = this._loadProjReg(root, kind);
    if (!cur.includes(n)) { cur.push(n); this._saveProjReg(root, kind, cur); }
  }
  _removeProjReg(root, kind, name) {
    const n = String(name || '').trim();
    if (!n) return;
    const cur = this._loadProjReg(root, kind);
    if (cur.includes(n)) this._saveProjReg(root, kind, cur.filter((x) => x !== n));
  }
  // 核验登记项（批量侧）：目录仍在 → 保留登记（并回报其中「扫描结果里没有的」= 待合并的新建项目）；目录已消失 → 就地摘除（自愈）。
  _survivingProjReg(scannedNames) {
    const reg = this._loadProjReg(this.root, 'batch');
    if (!reg.length) return [];
    const scanned = scannedNames || new Set();
    const alive = [], keep = [];
    for (const n of reg) {
      let ok = false;
      try { ok = fs.existsSync(path.join(this.root, n)); } catch (e) { ok = false; }
      if (ok) { keep.push(n); if (!scanned.has(n)) alive.push(n); }
    }
    if (keep.length !== reg.length) this._saveProjReg(this.root, 'batch', keep);
    return alive;
  }

  _buildProjectsData(force) {
    // 未配置工作路径：项目列表为空（连"复刻"虚拟项目也不显示），交给前端引导态
    if (!this.root) return [];
    const all = this._collectAllTxt(force);
    const byProject = new Map();
    for (const t of all) {
      if (!byProject.has(t.pdir)) byProject.set(t.pdir, []);
      byProject.get(t.pdir).push(t);
    }
    const dupNames = this._dupNames();
    const projects = [];
    for (const [pdir, txs] of byProject) {
      const names = [...new Set(txs.map((t) => t.name))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const txts = [];
      for (const name of names) {
        const versions = this._buildVersionsFromList(name, txs);
        const latest = versions.length ? versions[0].label : '';
        // 最新版本无素材路径 → 空白配置（侧栏置顶排序依据）；带水印/排除仍视为空白
        let empty = false;
        if (versions.length) {
          try {
            // peek：列表渲染只需知道"是否空配置"，缓存未命中时**不读文件**（渲染路径不该有磁盘读）
            const cfg = this.readConfig(versions[0].path, { peek: true });
            // ⚠ 只有**命中缓存**的 peek 才可信：未命中时 readConfig 返回乐观结构（带 `_peek`），
            //   此时"读不出素材路径"只代表**这份配置还没被读过**，不代表它是空白配置。
            //   不区分会把「还没读过」误判成「空白配置」（前端空白配置恒置顶 → 刷新后置顶、再刷新才回位）。
            if (cfg && !cfg._peek) {
              empty = !(cfg.folders || []).some((f) => String(f && typeof f === 'object' ? f.path : f).trim() !== '');
            }
          } catch (e) {}
        }
        txts.push({ name, latest, count: versions.length, dup: dupNames.has(name), empty });
      }
      let mtime = 0;
      // 项目 mtime：用缓存里各 TXT 的 mtime 聚合（前端只拿它做排序，语义足够），
      // **不 stat 项目目录** —— 列表渲染路径保持零磁盘访问，与是否"启动期"无关。
      for (const t of txs) mtime = Math.max(mtime, Number(t.mtimeMs) || 0);
      projects.push({ name: path.basename(pdir), mtime, txts });
    }
    projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    // 合并「软件内新建、尚无 TXT」的项目（项目登记表）：扫描结果里已有的同名项跳过，其余作为空项目加入 —— 用户从软件新建后立刻可见（登记表方法见上方说明）
    const _scannedNames = new Set(projects.map((p) => p.name));
    for (const nm of this._survivingProjReg(_scannedNames)) {
      projects.push({ name: nm, mtime: 0, txts: [], isEmptyProject: true });
    }
    projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    // 追加“复刻”虚拟项目：其下两个配置名对应两种复刻模式，仅含日志无配置
    projects.push(this._buildReplicaProject());
    return projects;
  }

  _buildReplicaProject() {
    const txts = REPLICA_MODES.map((mode) => {
      const files = this._replicaLogFiles(mode);
      const latest = files.length ? path.basename(files[files.length - 1]).slice(0, 4) : '';
      return { name: mode, latest, count: files.length, dup: false, replica: true };
    });
    return { name: REPLICA_PROJECT, mtime: 0, txts, replica: true };
  }

  _dupNames() {
    const counter = new Map();
    const seenByProject = new Map();
    for (const t of this._collectAllTxt()) {
      if (!seenByProject.has(t.pdir)) seenByProject.set(t.pdir, new Set());
      seenByProject.get(t.pdir).add(t.name);
    }
    for (const names of seenByProject.values()) {
      for (const n of names) counter.set(n, (counter.get(n) || 0) + 1);
    }
    return new Set([...counter.entries()].filter(([, c]) => c > 1).map(([n]) => n));
  }

  // 只重扫**一个项目目录**，就地替换内存树与持久化树里该项目的条目（运行期指纹自愈用）。
  // 配置与日志同一次扫完一起换
  _rescanProjectTxt(project) {
    const pdir = path.join(this.root, project);
    const pdirAbs = path.resolve(pdir);
    const rows = [];
    const logs = [];
    let files = [];
    try { if (fs.statSync(pdir).isDirectory()) files = walkFiles(pdir); } catch (e) { files = []; }
    for (const full of files) {
      const base = path.basename(full);
      if (!base.toLowerCase().endsWith('.txt')) continue;
      if (LOG_NAME_RE.test(base)) {
        const config = this._configNameFromLog(full);
        if (config) logs.push({ project, name: base, path: full, date: this._dateBranchOf(full), config });
        continue;
      }
      if (BACKUP_NAME_RE.test(base)) continue;
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      const rel = path.relative(pdir, path.dirname(full));
      const parts = rel === '' ? [] : rel.split(path.sep);
      rows.push({
        pdir, name: path.basename(full, path.extname(full)), full, parts,
        mtimeMs: st.mtimeMs, size: st.size, hash: this._hashFor(full, st.mtimeMs, st.size),
      });
    }
    // ⚠ 配置树未加载（_txtTree=null）时不得以单项目结果充当整树：整树只从内存或持久化缓存取基底，
    //   两者都取不到就保持 null，交由后续全量扫描重建（否则项目列表会只剩当前项目）
    let baseTree = null;
    if (Array.isArray(this._txtTree) && this._txtTreeRoot === this.root) {
      baseTree = this._txtTree;
    } else {
      const raw = this._txtTreeCacheRaw();
      if (raw && Array.isArray(raw.items)) baseTree = raw.items;
    }
    this._txtTree = baseTree ? baseTree.filter((t) => path.resolve(t.pdir) !== pdirAbs).concat(rows) : null;
    this._txtTreeRoot = this._txtTree ? this.root : null;
    this._txtTreeSeq = (this._txtTreeSeq || 0) + 1;   // 作废扫描期间在跑的异步全量结果
    this._projectsCache = null;
    if (this._txtTree) this._saveTxtTree(this._txtTree, '');   // 增量更新不带全量指纹
    // 日志索引同步替换该项目的条目（内存已加载时才动；未加载则交给下次真扫）
    if (this._logCache && this._logCacheRoot === this.root) {
      this._logCache.files = (this._logCache.files || []).filter((f) => f.project !== project).concat(logs);
      try { this._saveLogCache(); } catch (e) {}
    }
    // 该项目的版本列表结论全部作废（指纹一并清，交给调用方重新算）
    const pfx = this.root + '\u0000' + project + '\u0000';
    for (const k of [...this._versionsCache.keys()]) if (k.startsWith(pfx)) this._versionsCache.delete(k);
    for (const k of [...this._versionsFp.keys()]) if (k.startsWith(pfx)) this._versionsFp.delete(k);
    return rows;
  }

  // 异步定向重扫单个项目目录：与 _rescanProjectTxt 同语义，但全程 fs.promises + walkFilesAsync，
  // 供主进程 IPC 的异步版本读取路径调用（不阻塞事件循环）。
  async _rescanProjectTxtAsync(project) {
    const pdir = path.join(this.root, project);
    const pdirAbs = path.resolve(pdir);
    const rows = [];
    const logs = [];
    let files = [];
    try {
      await fs.promises.access(pdir);
      if ((await fs.promises.stat(pdir)).isDirectory()) files = await walkFilesAsync(pdir);
    } catch (e) { files = []; }
    for (const full of files) {
      const base = path.basename(full);
      if (!base.toLowerCase().endsWith('.txt')) continue;
      if (LOG_NAME_RE.test(base)) {
        const config = this._configNameFromLog(full);
        if (config) logs.push({ project, name: base, path: full, date: this._dateBranchOf(full), config });
        continue;
      }
      if (BACKUP_NAME_RE.test(base)) continue;
      let st;
      try { st = await fs.promises.stat(full); } catch (e) { continue; }
      const rel = path.relative(pdir, path.dirname(full));
      const parts = rel === '' ? [] : rel.split(path.sep);
      rows.push({
        pdir, name: path.basename(full, path.extname(full)), full, parts,
        mtimeMs: st.mtimeMs, size: st.size, hash: await this._hashForAsync(full, st.mtimeMs, st.size),
      });
    }
    let baseTree = null;
    if (Array.isArray(this._txtTree) && this._txtTreeRoot === this.root) {
      baseTree = this._txtTree;
    } else {
      const raw = this._txtTreeCacheRaw();
      if (raw && Array.isArray(raw.items)) baseTree = raw.items;
    }
    this._txtTree = baseTree ? baseTree.filter((t) => path.resolve(t.pdir) !== pdirAbs).concat(rows) : null;
    this._txtTreeRoot = this._txtTree ? this.root : null;
    this._txtTreeSeq = (this._txtTreeSeq || 0) + 1;
    this._projectsCache = null;
    if (this._txtTree) this._saveTxtTree(this._txtTree, '');
    if (this._logCache && this._logCacheRoot === this.root) {
      this._logCache.files = (this._logCache.files || []).filter((f) => f.project !== project).concat(logs);
      try { this._saveLogCache(); } catch (e) {}
    }
    const pfx = this.root + '\u0000' + project + '\u0000';
    for (const k of [...this._versionsCache.keys()]) if (k.startsWith(pfx)) this._versionsCache.delete(k);
    for (const k of [...this._versionsFp.keys()]) if (k.startsWith(pfx)) this._versionsFp.delete(k);
    return rows;
  }

  // 取单个项目的日志索引条目：内存 → 持久缓存库 → 仅定向扫该项目目录，绝不扫全工作根
  _projectLogEntries(project) {
    if (this._logCache && this._logCacheRoot === this.root) {
      return (this._logCache.files || []).filter((f) => f.project === project);
    }
    if (this._useDbCache()) {
      try {
        const raw = this._cacheStore.getKv('log_index:' + this.root);
        if (raw) {
          const d = JSON.parse(raw);
          const files = Array.isArray(d) ? d : ((d && Array.isArray(d.files)) ? d.files : []);
          return files.filter((f) => f.project === project);
        }
      } catch (e) {}
    }
    const out = [];
    const pdir = path.join(this.root, project);
    try {
      if (fs.statSync(pdir).isDirectory()) {
        for (const full of walkFiles(pdir)) {
          const base = path.basename(full);
          if (!base.toLowerCase().endsWith('.txt') || !LOG_NAME_RE.test(base)) continue;
          const config = this._configNameFromLog(full);
          if (!config) continue;
          out.push({ project, name: base, path: full, date: this._dateBranchOf(full), config });
        }
      }
    } catch (e) {}
    return out;
  }

  async _asyncExists(p) {
    try { await fs.promises.access(p); return true; } catch (e) { return false; }
  }

  // 从配置树缓存派生版本列表（零磁盘 IO）：项目列表页就用这条路径取版本，这里让 listVersions 在启动期也走同一条路。
  _versionsFromTreeCache(project, name) {
    const all = this._cachedTxtTree();
    if (!Array.isArray(all) || !all.length) return null;
    const pdir = path.join(this.root, project);
    const txs = all.filter((t) => t.pdir === pdir && t.name === name);
    if (!txs.length) return null;
    try { return this._buildVersionsFromList(name, txs); } catch (e) { return null; }
  }

  // ⚠ force 的语义（**这条是性能红线，别随手改成恒真**）：
  //   · 默认 false = 走日志索引缓存。**启动/渲染路径必须用它** ——
  //     恒真会让启动预热直接打出上千次素材盘 IO。
  listVersions(project, name, force) {
  // 缓存命中直接返回，指纹不符时同步失效重扫
    const fromCache = this._versionsFromTreeCache(project, name);
    // 每版本是否有可跳日志：非 force 用内存日志索引（零磁盘读）；
    // force 路径在下方定向重扫本项目后从内存/持久缓存取该项目的日志条目（绝不 _collectLogFiles(true) 全盘扫）
    let logs = (this._logCache && this._logCacheRoot === this.root) ? (this._logCache.files || []) : [];
    const pdir = path.join(this.root, project);
    const key = this.root + '\u0000' + project + '\u0000' + name;
    if (fromCache && !force) {
      // 读取即核对目录指纹：外部增删后当场自愈，不等后台周期
      const fp = this._versionFingerprint(pdir, name);
      if (this._versionsFp.get(key) === fp) {
        const alive = fromCache.filter((v) => { try { return fs.existsSync(v.path); } catch (e) { return false; } });
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
        // 回写本次算出的指纹：否则本进程后续查询每次都要重算指纹、重扫整棵项目目录
        this._versionsFp.set(key, fp);
        return alive;
      }
      // 指纹不符：只重扫这个项目并就地更新缓存，重新派生后直接返回
      this._rescanProjectTxt(project);
      // 重扫已把该项目的日志条目一起换掉，这里必须重取，不能沿用重扫前的 logs
      const freshLogs = (this._logCache && this._logCacheRoot === this.root) ? (this._logCache.files || []) : [];
      const fresh = this._versionsFromTreeCache(project, name);
      if (fresh) {
        const alive = fresh.filter((v) => { try { return fs.existsSync(v.path); } catch (e) { return false; } });
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, freshLogs); });
        this._versionsCache.set(key, alive);
        this._versionsFp.set(key, this._versionFingerprint(pdir, name));
        return alive;
      }
    }
    if (!fs.existsSync(pdir) || !fs.statSync(pdir).isDirectory()) return [];
    // force：只定向重扫本项目（其配置 TXT 与该项目日志同一次扫完并更新 _logCache），不扫全工作根
    if (force) {
      this._rescanProjectTxt(project);
      logs = this._projectLogEntries(project);
    }
    if (this._versionsCache.has(key)) {
      // 自动失效：目录级指纹核对——成片夹/日期目录 mtime 变化（新增成片、外部 * 被挪走等），说明缓存树过期，失效重扫一次让版本列表自愈（排队任务渐进 -1/-2 无需手动刷新）
      if (this._versionsFp.get(key) === this._versionFingerprint(pdir, name)) {
        // 防御：命中缓存仍校验磁盘存在性（指纹竞态等极端情况兜底），已删除/迁移的版本决不返回
        const cached = this._versionsCache.get(key);
        const alive = cached.filter((v) => { try { return fs.existsSync(v.path); } catch (e) { return false; } });
        // hasLog 按当前日志清单重算
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
        if (alive.length === cached.length) return alive;
        this._versionsCache.set(key, alive);
        return alive;
      }
      this._invalidateCaches();
    }
    const versions = this._buildVersions(pdir, name);
    // 安全网：磁盘已不存在的版本（删除/迁移）一律过滤，缓存不返回残留分支
    const alive = versions.filter((v) => { try { return fs.existsSync(v.path); } catch (e) { return false; } });
    // 每版本是否有可跳日志：配对锚点是「成片文件夹」，外部 * 配置一律不可跳
    alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
    this._versionsCache.set(key, alive);
    this._versionsFp.set(key, this._versionFingerprint(pdir, name));
    return alive;
  }

  // 异步版本：与 listVersions 同语义/同返回结构，但定向重扫用 walkFilesAsync、存在性检测用 fs.promises.access，
  // 供主进程 IPC 优先调用（点击配置刷新不再同步阻塞事件循环）。
  async listVersionsAsync(project, name, force) {
    const fromCache = this._versionsFromTreeCache(project, name);
    let logs = (this._logCache && this._logCacheRoot === this.root) ? (this._logCache.files || []) : [];
    const pdir = path.join(this.root, project);
    const key = this.root + '\u0000' + project + '\u0000' + name;
    const aliveOf = async (list) => {
      const out = [];
      for (const v of (list || [])) { if (await this._asyncExists(v.path)) out.push(v); }
      return out;
    };
    if (fromCache && !force) {
      const fp = this._versionFingerprint(pdir, name);
      if (this._versionsFp.get(key) === fp) {
        const alive = await aliveOf(fromCache);
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
        this._versionsFp.set(key, fp);
        return alive;
      }
      await this._rescanProjectTxtAsync(project);
      const freshLogs = (this._logCache && this._logCacheRoot === this.root) ? (this._logCache.files || []) : [];
      const fresh = this._versionsFromTreeCache(project, name);
      if (fresh) {
        const alive = await aliveOf(fresh);
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, freshLogs); });
        this._versionsCache.set(key, alive);
        this._versionsFp.set(key, this._versionFingerprint(pdir, name));
        return alive;
      }
    }
    if (!(await this._asyncExists(pdir)) || !(await fs.promises.stat(pdir)).isDirectory()) return [];
    if (force) {
      await this._rescanProjectTxtAsync(project);
      logs = this._projectLogEntries(project);
    }
    if (this._versionsCache.has(key)) {
      if (this._versionsFp.get(key) === this._versionFingerprint(pdir, name)) {
        const cached = this._versionsCache.get(key);
        const alive = await aliveOf(cached);
        alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
        if (alive.length === cached.length) return alive;
        this._versionsCache.set(key, alive);
        return alive;
      }
      this._invalidateCaches();
    }
    const versions = this._buildVersions(pdir, name);
    const alive = await aliveOf(versions);
    alive.forEach((v) => { v.hasLog = this._versionHasLog(v, project, name, logs); });
    this._versionsCache.set(key, alive);
    this._versionsFp.set(key, this._versionFingerprint(pdir, name));
    return alive;
  }

  // 该配置所有相关目录（成片夹→日期→月份→项目，逐级上溯）的 mtime 摘要，作为版本列表自愈指纹。
  // mtime 对子目录/文件增减敏感：新增成片夹、外部 * 被挪走都会体现在父目录 mtime 上
  _versionFingerprint(pdir, name) {
    const pdirAbs = path.resolve(pdir);
    const target = name.toLowerCase();
    const dirs = new Set();
    for (const t of this._collectAllTxt()) {
      if (path.resolve(t.pdir) !== pdirAbs || t.name.toLowerCase() !== target) continue;
      let d = path.resolve(path.dirname(t.full));
      dirs.add(d);
      while (true) {
        const up = path.dirname(d);
        dirs.add(up);
        if (up === d || path.resolve(up) === pdirAbs) break;
        d = up;
      }
    }
    const arr = [...dirs].sort();
    const sig = arr.map((d) => { try { return fs.statSync(d).mtimeMs; } catch (e) { return null; } });
    return arr.join('|') + '\u0000' + sig.join(',');
  }

  _versionHasLog(v, project, name, logs) {
    const d = String(v.label || '').slice(0, 4);
    if (!/^\d{4}$/.test(d)) return false;
    const match = (f) => f.project === project && f.config === name && f.date === d;
    // ★ 空壳日志不算「有日志」—— 与 _configHasEffectiveLog 保持同一口径（真有成片/片段条目才算有效）。
    //   hasLog 同时驱动前端「禁用覆盖当前配置」与后端「拒绝覆盖请求」两个决定；两处不一致会出现
    //   「按钮看起来禁用了、请求发出去却被放行」的错位。空日志没有配对价值（复刻读它同样是空）。
    // 外部 * 配置没有对应日志
    if (v.isExternal) return false;
    // 成片内：必须与配置位于同一成片文件夹的日志才能跳
    const cfgDir = path.dirname(path.resolve(v.path)).toLowerCase();
    return logs.some((f) => match(f) && path.dirname(path.resolve(f.path)).toLowerCase() === cfgDir && this._isLogEffective(f.path));
  }

  _buildVersions(projectDir, name) {
    const txs = this._collectAllTxt().filter((t) => t.pdir === projectDir);
    return this._buildVersionsFromList(name, txs);
  }

  _buildVersionsFromList(name, txs) {
    const target = name.toLowerCase();
    const sources = [];
    const copies = [];
    for (const t of txs) {
      if (t.name.toLowerCase() !== target) continue;
      if (isChengpianFile(t.parts)) copies.push({ full: t.full, parts: t.parts, hash: t.hash });
      else sources.push({ full: t.full, parts: t.parts, hash: t.hash });
    }
    const groups = new Map();
    // 顺序稳定化：
    // txs 可能来自「增量并入」（新条目追加在末尾）或「全量扫描」（目录遍历序），两者顺序不同，
    // 会让下面 dedupeByDir 的 -1/-2 编号互换 → 同一份配置在两次刷新间位置跳动。
    const byFull = (a, b) => String(a.full).localeCompare(String(b.full), 'zh-CN');
    sources.sort(byFull);
    copies.sort(byFull);
    for (const s of sources) {
      const label = relativeDateLabel(s.parts);
      if (!groups.has(label)) groups.set(label, { source: null, copies: [] });
      groups.get(label).source = s;
    }
    for (const c of copies) {
      const label = relativeDateLabel(c.parts);
      if (!groups.has(label)) groups.set(label, { source: null, copies: [] });
      groups.get(label).copies.push(c);
    }
    const versions = [];
    const labels = [...groups.keys()].sort((a, b) => compareDateSortKey(b, a));
    for (const label of labels) {
      const g = groups.get(label);
      // 同一日期分支下按「成片文件夹」去重（升序即旧→新）：多个夹全部序号化（最旧 <MMdd>-1，依次 -2…）；单个夹用无后缀 <MMdd>；夹外单独配置为 <MMdd>*（isExternal）。
      const chengpian = dedupeByDir(g.copies);
      // 外部 * 配置若与任一成片文件夹正本内容完全一致，则被正体覆盖、不显示（不一致时才同时显示）
      const outsideSrc = g.source;
      const outside = outsideSrc && !chengpian.some((c) => c.hash === outsideSrc.hash) ? [outsideSrc] : [];
      if (chengpian.length > 1) {
        chengpian.forEach((c, i) => versions.push({ label: `${label}-${i + 1}`, path: c.full, isExternal: false }));
      } else if (chengpian.length === 1) {
        versions.push({ label, path: chengpian[0].full, isExternal: false });
      }
      outside.forEach((s) => versions.push({ label: `${label}*`, path: s.full, isExternal: true }));
    }
    versions.forEach((v, i) => { v.is_latest = i === 0; });
    return versions;
  }

  // 清理重复外部星标配置：原位配置保持只读留存，不删除工作区原位文件
  cleanDuplicateStar(commit) {
    return { ok: true, pending: [], deleted: [] };
  }

  // 配置内容缓存：打开配置 = 一次主键查询 + 一次 stat 校验，内容直接取缓存（免读文件、免解析）；指纹不同才回退读文件并更新缓存。
  _configFromCacheRow(filePath, row) {
    const raw = row.raw || '';
    let parsed = {};
    try { parsed = JSON.parse(row.parsed || '{}') || {}; } catch (e) { parsed = {}; }
    return {
      path: filePath,
      raw,
      lines: raw.split(/\r?\n/),
      folders: parsed.folders || [],
      excludes: parsed.excludes || [],
      watermark: parsed.watermark || '',
      name: parsed.name || path.basename(filePath, path.extname(filePath)),
      _cached: true,
    };
  }

  // 纯解析（无 IO）：从原文得出 folders / excludes / watermark / name
  _parseConfigText(filePath, text) {
    const lines = String(text || '').split(/\r?\n/);
    const folders = [];
    const excludes = [];
    let watermark = '';
    for (const ln of lines) {
      const s = ln.trim();
      if (!s) continue;
      if (s.startsWith('=')) folders.push({ path: stripQuotes(s.slice(1)), nonround: true });
      else if (s.startsWith('-')) excludes.push(stripQuotes(s.slice(1)));
      else folders.push({ path: stripQuotes(s), nonround: false });
    }
    if (folders.length) {
      const last = folders[folders.length - 1];
      if (last.path.toLowerCase().endsWith('.png') && !last.nonround) watermark = stripQuotes(folders.pop().path);
    }
    return { folders, excludes, watermark, name: path.basename(filePath, path.extname(filePath)) };
  }

  _configFingerprint(filePath) {
    try { const st = fs.statSync(filePath); return String(st.mtimeMs) + ':' + String(st.size); } catch (e) { return ''; }
  }

  _putConfigCache(filePath, text, parsed) {
    const store = this._useDbCache() ? this._cacheStore : null;
    if (!store || typeof store.txtPut !== 'function') return;
    try { store.txtPut(filePath, this._configFingerprint(filePath), text, JSON.stringify(parsed), Date.now()); } catch (e) {}
  }

  readConfig(filePath, opts) {
    this._touchForeground();
    filePath = path.resolve(filePath);
    const peek = !!(opts && opts.peek);
    const store = this._useDbCache() ? this._cacheStore : null;
    const row = (store && typeof store.txtGet === 'function') ? store.txtGet(filePath) : null;
    if (row && row.parsed) {
      // peek（项目列表渲染：只想知道"这份配置是不是空的"）：直接信缓存、**不做 stat** ——
      // 列表渲染路径必须零磁盘访问。免 IO 的依据是**调用方语义**，不是"是否启动期"。
      if (peek) return this._configFromCacheRow(filePath, row);
      // 正常打开配置：缓存 + 一次 stat 校验（指纹一致即免读整份文件、免解析）
      const fp = this._configFingerprint(filePath);
      if (fp && fp === row.fp) return this._configFromCacheRow(filePath, row);
    }
    // peek 且无缓存：给乐观结构（非空），**不读文件** —— 同上，渲染路径不该有磁盘 IO
    if (peek) {
      return { path: filePath, raw: '', lines: [], folders: [{ path: '', nonround: false }], excludes: [], watermark: '', name: path.basename(filePath, path.extname(filePath)), _peek: true };
    }
    const text = readText(filePath);
    const parsed = this._parseConfigText(filePath, text);
    // 文件不存在（stat 失败）时**不落缓存**：否则会把"不存在"缓存成空内容，掩盖之后新建的同名配置
    if (this._configFingerprint(filePath)) this._putConfigCache(filePath, text, parsed);
    return Object.assign({ path: filePath }, parsed, { raw: text, lines: text.split(/\r?\n/) });
  }

  _rewriteText(folders, excludes, watermark) {
    const out = [];
    for (const f of folders) {
      const isDict = f && typeof f === 'object';
      const p = (isDict ? f.path : f).trim();
      if (!p) continue;
      const nonround = isDict ? !!f.nonround : false;
      out.push(nonround ? '=' + p : p);
    }
    for (const e of excludes) { const s = e.trim(); if (s) out.push('-' + s); }
    if (watermark && watermark.trim()) { out.push(''); out.push(watermark.trim()); }
    return out.join('\r\n') + '\r\n';
  }

  // 判断一份日志是否为「有效日志」（真有条目，而非 0 字节或仅有表头的空壳）。
  // 复刻与配对依赖它；空壳日志无复刻价值，不应阻挡改名或覆盖。
  _isLogEffective(logPath) {
    try {
      if (!logPath || !fs.existsSync(logPath)) return false;
      if (fs.statSync(logPath).size === 0) return false;
      const entries = this._parseLog(logPath);
      if (!Array.isArray(entries) || entries.length === 0) return false;
      return entries.some((e) => Boolean((e.video && String(e.video).trim()) || (Array.isArray(e.clips) && e.clips.length > 0)));
    } catch (e) {
      return false;
    }
  }

  // 查找与给定配置物理配对的日志清单（同项目 + 同配置名 + 同成片目录）。
  // ⚠ 外部配置（*，isExternal）绝无对应成片日志，同目录约束绝不可跳过。
  _pairedLogsOfConfig(abs, project, baseName, dir) {
    try {
      this._collectLogFiles(true);
      const logs = (this._collectLogFiles().files) || [];
      const v = (this.listVersions(project, baseName) || [])
        .find((x) => x && x.path && path.resolve(x.path).toLowerCase() === path.resolve(abs).toLowerCase());
      if (v && v.isExternal) return [];
      const targetDir = path.resolve(dir).toLowerCase();
      const matched = logs.filter((f) => f.project === project
        && String(f.config || '').trim() === baseName
        && path.dirname(path.resolve(f.path)).toLowerCase() === targetDir);
      // 同时兜底直扫 targetDir 避免缓存未扫到的物理同目录日志 txt
      const seen = new Set(matched.map((m) => path.resolve(m.path).toLowerCase()));
      try {
        if (fs.existsSync(dir)) {
          for (const ent of fs.readdirSync(dir)) {
            if (!ent.toLowerCase().endsWith('.txt') || !LOG_NAME_RE.test(ent)) continue;
            const full = path.join(dir, ent);
            const fullNorm = path.resolve(full).toLowerCase();
            if (seen.has(fullNorm)) continue;
            const cfg = this._configNameFromLog(full);
            // 严格全等判定：只有解析出的配置名与 baseName 完全一致才配对，杜绝前缀碰撞
            if (cfg === baseName) {
              seen.add(fullNorm);
              matched.push({ project, name: ent, path: full, config: cfg });
            }
          }
        }
      } catch (eDir) {}
      return matched;
    } catch (e) {
      return [];
    }
  }

  // 「该配置是否已有**有效**日志」—— 配置与日志强联动判定的唯一入口（覆盖保存守门）。
  // ⚠ 必须真扫：结论用于拒绝或连带，只能依据磁盘真相；
  // ⚠ 只有真包含成片/片段条目的日志才算有效（空壳日志不算）。
  _configHasEffectiveLog(abs, project, baseName, dir) {
    try {
      const pairing = this._pairedLogsOfConfig(abs, project, baseName, dir);
      return pairing.some((f) => this._isLogEffective(f.path));
    } catch (e) { return false; }
  }

  // 就地改名**当前这一个**配置文件：不做「配置级改名」（不波及其它日期分支的历史版本，只改用户指定的这个文件）。
  // 若配对有日志，连带改名日志以保持配对关系；若日志改名失败则回滚配置改名。
  _renameConfigFile(filePath, newName) {
    const abs = path.resolve(filePath);
    const ext = path.extname(abs) || '.txt';
    const oldBase = path.basename(abs, ext);
    const bad = this._validProjectName(newName);
    if (bad) return { ok: false, error: bad };
    const dir = path.dirname(abs);
    const dest = path.join(dir, newName + ext);
    try {
      if (fs.existsSync(dest) && dest.toLowerCase() !== abs.toLowerCase()) {
        return { ok: false, error: '该目录下已有同名配置：' + newName };
      }
    } catch (e) {}

    // 任务占用保护：非终态任务把它记在 env.REPLICA_TXT 上（续跑也直接读这个路径）——改名会让任务读不到配置，故有引用即拒绝，让用户等任务结束后再改。
    const busyStates = ['running', 'queued', 'paused', 'interrupted', 'stopped'];
    const busy = [...((this.tasks && this.tasks.values) ? this.tasks.values() : [])]
      .filter((t) => t && busyStates.indexOf(t.status) >= 0);
    for (const t of busy) {
      const p = t.env && t.env.REPLICA_TXT;
      if (p && path.resolve(String(p)).toLowerCase() === abs.toLowerCase()) {
        return { ok: false, error: '该配置正被任务「' + (t.title || '') + '」使用，请等任务结束后再改名' };
      }
    }

    // 查找配对日志（同成片目录内的关联日志）：连带改名以保持配对关系
    const project = this._projectOf(abs);
    const pairedLogs = this._pairedLogsOfConfig(abs, project, oldBase, dir);
    const logRenamePlans = [];
    for (const pl of pairedLogs) {
      const logBase = path.basename(pl.path);
      const parsed = this._parseLogFilename(logBase);
      // 严格判定：解析出的配置名必须完全等于 oldBase，禁止 split/join 全局子串替换
      if (!parsed || parsed.config !== oldBase) continue;
      const newLogName = parsed.prefix + newName + parsed.suffix;
      if (newLogName !== logBase) {
        const newLogPath = path.join(path.dirname(pl.path), newLogName);
        if (fs.existsSync(newLogPath) && newLogPath.toLowerCase() !== pl.path.toLowerCase()) {
          return { ok: false, error: '目标日志文件已存在：' + newLogName };
        }
        logRenamePlans.push({ from: pl.path, to: newLogPath });
      }
    }

    const renameFileSafe = (from, to) => {
      const caseOnly = from.toLowerCase() === to.toLowerCase() && from !== to;
      if (caseOnly) {
        const tmp = path.join(path.dirname(from), '.vl-rename-' + Date.now() + '-' + Math.random().toString(36).slice(2) + path.extname(from));
        fs.renameSync(from, tmp);
        try { fs.renameSync(tmp, to); } catch (e) { try { fs.renameSync(tmp, from); } catch (e2) {} throw e; }
      } else {
        fs.renameSync(from, to);
      }
    };

    try {
      renameFileSafe(abs, dest);
    } catch (e) { return { ok: false, error: '改名失败：' + ((e && e.message) || e) }; }

    // 执行配对日志重命名；若失败则回滚已改名日志及配置文件
    const doneLogs = [];
    if (logRenamePlans.length > 0) {
      try {
        for (const plan of logRenamePlans) {
          renameFileSafe(plan.from, plan.to);
          doneLogs.push(plan);
        }
      } catch (err) {
        for (const done of doneLogs) {
          try { renameFileSafe(done.to, done.from); } catch (eRoll) {}
        }
        try { renameFileSafe(dest, abs); } catch (eRoll) {}
        return { ok: false, error: '日志改名失败，已回滚配置改名：' + ((err && err.message) || err) };
      }
      try { this._collectLogFiles(true); } catch (e) {}
    }

    return { ok: true, path: dest, renamedLogs: doneLogs.map((p) => p.to) };
  }

  renameConfig(filePath, newName) {
    return this._renameConfigFile(filePath, newName);
  }

  saveConfig(filePath, folders, excludes, watermark, newName) {
    filePath = path.resolve(filePath);
    const ext = path.extname(filePath) || '.txt';
    const oldBase = path.basename(filePath, ext);
    // 配置名改了就地改名（可选）：名字规范化与「保存为当日配置」一致（允许用户带 .txt 输入）
    const want = String(newName == null ? '' : newName).trim().replace(/\.txt$/i, '').trim();
    let target = filePath;
    let renamed = false;
    if (want && want !== oldBase) {
      const rn = this._renameConfigFile(filePath, want);
      if (!rn || !rn.ok) return rn || { ok: false, error: '改名失败' };
      target = rn.path; renamed = true;
    } else {
      // ★ 强联动保护（最后一道防线）：**已有有效日志的配置，禁止就地覆盖**。
      //   配置名嵌在日志名里，两者是一对一的「任务正本 + 运行记录」；就地覆盖会让配置内容与该日志脱钩，
      //   复刻按旧日志结构生成、产出会不符合「复刻」定义，且不留痕迹。正确出口是「保存为当日配置」。
      const project = this._projectOf(target);
      const dir = path.dirname(target);
      if (this._configHasEffectiveLog(target, project, oldBase, dir)) {
        return { ok: false, error: '该配置已有对应日志，不能覆盖（复刻按「日志的结构 + 本配置的素材池」生成，覆盖会让两者脱钩）。请改用「保存为当日配置」' };
      }
    }
    const text = this._rewriteText(folders, excludes, watermark);
    fs.writeFileSync(target, text, 'utf-8');
    this._putConfigCache(target, text, this._parseConfigText(target, text));   // 保存即更新内容缓存（下次打开零 IO）
    // 传入路径 → 就地并入配置树，列表/版本立刻可见（无需重扫）；改名时把旧路径一并传入，旧条目并入失败会触发配置树整体作废（比手工摘条目更稳）
    if (renamed) this._markConfigModified(target, filePath);
    else this._markConfigModified(target);
    if (renamed) {
      // 内容缓存以路径为键：旧路径那行必须删（否则残留一份"旧名"的解析结果）
      try {
        const store = this._useDbCache() ? this._cacheStore : null;
        if (store && typeof store.txtDelete === 'function') store.txtDelete(filePath);
      } catch (e) {}
    }
    return { ok: true, path: target, name: path.basename(target, ext), renamed };
  }

  saveConfigToday(project, name, configName, folders, excludes, watermark) {
    const pdir = path.join(this.root, project);
    const now = new Date();
    const monthDir = String(now.getMonth() + 1) + '月';
    const dayDir = String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
    const targetDir = path.join(pdir, monthDir, dayDir);
    fs.mkdirSync(targetDir, { recursive: true });
    let finalName = (configName || name || 'config').trim();
    if (!finalName.toLowerCase().endsWith('.txt')) finalName += '.txt';
    const filePath = path.join(targetDir, finalName);
    const text = this._rewriteText(folders, excludes, watermark);
    fs.writeFileSync(filePath, text, 'utf-8');
    this._putConfigCache(filePath, text, this._parseConfigText(filePath, text));
    this._markConfigModified(filePath);
    // 新配置写进了新日期目录，界面上的日期分支就是旧的 —— 必须广播，否则左侧仍停在改动前的那个分支，用户要手动切过去才看得见刚保存的配置。
    try { this._notifyTreeChanged(); } catch (e2) {}
    return { ok: true, path: filePath };
  }

  // 新增空白配置：今日目录下创建无素材路径的 TXT（与保存为当日配置同目录规则）；项目启用主流水印时自动一并写上新配置的水印行
  newEmptyConfig(project) {
    try {
      if (!this.root || !project) return { ok: false, error: '未指定项目' };
      const pdir = path.resolve(path.join(this.root, project));
      if (!fs.existsSync(pdir) || !fs.statSync(pdir).isDirectory()) return { ok: false, error: '项目目录不存在：' + pdir };
      const now = new Date();
      const monthDir = String(now.getMonth() + 1) + '月';
      const dayDir = String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
      const targetDir = path.join(pdir, monthDir, dayDir);
      fs.mkdirSync(targetDir, { recursive: true });
      // 默认文件名唯一：新建配置.txt → 新建配置 (1).txt → …
      let name = '新建配置';
      for (let i = 1; fs.existsSync(path.join(targetDir, name + '.txt')); i++) { name = '新建配置 (' + i + ')'; }
      const filePath = path.join(targetDir, name + '.txt');
      const wm = this.getProjectWatermark(project);
      const watermark = (wm && wm.ok && wm.enabled && wm.main) ? wm.main : '';
      const text = this._rewriteText([], [], watermark);
      fs.writeFileSync(filePath, text, 'utf-8');
      this._putConfigCache(filePath, text, this._parseConfigText(filePath, text));
      this._markConfigModified(filePath);
      // 同上：新建配置会产生新的日期分支，界面要立刻看到
      try { this._notifyTreeChanged(); } catch (e2) {}
      return { ok: true, path: filePath, name, watermark };
    } catch (e) { return { ok: false, error: String(e) }; }
  }

  // 移除日期分支（配置/日志 TXT）：
  // scope=txt 仅删当前文件；both 删除所在目录下全部 TXT（双模式配置+日志，成片保留）；folder 删除整个日期文件夹（含成片）
  // 删除后若目录为空则逐级向上清理空目录（以工作根为边界）
  removeBranch(filePath, scope) {
    try {
      if (!this.root) return { ok: false, error: '未配置工作路径' };
      filePath = path.resolve(filePath);
      const root = path.resolve(this.root);
      if (filePath !== root && !filePath.startsWith(root + path.sep)) return { ok: false, error: '目标不在工作路径内' };
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return { ok: false, error: '文件不存在：' + filePath };
      const dir = path.dirname(filePath);
      const mode = scope === 'folder' ? 'folder' : (scope === 'both' ? 'both' : 'txt');
      // 外部 * 配置：位于成片文件夹之外（路径不含「成片」段），其「成片」不在本分支目录内，
      // 整体删除会连累同目录下其它任务的产物 → 拒绝 folder 整体删除，仅允许 txt/both
      const inChengpian = String(filePath).split(/[\\/]/).some((p) => p.endsWith('成片'));
      if (mode === 'folder' && !inChengpian) return { ok: false, error: '该配置不在成片文件夹内（外部配置），不能整体删除；请选「仅移除该配置」' };
      if (mode === 'folder') {
        if (dir.length <= root.length) return { ok: false, error: '不允许删除工作根目录' };
        // 用户主动移除：整文件夹（配置 + 成片）一律 soft 级，可还原
        if (!this._recycleFile(dir, '用户移除整个成片文件夹：' + path.basename(dir))) return { ok: false, error: '移入回收站失败' };
      } else {
        if (mode === 'both') {
          let entries = [];
          try { entries = fs.readdirSync(dir); } catch (e) {}
          for (const ent of entries) {
            const full = path.join(dir, String(ent));
            let st;
            try { st = fs.statSync(full); } catch (e) { continue; }
            if (st.isFile() && String(ent).toLowerCase().endsWith('.txt')) this._recycleFile(full, '用户移除配置与日志：' + String(ent));
          }
        } else {
          if (!filePath.toLowerCase().endsWith('.txt')) return { ok: false, error: '仅支持移除 TXT 分支' };
          this._recycleFile(filePath, '用户移除单个配置：' + path.basename(filePath));
        }
      }
      // 逐级向上删除空目录：任一目录非空即停止；到工作根为止，不会越界
      let cur = mode === 'folder' ? path.dirname(dir) : dir;
      while (cur.length > root.length && cur !== root) {
        let entries = [];
        try { entries = fs.readdirSync(cur); } catch (e) { break; }
        if (entries.length) break;
        try { fs.rmdirSync(cur); } catch (e) { break; }
        cur = path.dirname(cur);
      }
      // ★ 删除 TXT 后必须刷新**日志索引缓存**：配置与日志同属一批被索引的 TXT，删掉任何一个都会让 log_index 过期。
      //   而 _collectLogFiles() 默认吃缓存（内存 → 持久化），持久化指纹只覆盖「一级项目目录」mtime，
      //   删子目录里的文件它察觉不到 → 此处就地真扫一次，把缓存刷成磁盘真相。
      try { this._collectLogFiles(true); } catch (e) {}
      this._markConfigModified();
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e) }; }
  }

  // 判断给定分支的所在目录是否存在「另一模式」的 TXT（配置↔日志；如 * 外部配置无对应日志）
  branchOtherTxt(filePath) {
    try {
      const dir = path.dirname(path.resolve(String(filePath || '')));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: true, hasOther: false };
      const currentIsLog = LOG_NAME_RE.test(path.basename(filePath));
      let txts = [];
      try {
        txts = fs.readdirSync(dir).filter((n) => String(n).toLowerCase().endsWith('.txt'))
          .filter((n) => { let st; try { st = fs.statSync(path.join(dir, n)); } catch (e) { return false; } return st.isFile(); });
      } catch (e) {}
      const logs = txts.filter((n) => LOG_NAME_RE.test(n));
      const confs = txts.filter((n) => !LOG_NAME_RE.test(n));
      const hasOther = currentIsLog ? confs.length > 0 : logs.length > 0;
      return { ok: true, hasOther };
    } catch (e) { return { ok: false, error: String(e), hasOther: false }; }
  }

  // ── 数据缓存持久层（<storageDir>\cache.db）──
  // 唯一持久层：Ticks 以 TEXT 精确承载（INTEGER 列读 Int64 会抛 RangeError）、
  // 支持增量写与 backend↔引擎跨进程并发（WAL）。

  // 作用域位掩码：与 engines/base/cache.js 的 SCOPES 同源（惰性取用，避免构造期依赖引擎目录）；取不到时用等价内联值兜底，行为不随加载失败而改变。
  get _scopes() {
    if (!this._scopesCache) {
      try { this._scopesCache = require(path.join(this.enginesDir, 'base', 'cache.js')).SCOPES; }
      catch (e) { this._scopesCache = { batch: 1, replica: 2, mask: 4 }; }
    }
    return this._scopesCache;
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
