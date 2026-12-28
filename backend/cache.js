// Video Lab 后端领域模块：SQLite 存储开关、回收站删除、视频探测缓存、GC 与预检测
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
  // 选择数据缓存后端（进程内只判定一次）
  _useDbCache() {
    if (this._cacheBackendMode) return this._cacheBackendMode === 'db';
    const dbPath = this.cacheDbPath;
    if (!dbPath) { this._cacheBackendMode = 'mem'; return false; }
    let store = null;
    try {
      const CacheStore = require(path.join(this.enginesDir, 'base', 'cache.js'));
      store = new CacheStore(dbPath, { root: this.root });
      store.open();
    } catch (e) { store = null; }
    this._cacheStore = store;
    this._cacheBackendMode = store ? 'db' : 'mem';
    if (!store) console.error('[cache] 缓存库不可用，本次会话退化为纯内存（出片不受影响）');
    // 注入文本内容缓存后端：此后所有 readText（配置/日志/索引）命中即零文件读取。
    // 与 readConfig 共用 txt_content 表：写回时**保留已有的解析结果**（指纹一致才保留），互不破坏。
    if (store) {
      setTextCacheBackend({
        get: (p, fp) => {
          const row = store.txtGet(p);
          return (row && row.fp === fp && row.raw) ? row.raw : null;
        },
        put: (p, fp, text) => {
          const prev = store.txtGet(p);
          const parsed = (prev && prev.fp === fp) ? (prev.parsed || '') : '';
          store.txtPut(p, fp, text, parsed, Date.now());
        },
      });
    }
    return !!store;
  }

  // 设置库（<storageDir>\settings.db）：批量 / 遮罩等项目设置的持久层，不可用时同样退化纯内存
  _useSettings() {
    if (this._settingsMode) return this._settingsMode === 'db';
    const dbPath = this.settingsDbPath;
    if (!dbPath) { this._settingsMode = 'mem'; return false; }
    let store = null;
    try {
      const SettingsStore = require(path.join(this.enginesDir, 'base', 'settings.js'));
      store = new SettingsStore(dbPath);
      store.open();
    } catch (e) { store = null; }
    this._settingsStore = store;
    this._settingsMode = store ? 'db' : 'mem';
    if (!store) console.error('[settings] 设置库不可用，本次会话退化为纯内存（出片不受影响）');
    return !!store;
  }

  // ── 删除总入口（集中式：分级 + 统一降级落点 + 统一日志）─────────────
  // 两级语义：
  //   hard —— 直接删。用于程序自产、可完全再生的中间产物与缓存（0 字节日志、.tmp、死快照、旧缓存 JSON…）。
  //   soft —— 送系统回收站。用于用户资产与不可再生内容（配置 TXT、成片 mp4、原始视频备份）。
  // 删除动作一律经这三个方法，调用处只声明级别与对象，不再各写各的：
  //   _hardDelete(p, why)   直接删
  //   _recycleFile(p, why)  送回收站（可还原）
  //   _deleteMany(ps, lv)   批量
  // 送站分两步：① 同步改名成 `<名>.<时间戳>.deleting` 摘除原路径（调用方需要立刻空出该路径）；
  // ② 异步送站。临时名带 .deleting 后缀 —— 命名即归属程序，不会与用户自己的 .bak 备份混淆；
  // ① 与 ② 之间进程被杀留下的这类文件，由启动清理按后缀自动收走（见 _sweepDeletingResidue）。

  // 送站失败的降级落点：数据目录下的暂存区（不留用户工作目录）
  _recycleFailDir() {
    const d = this.storageDir ? path.join(this.storageDir, 'recycle-failed') : '';
    if (d) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} }
    return d;
  }

  // 直接删（hard 级）
  _hardDelete(p) {
    if (!p) return false;
    try {
      if (fs.lstatSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true });
      else fs.unlinkSync(p);
      return true;
    } catch (e) { return false; }
  }

  // 送回收站（soft 级）。why 只进日志，供事后追溯删的是什么东西。
  _recycleFile(p, why) {
    if (!p || !fs.existsSync(p)) return false;
    let target = p;
    try {
      const staged = p + '.' + Date.now() + '.deleting';
      fs.renameSync(p, staged);
      target = staged;
    } catch (e) { /* 改名失败：直接送站 */ }
    try {
      const { shell } = require('electron');
      if (shell && typeof shell.trashItem === 'function') {
        shell.trashItem(target).catch(() => { this._stashRecycleFailed(target, why); });
        return true;
      }
    } catch (e) {}
    this._stashRecycleFailed(target, why);
    return true;
  }

  // 送站失败：把临时件移出用户目录，进数据目录暂存区并记日志
  _stashRecycleFailed(staged, why) {
    if (!staged || !fs.existsSync(staged)) return false;
    const dir = this._recycleFailDir();
    if (!dir) return false;
    const dest = path.join(dir, path.basename(staged));
    try {
      fs.renameSync(staged, dest);
    } catch (e) {
      try { fs.copyFileSync(staged, dest); fs.unlinkSync(staged); }   // 跨卷：复制后删除
      catch (e2) { return false; }
    }
    try {
      this._lg('DEL', 'recycle.failed',
        '移入回收站失败，已暂存到数据目录 · ' + String(why || path.basename(dest)).slice(0, 80),
        { to: dest });
    } catch (e) {}
    return true;
  }

  // 批量：level ∈ 'hard' | 'soft'
  _deleteMany(paths, level, why) {
    const hard = level === 'hard';
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    let n = 0;
    for (const p of list) {
      if (hard ? this._hardDelete(p) : this._recycleFile(p, why)) n++;
    }
    return n;
  }

  // 扫工作根 + 数据根的 `.deleting` 临时件并清空。递归下探到配置所在层级即止（工作根结构是 根\项目\月\日\）。
  async _sweepDeletingResidue() {
    let n = 0;
    const seen = new Set();
    const DEL_RE = /\.deleting$/;
    const walk = async (dir, depth) => {
      let names = [];
      try { names = await fs.promises.readdir(dir); } catch (e) { return; }
      for (const nm of names) {
        const p = path.join(dir, nm);
        if (DEL_RE.test(nm)) { if (this._hardDelete(p) && !seen.has(p)) { n++; seen.add(p); } continue; }
        if (depth <= 0) continue;
        // 不进成片目录（那里本来就可能是用户产物区），也不进明显的缓存子目录
        if (nm.endsWith('成片') || nm === 'preview' || nm === 'txt-snap') continue;
        let isDir = false;
        try { isDir = (await fs.promises.stat(p)).isDirectory(); } catch (e) { continue; }
        if (!isDir) continue;
        await walk(p, depth - 1);
      }
    };
    for (const r of [String(this.root || ''), String(this.storageDir || '')]) {
      if (r) await walk(r, 3);
    }
    // 暂存区里的降级件：本次启动再送一次回收站；送不掉就留在数据目录（不污染用户工作目录）
    const failDir = this._recycleFailDir();
    if (failDir) {
      let ns = [];
      try { ns = await fs.promises.readdir(failDir); } catch (e) { ns = []; }
      for (const nm of ns) this._recycleFile(path.join(failDir, nm), '暂存区重试送站');
    }
    return n;
  }

  // 标记缓存变更：记录具体键，据此做增量写（避免每次全量 upsert）
  _markVideoCacheDirty(vPath) {
    this._videoCacheDirty = true;
    if (vPath) this._videoCacheDirtyKeys.add(String(vPath));
  }

  _markVideoCacheRemoved(vPath) {
    this._videoCacheDirty = true;
    const k = String(vPath);
    this._videoCacheDirtyKeys.delete(k);
    this._videoCacheRemovedKeys.add(k);
  }

  _loadVideoCache() {
    if (this._videoCache !== null) return this._videoCache;
    let cache = {};
    if (this._useDbCache()) {
      // 默认作用域：批量 + 复刻。遮罩素材必须由调用方显式声明掩码才会被读到。
      try { cache = this._cacheStore.loadVideoMap({ scopesMask: this._scopes.batch | this._scopes.replica }); }
      catch (e) { cache = {}; }
    }
    // 库不可用时不落盘：探测结果仅在本会话内复用（重新打开应用后重探一次）
    this._videoCache = cache;
    this._videoCacheDirty = false;
    this._videoCacheDirtyKeys.clear();
    this._videoCacheRemovedKeys.clear();
    return cache;
  }

  // 文件写入时间 → 与 PowerShell 一致的 100ns ticks（自 0001-01-01）。
  // 必须用 bigint(mtimeNs) 精确换算：浮点 mtimeMs*10000 会超过 double 精确整数范围(2^53)丢低位精度，
  // 导致与脚本 Get-Item LastWriteTimeUtc.Ticks 比对永远不等，缓存全部失效重测
  _mtimeToTicks(videoPath) {
    try {
      const st = fs.statSync(videoPath, { bigint: true });
      return (st.mtimeNs / 100n) + 621355968000000000n;
    } catch (e) { return 0n; }
  }
  // 缓存命中/写入统一用字符串承载 ticks：JSON number 无法表达 19 位整数，会再次丢精度；
  // 脚本侧 PowerShell 的 string -eq long 会自动转换比较，仍能正确命中
  _ticksToStr(v) { return String(v == null ? '' : v); }

  // 文件指纹：mtime（Ticks）+ 字节大小。
  // ⚠ 只比 mtime 不足以判断"素材是否被替换"：Windows CopyFile / 解压 / 同步工具都会保留源文件修改时间，
  //   覆盖同名素材后时间戳可能分毫不变；size 与 mtime 一起比（一次 statSync 同时取到，内容变过大小几乎必变）。
  _fileFingerprint(p) {
    try {
      const st = fs.statSync(p, { bigint: true });
      return { ticks: String((st.mtimeNs / 100n) + 621355968000000000n), size: Number(st.size) || 0 };
    } catch (e) { return null; }
  }
  // 缓存条目是否仍与当前文件一致（size 缺失或为 0 的旧条目退化为只比 mtime）
  _fingerprintMatches(fp, ticks, size) {
    if (!fp) return false;
    if (this._ticksToStr(ticks) !== fp.ticks) return false;
    const sz = Number(size) || 0;
    return sz === 0 || sz === fp.size;
  }

  // ffprobe 异步探测（并发限流使用，不阻塞主线程）
  _probeVideoAsync(videoPath) {
    return new Promise((resolve) => {
      const { execFile } = require('child_process');
      // 与主进程统一口径：必须走 _resolveFfmpegBin（唯一来源 = 自愈目录）。
      // ⚠ 不要用裸名 `ffprobe` 依赖系统 PATH —— 与主进程判定不一致，且 PATH 缺失时会直接失败。
      const ffprobe = this._resolveFfmpegBin().ffprobePath;
      if (!ffprobe) return resolve({ valid: false, duration: 0, width: 0, height: 0 });
      execFile(
        ffprobe,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
        { encoding: 'utf8', timeout: 60000, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve({ valid: false, duration: 0, width: 0, height: 0 });
          const lines = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          if (lines.length >= 3) {
            const width = parseInt(lines[0], 10);
            const height = parseInt(lines[1], 10);
            const duration = parseFloat(lines[2]);
            const valid = width === 1080 && height === 1920 && isFinite(duration) && duration > 0;
            return resolve({ valid, duration: isFinite(duration) ? duration : 0, width, height });
          }
          resolve({ valid: false, duration: 0, width: 0, height: 0 });
        }
      );
    });
  }

  // 并发限流执行器：同一时刻最多并发 limit 个，全部完成后按输入顺序返回结果数组。
  _runWithLimit(items, worker, limit) {
    return new Promise((resolve) => {
      const n = items.length;
      if (n === 0) return resolve([]);
      const limitN = Math.max(1, limit | 0);
      const results = new Array(n);
      let i = 0, running = 0, done = 0;
      const pump = () => {
        while (running < limitN && i < n) {
          const idx = i++;
          running++;
          Promise.resolve()
            .then(() => worker(items[idx], idx))
            .catch(() => undefined)
            .then((v) => { results[idx] = v; })
            .then(() => {
              running--; done++;
              if (done === n) resolve(results);
              else pump();
            });
        }
      };
      pump();
    });
  }

  // 读取缓存视频信息：命中且指纹（mtime + 大小）未变则复用，否则返回 null（交由并发探测）
  _fetchCachedVideoInfo(videoPath) {
    const fp = this._fileFingerprint(videoPath);
    if (!fp) return null;
    const hit = this._videoInfoCache.get(videoPath);
    if (hit) {
      // 内存条目不带指纹，必须回缓存核对后才能复用 —— 否则同名覆盖后一直返回旧结论
      const c0 = this._loadVideoCache()[videoPath];
      if (this._fingerprintMatches(fp, c0 && c0.LastWriteTime, c0 && c0.FileSize)) return hit;
      this._videoInfoCache.delete(videoPath);
    }
    const cache = this._loadVideoCache();
    const cached = cache[videoPath];
    if (this._fingerprintMatches(fp, cached && cached.LastWriteTime, cached && cached.FileSize)) {
      const info = { valid: !!cached.Valid, duration: Number(cached.Duration) || 0, width: cached.Width || 0, height: cached.Height || 0 };
      this._videoInfoCache.set(videoPath, info);
      return info;
    }
    if (cached) { delete cache[videoPath]; this._markVideoCacheRemoved(videoPath); } // 指纹变化，丢弃旧缓存交由重新探测
    return null;
  }

  // 按作用域读取探测结果：指纹未变才命中；命中写入内存缓存键（含作用域，避免与其它模式串用）
  _fetchScopedVideoInfo(videoPath, scope) {
    const key = scope + '\u0000' + videoPath;
    const fp = this._fileFingerprint(videoPath);
    if (!fp) return null;
    const hit = this._videoInfoCache.get(key);
    if (hit) {
      // 同 _fetchCachedVideoInfo：内存条目不带指纹，须回库核对后才能复用
      let r0 = null;
      try { r0 = this._useDbCache() ? this._cacheStore.getVideo(videoPath, { scopesMask: scope }) : null; } catch (e) { r0 = null; }
      if (this._fingerprintMatches(fp, r0 && r0.last_write, r0 && r0.file_size)) return hit;
      this._videoInfoCache.delete(key);
    }
    if (!this._useDbCache()) return null;
    let row = null;
    try { row = this._cacheStore.getVideo(videoPath, { scopesMask: scope }); } catch (e) { return null; }
    if (!this._fingerprintMatches(fp, row && row.last_write, row && row.file_size)) return null;
    const info = {
      valid: !!row.valid, duration: Number(row.duration) || 0,
      width: Number(row.width) || 0, height: Number(row.height) || 0,
    };
    this._videoInfoCache.set(key, info);
    return info;
  }

  // 按作用域写入探测结果：scopes 按位或累加，不覆盖其它模式已有的来源标记
  _saveScopedVideoInfo(videoPath, info, scope) {
    if (!this._useDbCache()) return false;
    try {
      this._cacheStore.upsertVideo(videoPath, {
        lastWrite: this._ticksToStr(this._mtimeToTicks(videoPath)),
        duration: info.duration, width: info.width, height: info.height,
        valid: info.valid, scopes: scope, fileSize: this._fileSize(videoPath),
      });
      this._videoInfoCache.set(scope + '\u0000' + videoPath, {
        valid: !!info.valid, duration: Number(info.duration) || 0,
        width: Number(info.width) || 0, height: Number(info.height) || 0,
      });
      return true;
    } catch (e) { return false; }
  }

  // 文件字节大小（计数认领的多命中消歧依据；取不到记 0，不影响其它逻辑）
  _fileSize(p) {
    try { return Number(fs.statSync(p).size) || 0; } catch (e) { return 0; }
  }

  // 遮罩素材信息：先按「遮罩作用域」查缓存，命中直接用时长；未命中才 ffprobe 并写回缓存。遮罩列表会被反复打开，接缓存后不必每次启动 ffprobe 全量探测。
  async _maskMediaInfo(videoPath) {
    const cached = this._fetchScopedVideoInfo(videoPath, this._scopes.mask);
    if (cached) return cached;
    const info = await this._probeVideoAsync(videoPath);
    this._saveScopedVideoInfo(videoPath, info, this._scopes.mask);
    return info;
  }

  // 计数认领：缓存未命中的路径（本轮新素材）先尝试从既有条目继承使用计数。
  // 素材改名 / 移位后不会被当作全新素材重新计数；与任务引擎共用持久层的同一实现，
  // 保证「刷新预检测」与「跑任务」两条路径行为一致。
  _claimUsageForPaths(paths, scopesMask) {
    if (!paths || !paths.length || !this._useDbCache()) return 0;
    const store = this._cacheStore;
    const mask = Number(scopesMask) || (this._scopes.batch | this._scopes.replica);
    let n = 0;
    for (const p of paths) {
      try {
        const r = store.claimUsage(p, this._ticksToStr(this._mtimeToTicks(p)), {
          fileSize: this._fileSize(p), scopesMask: mask, scopes: mask,
        });
        if (r && r.adopted && Number(r.usageCount) > 0) n++;
      } catch (e) { /* 单条认领失败不影响预检测 */ }
    }
    return n;
  }

  // 并发探测缺失缓存的视频并写回缓存；返回 path -> info 映射；onProbe(done) 可选：每完成一个视频（含缓存命中）回报累计计数
  async _resolveVideoInfos(videoPaths, onProbe) {
    const result = new Map();
    const needProbe = [];
    let doneCount = 0;
    const tick = () => { doneCount++; if (onProbe) { try { onProbe(doneCount); } catch (e) {} } };
    for (const p of videoPaths) {
      const c = this._fetchCachedVideoInfo(p);
      if (c) { result.set(p, c); tick(); }
      else needProbe.push(p);
    }
    const claimed = this._claimUsageForPaths(needProbe); // 新路径先认领既有条目的使用计数
    if (claimed > 0) console.log('[video_cache] 已识别 ' + claimed + ' 个素材的既有使用计数（路径变化）');
    const infos = await this._runWithLimit(needProbe, (p) => this._probeVideoAsync(p).then((info) => { tick(); return info; }), this.probeConcurrency);
    const cache = this._loadVideoCache();
    for (let i = 0; i < needProbe.length; i++) {
      const p = needProbe[i];
      const info = infos[i] || { valid: false, duration: 0, width: 0, height: 0 };
      cache[p] = {
        LastWriteTime: this._ticksToStr(this._mtimeToTicks(p)), Duration: info.duration,
        Valid: info.valid, Width: info.width, Height: info.height, FileSize: this._fileSize(p),
      };
      this._videoInfoCache.set(p, info);
      result.set(p, info);
      this._markVideoCacheDirty(p);
    }
    return result;
  }

  // 缓存落盘：只写脏键（增量事务），不做同步写（大缓存序列化会推迟同期 IPC 响应）。
  async _saveVideoCache(full) {
    const snapshot = this._videoCache;
    // 纯内存态（库不可用）：无需落盘，清脏标记即可
    if (!(this._cacheBackendMode === 'db' && this._cacheStore)) {
      if (this._videoCache === snapshot) {
        this._videoCacheDirty = false;
        this._videoCacheDirtyKeys.clear();
        this._videoCacheRemovedKeys.clear();
      }
      return;
    }
    const upserts = {};
    if (snapshot) for (const k of this._videoCacheDirtyKeys) if (snapshot[k]) upserts[k] = snapshot[k];
    const deletes = Array.from(this._videoCacheRemovedKeys);
    if (!full && !Object.keys(upserts).length && !deletes.length) { this._videoCacheDirty = false; return; }
    try {
      if (full) this._cacheStore.replaceVideoMap(snapshot || {});
      else this._cacheStore.applyVideoDelta(upserts, deletes);
    } catch (e) { return; } // 写入失败保留脏标记，下次再试
    if (this._videoCache === snapshot) {
      this._videoCacheDirty = false;
      this._videoCacheDirtyKeys.clear();
      this._videoCacheRemovedKeys.clear();
    }
  }

  // 失效清理「判定分区」：分出「当场可判」与「需核验文件是否存在」两组。
  // 免 IO 是本函数的意义：本轮刚枚举过的路径（knownPaths）必然存在，无需再 stat；
  // 非当前 root 的残留条目直接判删，同样无需 stat。只有两者都不适用（手动清理、目录已从配置移除）
  _videoCacheGcPlan(knownPaths) {
    const c = this._videoCache;
    const verify = [];
    if (!c) return { drop: [], verify, missing: new Set(), expired: new Set() };
    for (const f of Object.keys(c)) {
      if (knownPaths && knownPaths.has(f)) continue; // 刚枚举到 → 文件必然存在
      verify.push(f);
    }
    return { drop: [], verify, missing: new Set(), expired: new Set() };
  }

  // video_cache 失效清理（异步分批）：核验「文件是否仍存在」，不存在只置位、不删除。
  // 保留期内的条目仍留在库中 —— 素材移位后新路径才有机会认领它的使用计数；
  // 到期仍不存在才真删；文件重新出现则清除置位（复活），计数一并保留。
  async _gcVideoCache(knownPaths, opts) {
    if (!this.storageDir) return 0;
    const limit = Number(opts && opts.limit) > 0 ? Number(opts.limit) : 0;   // 0 = 不限量（手动入口）
    const store = (this._cacheBackendMode === 'db' && this._cacheStore) ? this._cacheStore : null;
    this._loadVideoCache();
    const c = this._videoCache;
    if (!c) return 0;
    let plan;
    try { plan = store ? store.gcPlan(knownPaths, { now: Date.now(), limit: limit || 0, missingRecheckMs: (opts && opts.missingRecheckMs) }) : this._videoCacheGcPlan(knownPaths); }
    catch (e) { if (store) return 0; plan = this._videoCacheGcPlan(knownPaths); }
    const all = plan.verify || [];
    const list = (limit > 0 && all.length > limit) ? all.slice(0, limit) : all;
    const expiredEarly = plan.expired || new Set();
    // 批次在入队时算死，跑到这里待核验项可能已被前面的批次清空 —— 无事可做就直接退出。
    // ⚠ 但「到期回收」不依赖核验，没有待核验条目时仍可能有到期条目要删，不能在这里退出。
    if (!list.length && !expiredEarly.size) return 0;
    const _t = Date.now();
    const gone = [], back = [];
    // ⚠ 让路粒度 24（不要再放大）：冷态下一次让路前最多 24 次随机 IO，再多会把机械盘队列打满、连带冻住主线程。
    const YIELD = 24;
    let yields = 0;
    // 接入统一让路查询（_verifyEnqueue 提供的 ctx.shouldYield）——
    // 前台刚有活动/有任务在跑时多喘一口。纯增量：不改变原有让路节奏，只在忙时把间隔从 10ms 提到 30ms。
    const shouldYield = (opts && typeof opts.shouldYield === 'function') ? opts.shouldYield : null;
    for (let i = 0; i < list.length; i++) {
      // 让路期间缓存可能已被重置/重载（取消预检测、切工作目录）→ 放弃本次清理，避免写回陈旧快照
      if (this._videoCache !== c) return 0;
      let missing = false;
      try { await fs.promises.stat(list[i]); } catch (e) { missing = true; }
      if (missing) gone.push(list[i]);
      else back.push(list[i]);
      if ((i + 1) % YIELD === 0) {
        await new Promise((r) => setImmediate(r));
        yields++;
        let busy = false;
        try { busy = shouldYield ? !!shouldYield() : false; } catch (e) { busy = false; }
        if (busy || yields % 4 === 0) await new Promise((r) => setTimeout(r, busy ? 30 : 10));   // 每 4 批让磁盘喘一口
      }
    }
    // 记录「这批刚核验过」→ 有效期内（默认 7 天）不重复访问磁盘：冷启动 IO 总量与过期条数成正比，而非库大小。
    if (store && store.markVerified && list.length) { try { store.markVerified(list, Date.now()); } catch (e) {} }
    // 空闲增量不写每批日志（一批 4 条、毫秒级，会刷爆日志）；由调用方在整轮结束时汇总一行
    if (this._lg && !(opts && opts.idle)) {
      this._lg('SYS', 'cache.gc',
        '数据缓存失效清理（空闲' + (limit > 0 ? '增量' : '全量') + '） · 核验 ' + list.length + ' / ' + all.length + ' 条 · 失效 ' + gone.length
        + ' · ' + (Date.now() - _t) + 'ms · 让路 ' + yields + ' 次'
        + (limit > 0 ? '（冷启动限量）' : '（热启动全量）'),
        { verify: list.length, total: all.length, gone: gone.length, ms: Date.now() - _t, yields, limit });
    }
    if (this._videoCache !== c) return 0;
    if (!store) {
      // 纯内存态没有保留期概念（会话结束即消失）：核验不存在的条目直接丢弃
      for (const f of plan.drop.concat(gone)) delete c[f];
      if (!gone.length) return 0;
      this._videoCacheDirty = true;
      await this._saveVideoCache();
      return gone.length;
    }
    const expired = expiredEarly;
    const stillMissing = gone.filter((p) => !expired.has(p));
    // 到期回收**不依赖本次核验**：missing_since 已把「文件不在了」记在库里，到期与否纯看时间，无需再 stat。
    // 不可写成 `gone ∩ expired`：那建立在「每次都会重验所有 missing 条目」的前提上，
    // TTL 免重验后前提不成立，到期条目会永远删不掉。
    const remove = Array.from(expired);
    let removed = 0;
    try {
      if (stillMissing.length) store.markMissing(stillMissing, Date.now());
      if (back.length) store.clearMissing(back); // 文件已放回 → 复活并保留计数
      if (remove.length) removed = store.deleteVideos(remove);
    } catch (e) { return 0; }
    for (const f of remove) delete c[f];
    return removed;
  }

  // 触发一次失效清理：启动时与「清理数据缓存」手动入口调用（无定时器，全部为显式触发）
  async _gcVideoCacheNow() {
    if (!this.storageDir) return 0;
    try { return await this._gcVideoCache(); } catch (e) { return 0; }
  }

  // 前台接口：清理 video_cache 失效条目（手动入口，返回删除数）
  async cleanVideoCache() {
    const removed = await this._gcVideoCacheNow();
    return { ok: true, removed: removed || 0 };
  }

  // ── 缓存治理：自动清理（保守 + 保留期）· 构成统计 · 手动清理 ──
  // 口径：① 只删「指向已不存在目录/文件」的条目（客观失效，绝不误删仍在用的缓存）；
  //   ② 内容缓存超 cache_keep_days 未更新也清理（任务记录与运行日志不在此列）；③ 启动后空闲期触发 +
  //   库体积超阈值；④ 释放显著时 VACUUM 回收页碎片（必须留在空闲期执行）。
  _cacheKeepDays() {
    const n = parseInt(this.config && this.config.cache_keep_days, 10);
    return (Number.isFinite(n) && n >= 0) ? n : 30;
  }
  _cacheGcState() {
    try { return JSON.parse(this._cacheStore.getMeta('cache_gc') || '{}') || {}; } catch (e) { return {}; }
  }
  // 概览（设置页显示：体积 / 保留天数 / 上次自动清理）
  cacheInfo() {
    try {
      const st = this._cacheGcState();
      return { ok: true, size: this._cacheStore ? this._cacheStore.dbSizeBytes() : 0,
        keepDays: this._cacheKeepDays(), lastAt: st.at || 0, lastRemoved: st.removed || 0, lastFreed: st.freed || 0 };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 构成（设置页「查看构成」）
  cacheStats() {
    try { return { ok: true, stats: this._cacheStore.stats() }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 清理实现（自动/手动共用）。limit>0 时只处理前 limit 条（空闲期分批，避免冷态机械盘冻住界面）
  async _gcStaleCaches(opts) {
    if (!this._useDbCache() || !this._cacheStore) return { removed: 0, freed: 0, size: 0 };
    const store = this._cacheStore;
    const limit = Number(opts && opts.limit) > 0 ? Number(opts.limit) : 0;
    const keepDays = this._cacheKeepDays();
    const keepMs = keepDays > 0 ? keepDays * 86400000 : 0;
    const now = Date.now();
    const before = store.dbSizeBytes();
    let removed = 0;
    const exists = (p) => { try { fs.statSync(p); return true; } catch (e) { return false; } };
    // ① clip_index：**只删「目录已不存在」的条目**。
    //    ⚠ 这里存的是「成片 → 该成片用过的片段清单」的业务映射，不是可再生缓存 ——
    //      绝不能按保留期清理：目录还在就说明成片还在，映射必须留着。
    try {
      const del = [];
      for (const d of store.listClips('')) {
        if (!exists(d)) del.push(d);
        if (limit && del.length >= limit) break;
      }
      if (del.length) removed += store.deleteClips(del);
    } catch (e) {}
    // ② txt_content：文件不存在 / 超保留期（updated_at）→ 删
    try {
      const rows = store.open().prepare('SELECT path, updated_at FROM txt_content').all();
      const del = [];
      for (const r of rows) {
        const p = String(r.path);
        if (!exists(p)) { del.push(p); continue; }
        if (keepMs && Number(r.updated_at) > 0 && now - Number(r.updated_at) > keepMs) del.push(p);
        if (limit && del.length >= limit) break;
      }
      if (del.length) removed += store.deleteTxtPaths(del);
    } catch (e) {}
    // ③ scan_cache：键（盘符开头的目录/根）不存在 → 删
    try {
      const del = [];
      for (const r of store.listScans('')) {
        const k = String(r.key);
        if (/^[A-Za-z]:[\\/]/.test(k) && !exists(k)) del.push(k);
        if (limit && del.length >= limit) break;
      }
      if (del.length) removed += store.deleteScans(del);
    } catch (e) {}
    // ④ cache_kv：txt_tree:<root> / log_index:<root> 等指向的 root 已不存在 → 删（含历史异写法与错位残留）
    //    proj_reg 同理 —— 工作根消失后，它登记的项目名已无意义（各项目目录的存在性
    //    由 _survivingProjReg / listMaskProjects 在每次重建列表时单独核验）
    try {
      const kv = store.listKv('');
      for (const k of Object.keys(kv)) {
        const m = /^(txt_tree|log_index|replica_logs|scan_full_at):(.+)$/.exec(k);
        // proj_reg 的键是 proj_reg:<kind>:<工作根>（kind = batch|mask），根路径要从第二个冒号后取
        const mReg = /^proj_reg:(?:batch|mask):(.+)$/.exec(k);
        if ((m && !exists(m[2])) || (mReg && !exists(mReg[1]))) removed += store.deleteKvPrefix(k);
      }
    } catch (e) {}
    // ⑤ video_cache 的失效条目沿用既有 GC（missing_since 超期回收）
    try { removed += (await this._gcVideoCacheNow()) || 0; } catch (e) {}
    // ⚠ VACUUM 的条件**不能**是「删除后文件是否立即变小」—— SQLite 删除只把页释放进 freelist，
    //   文件大小不变（移除大量条目后大小几乎不变）；只有 VACUUM（并截断 WAL）才真正回收。
    if (removed > 0) { try { store.vacuum(); } catch (e) {} }
    const size = store.dbSizeBytes();
    const out = { at: now, removed, freed: Math.max(0, before - size), size };
    try { store.setMeta('cache_gc', JSON.stringify(out)); } catch (e) {}
    return out;
  }
  // 启动后空闲期触发：节流 ≥24h；库体积超阈值（40MB）时不受节流限制
  async gcCachesIdle() {
    if (!this._useDbCache() || !this._cacheStore) return { ok: true, skipped: 'no-store' };
    const IDLE_MS = 24 * 3600 * 1000, BIG = 40 * 1024 * 1024;
    let size = 0;
    try { size = this._cacheStore.dbSizeBytes(); } catch (e) { return { ok: true, skipped: 'stat-fail' }; }
    const st = this._cacheGcState();
    const due = !st.at || (Date.now() - st.at > IDLE_MS);
    if (!due && size < BIG) return { ok: true, skipped: 'not-due', size };
    const r = await this._gcStaleCaches({ limit: 0 });
    try {
      this._lg('SYS', 'cache.gc.run',
        '缓存自动清理 · 移除 ' + (r.removed || 0) + ' 条 · 释放 ' + this._humanSize(r.freed || 0)
        + ' · 现 ' + this._humanSize(r.size || 0) + '（保留期 ' + this._cacheKeepDays() + ' 天 · 触发 ' + (due ? '到期' : '体积超阈值') + '）',
        { removed: r.removed || 0, freed: r.freed || 0, size: r.size || 0, keepDays: this._cacheKeepDays(), due });
    } catch (e) {}
    return { ok: true, ...r, due };
  }
  // 前台接口：立即清理（设置页按钮）
  async cleanCaches() {
    const r = await this._gcStaleCaches({ limit: 0 });
    try {
      this._lg('SYS', 'cache.gc.manual',
        '手动清理缓存 · 移除 ' + (r.removed || 0) + ' 条 · 释放 ' + this._humanSize(r.freed || 0) + ' · 现 ' + this._humanSize(r.size || 0),
        { removed: r.removed || 0, freed: r.freed || 0, size: r.size || 0 });
    } catch (e) {}
    return { ok: true, removed: r.removed || 0, freed: r.freed || 0, size: r.size || 0 };
  }

  // ── A6（「内置FFmpeg与数据目录自维护·方案」§五）：数据目录清理 ──
  // 口径：**宁少勿多，绝不误伤** —— 只清可再生的内部产物与历史残留，成片、备份、日志一律不碰。
  _ddSize(p) {
    try { const st = fs.statSync(p); return st.isFile() ? st.size : 0; } catch (e) { return 0; }
  }
  // 递归汇总目录内的文件清单与体积
  _ddWalk(d) {
    const files = [];
    const w = (x) => {
      let ns = [];
      try { ns = fs.readdirSync(x, { withFileTypes: true }); } catch (e) { return; }
      for (const e2 of ns) {
        const p = path.join(x, e2.name);
        if (e2.isDirectory()) w(p); else files.push(p);
      }
    };
    w(d);
    return files;
  }
  // 扫描数据目录 → 可清项清单（含体积 / 条数 / 不可清原因）
  // 注入「历史数据根」（main.js 的 legacyDataDirs() 提供）。见 dataDirScan 里 roots 的注释。
  setLegacyDataDirs(dirs) {
    try {
      this._legacyDirs = (Array.isArray(dirs) ? dirs : []).map(String).filter(Boolean);
    } catch (e) { this._legacyDirs = []; }
  }

  // 清理旧版本留下的产物：独立缓存 JSON、便携包 zip（含分卷）、脚本时代残留、config.json 副本
  cleanupLegacyArtifacts() {
    const dir = String(this.storageDir || '');
    if (!dir) return { removed: 0, freed: 0 };
    const roots = [dir];
    for (const d of (this._legacyDirs || [])) {
      try {
        if (!d) continue;
        const a = path.resolve(d);
        if (roots.every((x) => path.resolve(x) !== a)) roots.push(d);
      } catch (e) { /* 无效路径：跳过 */ }
    }
    // 旧版独立缓存 JSON（别名表见 engines/base/migrate.js 的 ALIASES），内容已并入 settings.db / cache.db
    const JSON_RE = /^(scan_cache|video_lab_scan_cache|scan-cache|log_cache|video_cache|usage_cache|task_cache|task_snapshot|mask_cache|mask_session|Batch|watermark_cache|Mask|mask_default_dir|clip_cache)\.json(\.bak)?$/i;
    let removed = 0, freed = 0;
    // hard 级：这些全是程序自产、可完全再生的旧产物，删除不可感知、不进回收站
    const drop = (p) => {
      try {
        if (!fs.existsSync(p)) return;
        const sz = this._ddSize(p);
        this._hardDelete(p);
        removed++;
        freed += sz;
      } catch (e) {}
    };
    for (const r of roots) {
      let ns = [];
      try { ns = fs.readdirSync(r); } catch (e) { continue; }
      for (const n of ns) {
        const p = path.join(r, n);
        // 便携包 zip（含 .001/.002 分卷）：旧版「下载更新」落地物，解压覆盖后即无用途
        if (/^Video-Lab-.*-x64-Portable\.zip(\.\d{3,})?$/i.test(n)) { drop(p); continue; }
        if (JSON_RE.test(n)) { drop(p); continue; }
        // 已退休的 config.json 的改名副本（回收失败时的兜底产物，内容与 config.json 相同）
        if (/^config\.json\.bak/i.test(n)) { drop(p); continue; }
        // 脚本版（PS1 时代）残留：报表文件与备份目录
        if (/^usage_report\.txt$/i.test(n)) { drop(p); continue; }
        if (/^(QuickAccessBackup|帧删除备份_.*)$/i.test(n)) {
          try {
            if (!fs.statSync(p).isDirectory()) continue;
            let sub = [];
            try { sub = fs.readdirSync(p); } catch (e) {}
            // soft 级：目录名表明内容是原始视频副本，保留回收站
            for (const q of sub) this._recycleFile(path.join(p, q), '脚本时代备份目录残留');
            try { if (!fs.readdirSync(p).length) this._recycleFile(p, '脚本时代备份目录残留（空壳）'); } catch (e) {}
          } catch (e) {}
        }
      }
    }
    if (removed) {
      try {
        this._lg('SYS', 'data.legacy.clean',
          '启动清理历史遗留产物 · ' + removed + ' 项 · ' + this._humanSize(freed),
          { removed, freed });
      } catch (e) {}
    }
    return { removed, freed };
  }

  dataDirScan() {
    const dir = String(this.storageDir || '');
    const tasks = this.tasks || new Map();
    const items = [];
    const add = (o) => items.push(Object.assign(
      { key: '', label: '', count: 0, bytes: 0, files: [], cleanable: true, reason: '', desc: '' }, o));
    // ── 扫描根 = 当前数据根 + 历史数据根 ─────────────────────────────────
    // 程序目录里可能仍留着更早版本写入的 ffmpeg\ / preview\ / txt-snap\ / log\ 等，只扫 <storageDir> 看不见。
    // ⚠ 同一 key 下**合并所有根的文件**（当前根在前），用 legacyN 标注来源；用户勾一次即可连旧版残留一起清。
    const roots = [dir];
    for (const d of (this._legacyDirs || [])) {
      try {
        if (!d) continue;
        const a = path.resolve(d);
        if (roots.every((x) => path.resolve(x) !== a)) roots.push(d);
      } catch (e) { /* 无效路径：跳过 */ }
    }
    const legacyN = Math.max(0, roots.length - 1);
    const abs = (n) => path.join(dir, n);
    // 各根下同名目录里符合过滤条件的文件（绝对路径）；缺目录/无权限都静默跳过
    const walkRoots = (name, filter) => {
      const out = [];
      for (const r of roots) {
        try {
          const p = path.join(r, name);
          if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) continue;
          for (const n of fs.readdirSync(p)) {
            try { if (!filter || filter(n)) out.push(path.join(p, n)); } catch (e) {}
          }
        } catch (e) {}
      }
      return out;
    };

    // ① 画布预览中间产物（含旧版本数据根里的残留）
    try {
      const files = walkRoots('preview', (n) => /\.(png|jpe?g)$/i.test(n));
      add({ key: 'preview', label: '画布预览中间产物', files, legacyN,
        desc: '预览图，用完即删'
          + (legacyN ? '；另含程序目录里的遗留文件' : '') });
    } catch (e) {}

    // ② TXT 提交快照：只清「任务记录已不存在 / 任务已完成」两类（含旧版本数据根里的残留）。
    //   ⚠ 不按时间清理：失败 / 停止 / 中断的任务会常驻列表，可能很久后才续跑，快照删了配置就还原不出来。
    try {
      // ⚠ 用绝对路径列表（跨根）：旧版本数据根里的快照，其任务必然已不在当前任务表内，会落到 dead 分支 —— 正是我们要的；仍在跑/排队的（跨根同名）照旧保留。
      const all = walkRoots('txt-snap', (n) => /\.txt$/i.test(n));
      const dead = [], keep = [];
      for (const p of all) {
        const n = path.basename(p);
        const t = tasks.get(n.replace(/\.txt$/i, ''));
        // 任务没了 ⇒ 孤儿；已完成 ⇒ 不可能再续跑（续跑只对失败/中断/停止开放）
        if (!t || t.status === 'done') dead.push(p);
        else keep.push(n);              // 失败/中断/停止/暂停/在跑：续跑与启动前还原还要用
      }
      // ⚠ 必须显式写 `files: dead`（该作用域无此变量）：写错会 ReferenceError 并被外层 catch 静默吞掉，导致整项从清单里消失且毫无提示。
      add({ key: 'txtsnap', label: 'TXT 提交快照（已无用）', files: dead, legacyN,
        desc: '已完成任务的配置快照'
          + (legacyN ? '；另含程序目录里的遗留文件' : '') });
      if (keep.length) {
        add({ key: 'txtsnap-live', label: 'TXT 提交快照（保留中）', cleanable: false, count: keep.length,
          reason: '有 ' + keep.length + ' 个任务未完成（失败/中断/停止/暂停/在跑），它们续跑时要按快照还原配置',
          desc: '完成任务后自动清除' });
      }
    } catch (e) {}

    // ③ 配置备份残留（如 config.json.bak-rootswitch：切换保存位置时留下的旧副本）
    try {
      const files = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((n) => /\.bak(-|$)/i.test(n)).map((n) => abs(n)) : [];
      add({ key: 'cfgbak', label: '配置备份残留', files,
        desc: '切换位置时留下的配置副本' });
    } catch (e) {}

    // ④ 数据搬迁残留（*.migrated）：数据搬进 AppData 后，旧位置三个库改名留下的副本
    try {
      const files = [];
      for (const d of roots) {
        let ns = [];
        try { ns = fs.readdirSync(d); } catch (e) { continue; }
        for (const n of ns) if (/\.migrated$/.test(n)) files.push(path.join(d, n));
      }
      add({ key: 'migrated', label: '数据搬迁残留', files,
        desc: '搬迁前原位置的库副本' });
    } catch (e) {}

    // ⑤ FFmpeg 组件目录：**只有当前没在用它**的那一份才可清（逐个根判，混在一起会误清在用的那份）
    try {
      const active = String(this._resolveFfmpegBin().cfgDir || '');
      const files = [];
      let usedN = 0;
      for (const r of roots) {
        const ffDir = path.join(r, 'ffmpeg');
        try {
          if (!fs.existsSync(ffDir) || !fs.statSync(ffDir).isDirectory()) continue;
          let inUse = true;   // 判不出来时按"在用"处理 —— 宁可少清，不能把软件清坏
          try { inUse = !!active && path.resolve(active) === path.resolve(ffDir); } catch (e) { inUse = true; }
          if (inUse) { usedN++; continue; }
          for (const p of this._ddWalk(ffDir)) files.push(p);
        } catch (e) {}
      }
      add({ key: 'ffmpeg', label: 'FFmpeg 组件目录', files, cleanable: files.length > 0,
        reason: files.length ? '' : '正在使用，清理后无法处理视频',
        desc: files.length
          ? '另一份组件 + 程序目录遗留的下载组件'
          : (usedN ? '' : '没有可清理的目录') });
    } catch (e) {}

    // ⑥⑦ 只展示不清理的两项（让用户知道它们的去向）：统计跨根（旧版本数据根里同样有 log\ 与 backup\）。
    try {
      const lg = [];
      for (const r of roots) { try { for (const p of this._ddWalk(path.join(r, 'log'))) lg.push(p); } catch (e) {} }
      add({ key: 'log', label: '运行日志', files: [], cleanable: false, count: lg.length,
        bytes: lg.reduce((s, p) => s + this._ddSize(p), 0),
        reason: '排查问题的证据，不自动清',
        desc: '自动清理：普通与引擎 7 天、错误 30 天'
          + (legacyN ? '；另含程序目录里遗留的日志，需要时可自行删除' : '') });
      const bk = [];
      for (const r of roots) { try { for (const p of this._ddWalk(path.join(r, 'backup'))) bk.push(p); } catch (e) {} }
      add({ key: 'backup', label: '处理前备份', files: [], cleanable: false, count: bk.length,
        bytes: bk.reduce((s, p) => s + this._ddSize(p), 0),
        reason: '属于你的数据，只能由你决定',
        desc: '在「视频处理」里设保留天数' });
    } catch (e) {}


    // 体积/条数只在可清项上按文件清单算（不可清项已自行给出）
    for (const it of items) {
      if (!it.files.length) continue;
      it.count = it.files.length;
      it.bytes = it.files.reduce((s, p) => s + this._ddSize(p), 0);
    }
    const cl = items.filter((it) => it.cleanable && it.files.length);
    return {
      ok: true, dir, items,
      cleanableCount: cl.reduce((s, it) => s + it.count, 0),
      cleanableBytes: cl.reduce((s, it) => s + it.bytes, 0),
    };
  }
  // 执行清理：一律进回收站（可还原，遵循项目硬约束）；清完重新扫描，返回最新状态。
  // ⚠ 刻意**不用** `_recycleFile`：它会先把文件改名成 `*.bak` 再异步送站 —— 紧接的复扫会把 `*.bak`
  //   当成「配置备份残留」（读数不准），送站失败时还会留下清不掉的残渣；这里直接对原路径送站并 await 结果。
  async dataDirClean(keys) {
    // 容错：单个键也可以直接传字符串（避免"参数形状不对 → 静默清 0 项"的哑失败）
    const want = (Array.isArray(keys) ? keys : (keys === undefined || keys === null ? [] : [keys])).map(String);
    const scan = this.dataDirScan();
    const picked = scan.items.filter((it) => want.indexOf(it.key) >= 0 && it.cleanable && it.files.length);
    // 删除分级：程序自产的可再生件直接删；用户资产与需重新下载的组件走回收站
    //   hard —— preview / txt-snap（死快照）/ cfgbak / migrated / log（运行日志）
    //   soft —— ffmpeg（删了要重新下载）/ backup（处理前备份 = 原始视频副本）
    const HARD_KEYS = new Set(['preview', 'txtsnap', 'cfgbak', 'migrated', 'log']);
    let removed = 0, freed = 0;
    for (const it of picked) {
      const hard = HARD_KEYS.has(it.key);
      for (const f of it.files) {
        if (!fs.existsSync(f)) continue;
        const sz = this._ddSize(f);
        const ok = hard ? this._hardDelete(f) : this._recycleFile(f, '数据目录清理：' + it.label);
        if (ok) { removed++; freed += sz; }
      }
    }
    // 空目录顺手收掉：只收「整目录都是可清项」的那两个（preview / ffmpeg），否则清完会留下空文件夹。
    // **txt-snap 绝不整目录动**：里面可能还有在跑/排队任务的快照（它们不在本次可清清单里）。
    try {
      // 跨根收空壳：历史数据根里的 preview\ / ffmpeg\ 清空后同样要收回，否则旧目录里会留下空文件夹。
      const bases = [String(this.storageDir || '')].concat(this._legacyDirs || []);
      for (const base of bases) {
        for (const n of ['preview', 'ffmpeg']) {
          try {
            const p = path.join(base, n);
            if (fs.existsSync(p) && fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0) fs.rmdirSync(p);
          } catch (e) {}
        }
      }
    } catch (e) {}
    try {
      this._lg('SYS', 'datadir.clean',
        '清理数据目录 · 移除 ' + removed + ' 项 · 释放 ' + this._humanSize(freed),
        { keys: picked.map((it) => it.key), removed, freed });
    } catch (e) {}
    // wanted 一并回传：调用方据此区分「没勾选任何项」与「勾了但都被保护/已不存在」，后者不能默不作声。
    const after = this.dataDirScan();
    return Object.assign({ ok: true, removed, freed, wanted: want.length }, after);
  }

  // 启动后空闲期的失效清理：**入队**（不分冷热），由空闲队列串行 + 自适应节流执行；剩下的条目留给后续轮次 —— 清理是维护任务，慢一点没有代价，但绝不能把界面冻住。
  async gcVideoCacheIdle(perJob) {
    // **入队**：队列串行单发 + 自适应节流（慢盘自动放慢、快盘自动加速），因此不需要事先判断冷热；
    // 剩余条目留给后续轮次（自愈逐步收敛）。
    const N = Number(perJob) > 0 ? Number(perJob) : 4;      // 每条 job 核验的路径数
    const ROUND = 8;                                         // 每轮排入的 job 数；跑完再排下一轮
    const store = this._useDbCache() ? this._cacheStore : null;
    if (!store || typeof store.gcPendingCount !== 'function') return { queued: 0, pending: 0 };
    let pending = 0;
    try { pending = store.gcPendingCount(Date.now()); } catch (e) { pending = 0; }
    if (!pending) return { queued: 0, pending: 0 };
    const jobs = Math.min(ROUND, Math.ceil(pending / N));
    let queued = 0;
    for (let i = 0; i < jobs; i++) {
      const last = i === jobs - 1;
      if (this._verifyEnqueue('cachegc', i, async (ctx) => {
        await this._gcVideoCache(null, { limit: N, idle: true, shouldYield: ctx.shouldYield });
        if (!last) return;
        // 只在本轮**确有进展**时排下一轮：待核验数没降说明剩下的核验不掉，继续排只会空转刷日志
        let left = 0;
        try { left = store.gcPendingCount(Date.now()); } catch (e) { left = 0; }
        if (left > 0 && left < pending) { try { await this.gcVideoCacheIdle(); } catch (e) {} return; }
        try {
          if (this._lg) this._lg('SYS', 'cache.gc.idle', '失效清理一轮结束（待核验 ' + left + ' 条 · 本轮处理 ' + pending + ' 条）', { left, start: pending });
        } catch (e) {}
      })) queued++;
    }
    return { queued, pending };
  }

  _resolveExistingPath(p) {
    if (!p) return p;
    if (this._lnkResolver === undefined) {
      try { this._lnkResolver = require(path.join(this.enginesDir, 'base', 'lnk.js')).resolveExistingPath || null; }
      catch (e) { this._lnkResolver = null; }
    }
    if (typeof this._lnkResolver !== 'function') return p;
    try {
      return this._lnkResolver(p, (orig, hit) => {
        try {
          if (this._lg) this._lg('INFO', 'lnk.fallback', `素材目录通过快捷方式解析: ${orig} -> ${hit}`);
          else console.info(`[INFO] 素材目录通过快捷方式解析: ${orig} -> ${hit}`);
        } catch (e) {}
      });
    } catch (e) { return p; }
  }

  _isExcludedPath(target, excludes) {
    if (!excludes || excludes.length === 0) return false;
    for (const ex of excludes) {
      const resolvedEx = this._resolveExistingPath(stripQuotes(String(ex)).replace(/[\\/]+$/, ''));
      const clean = resolvedEx.replace(/[\\/]+$/, '');
      if (!clean) continue;
      if (target.toLowerCase().indexOf(clean.toLowerCase()) >= 0) return true;
    }
    return false;
  }

  // .lnk 目标解析：直接读二进制（不 spawn pwsh，避免进程启动开销）。
  // 解析器与 batch 模块共用底座实现（engines/base/lnk.js）；失败一律降级为空串，不中断预检测。
  _parseLnkTarget(lnk) {
    if (this._lnkParser === undefined) {
      try { this._lnkParser = require(path.join(this.enginesDir, 'base', 'lnk.js')).parseLnkTarget || null; }
      catch (e) { this._lnkParser = null; }
    }
    if (typeof this._lnkParser !== 'function') return '';
    try { return String(this._lnkParser(lnk) || '').trim(); } catch (e) { return ''; }
  }

  // 解析结果缓存读取：命中且 lnk 文件未变（mtime 相同）直接复用；未缓存返回 null，缓存了「无目标」返回 ''
  _lnkCached(lnk) {
    const c = this._lnkCache.get(lnk);
    if (!c) return null;
    let mtimeMs = null;
    try { mtimeMs = fs.statSync(lnk).mtimeMs; } catch (e) { mtimeMs = null; }
    if (mtimeMs === null || mtimeMs === c.mtimeMs) return c.target;
    this._lnkCache.delete(lnk);
    return null;
  }

  _lnkStore(lnk, target) {
    let mtimeMs = null;
    try { mtimeMs = fs.statSync(lnk).mtimeMs; } catch (e) { mtimeMs = null; }
    this._lnkCache.set(lnk, { mtimeMs, target: String(target || '') });
  }

  // 分流：命中缓存的直接给结果，其余交给解析器
  _lnkSplit(paths) {
    const out = {};
    const todo = [];
    for (const p of paths) {
      const hit = this._lnkCached(p);
      if (hit !== null) { if (hit) out[p] = hit; continue; }
      todo.push(p);
    }
    return { out, todo };
  }

  // 批量解析 .lnk 快捷方式目标（与视频批量脚本语义一致）：返回 { lnkPath: targetPath }；
  // 解析失败/失效返回空对象降级，不影响预检测其余流程。纯内存操作，同步即可（无 pwsh 进程开销）。
  _resolveShortcutTargets(paths) {
    if (!paths || !paths.length) return {};
    const { out, todo } = this._lnkSplit(paths);
    for (const p of todo) {
      const target = this._parseLnkTarget(p);
      this._lnkStore(p, target);
      if (target) out[p] = target;
    }
    return out;
  }

  // 保留异步入口：预检测/重置等调用方无需改动；内部为纯内存解析、不阻塞主线程。
  async _resolveShortcutTargetsAsync(paths) {
    return this._resolveShortcutTargets(paths);
  }

  async _precheckFolder(dir, excludes, nonround) {
    dir = this._resolveExistingPath(dir);
    // 第一遍：仅同步收集候选视频，按"根目录 + 各子目录(+快捷方式目标)"分组，暂不探测
    const groups = [];
    try {
      const items = fs.readdirSync(dir, { withFileTypes: true });
      const rootVideos = [];
      const subDirs = [];
      const lnks = [];
      for (const ent of items) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) subDirs.push(full);
        else if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.lnk') lnks.push(full);
        else if (ent.isFile() && VIDEO_EXTS.has(path.extname(ent.name).toLowerCase())) rootVideos.push(full);
      }
      const rootCands = [];
      for (const v of rootVideos) if (!this._isExcludedPath(v, excludes)) rootCands.push(v);

      // 快捷方式（与批量脚本一致）：解析目标，目录→独立组递归收集；视频文件→并入根组；失效/非视频→跳过
      let rootCandsExtra = null;
      const lnkGroups = [];
      if (lnks.length) {
        const map = await this._resolveShortcutTargetsAsync(lnks);
        if (map) {
          const extra = [];
          for (const l of lnks) {
            const t = map[l];
            if (!t) continue;
            let st;
            try { st = fs.statSync(t); } catch (e) { continue; }
            if (st.isDirectory()) {
              const cands = [];
              for (const f of walkFiles(t)) {
                if (!VIDEO_EXTS.has(path.extname(f).toLowerCase())) continue;
                if (this._isExcludedPath(f, excludes)) continue;
                cands.push(f);
              }
              lnkGroups.push(cands);
            } else if (st.isFile() && VIDEO_EXTS.has(path.extname(t).toLowerCase())) {
              if (!this._isExcludedPath(t, excludes)) extra.push(t);
            }
          }
          if (extra.length) rootCandsExtra = extra;
        }
      }
      if (rootCandsExtra) rootCands.push.apply(rootCands, rootCandsExtra);
      groups.push(rootCands);
      for (const sub of subDirs) {
        const cands = [];
        for (const f of walkFiles(sub)) {
          if (!VIDEO_EXTS.has(path.extname(f).toLowerCase())) continue;
          if (this._isExcludedPath(f, excludes)) continue;
          cands.push(f);
        }
        groups.push(cands);
      }
      for (const g of lnkGroups) groups.push(g);
    } catch (e) { return { total: 0, groupCount: 0 }; }

    // 去重后并发探测（未命中缓存的才跑 ffprobe，限流）
    const seen = new Set();
    const all = [];
    for (const g of groups) for (const f of g) if (!seen.has(f)) { seen.add(f); all.push(f); }
    const infos = await this._resolveVideoInfos(all);

    let total = 0, groupCount = 0;
    for (const g of groups) if (g.some((f) => { const i = infos.get(f); return i && i.valid; })) groupCount++;
    for (const f of all) { const i = infos.get(f); if (i && i.valid) total++; }
    if (nonround && total > 0) groupCount = 1;
    return { total, groupCount };
  }

  async precheck(paths, excludes) {
    excludes = (Array.isArray(excludes) ? excludes : [])
      .map((s) => stripQuotes(s))
      .filter(Boolean)
      .map((s) => this._resolveExistingPath(s));
    const results = [];
    const dedup = new Map();
    for (const item of paths) {
      const isObj = item && typeof item === 'object';
      const rawKey = stripQuotes(isObj ? item.path : item);
      const nonround = isObj ? !!item.nonround : false;
      if (!rawKey) { results.push({ status: 'pending', text: '未检测', total: 0, groupCount: 0, exists: false }); continue; }
      if (dedup.has(rawKey)) { results.push(dedup.get(rawKey)); continue; }
      const key = this._resolveExistingPath(rawKey);
      let r;
      try {
        const st = fs.statSync(key);
        if (st.isDirectory()) {
          const s = await this._precheckFolder(key, excludes, nonround);
          if (s.total === 0) r = { status: 'warn', text: '无合格视频', total: 0, groupCount: 0, exists: true };
          else {
            const grouped = s.groupCount > 1;
            const text = grouped ? `${s.total}个视频，共${s.groupCount}组` : `${s.total} 个视频`;
            r = { status: grouped ? 'group' : 'ok', text, total: s.total, groupCount: s.groupCount, exists: true };
          }
        } else if (st.isFile()) {
          if (VIDEO_EXTS.has(path.extname(key).toLowerCase())) {
            let info = this._fetchCachedVideoInfo(key);
            if (!info) {
              // 行内预检测优先：探测期间后台大探测遇 _inlineProbing>0 会主动让路
              this._inlineProbing++;
              try {
                info = await this._probeVideoAsync(key);
                // 新探测结果写入内存缓存（不落盘，后台下次保存时一并合并；避免两种探测互相覆盖）
                const cc = this._loadVideoCache();
                cc[key] = { LastWriteTime: this._ticksToStr(this._mtimeToTicks(key)), Duration: info.duration, Valid: info.valid, Width: info.width, Height: info.height, FileSize: this._fileSize(key) };
                this._videoInfoCache.set(key, info);
                this._markVideoCacheDirty(key);
              } finally { this._inlineProbing--; }
            }
            const valid = !this._isExcludedPath(key, excludes) && info.valid;
            r = valid ? { status: 'ok', text: '1 个视频', total: 1, groupCount: 1, exists: true } : { status: 'warn', text: '非合规视频', total: 0, groupCount: 0, exists: true };
          } else r = { status: 'warn', text: '非视频文件', total: 0, groupCount: 0, exists: true };
        } else r = { status: 'warn', text: '路径无效', total: 0, groupCount: 0, exists: false };
      } catch (e) { r = { status: 'warn', text: '路径不存在', total: 0, groupCount: 0, exists: false }; }
      results.push(r);
      dedup.set(rawKey, r);
    }
    // 仅在有实际变更时落盘：常态（全部命中缓存）下预检测完全不写盘，行内徽章立即出结果
    if (this._videoCacheDirty) await this._saveVideoCache();
    return results;
  }

  // 重置预检测：清除物理缓存，收集所有配置指向的路径并全量探测（跨路径去重），可实时回报进度
  // 收集所有配置指向的视频候选：跨配置路径去重、目录递归收集、跳过非视频扩展名
  // 异步：快捷方式解析走非阻塞通道，避免「检测中」期间主线程被 pwsh 启动阻塞
  async _gatherAllVideos() {
    const all = this._collectAllTxt();
    const pathSet = new Set();
    for (const t of all) {
      let cfg;
      try { cfg = this.readConfig(t.full); } catch (e) { continue; }
      for (const f of (cfg.folders || [])) {
        let p = stripQuotes(String((f && typeof f === 'object' ? f.path : f) || '').trim());
        if (p) {
          p = this._resolveExistingPath(p);
          pathSet.add(p);
        }
      }
    }
    // 遮罩模式登记的素材目录（含手动添加的项目外路径）一并纳入刷新范围 ——增量探测成本低，用户点一次即可同时刷新批量与遮罩的预缓存，不必分两处各点一次
    for (const p of this._maskSessionDirs()) pathSet.add(p);
    const seen = new Set();
    const allVideos = [];
    for (const p of pathSet) {
      let st;
      try { st = fs.statSync(p); } catch (e) { continue; }
      const cands = [];
      if (st.isDirectory()) {
        for (const f of walkFiles(p)) if (VIDEO_EXTS.has(path.extname(f).toLowerCase())) cands.push(f);
        // 与单路径预检测一致：跟随根目录下 .lnk 快捷方式（目录→收集目标下视频；视频文件→直接计入）
        let items;
        try { items = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { items = []; }
        const lnks = [];
        for (const ent of items) if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.lnk') lnks.push(path.join(p, ent.name));
        if (lnks.length) {
          const map = await this._resolveShortcutTargetsAsync(lnks);
          if (map) for (const l of lnks) {
            const t = map[l];
            if (!t) continue;
            let ts;
            try { ts = fs.statSync(t); } catch (e) { continue; }
            if (ts.isDirectory()) {
              for (const f of walkFiles(t)) if (VIDEO_EXTS.has(path.extname(f).toLowerCase())) cands.push(f);
            } else if (ts.isFile() && VIDEO_EXTS.has(path.extname(t).toLowerCase())) cands.push(t);
          }
        }
      } else if (st.isFile() && VIDEO_EXTS.has(path.extname(p).toLowerCase())) cands.push(p);
      for (const f of cands) if (!seen.has(f)) { seen.add(f); allVideos.push(f); }
    }
    return allVideos;
  }

  async resetPrecheck(onProgress) {
    // 使用前校验：环境失效时重建必然把全部素材判无效（白跑一遍），先拦住
    const envG = this._envGuard('reset_precheck');
    if (envG) return envG;
    this._videoCache = {};
    this._videoInfoCache = new Map();
    // 不在开始时删除物理缓存：探测全部完成后才经 _saveVideoCache 原子替换覆盖原缓存；若中途取消/异常，原缓存文件保持有效可复用，未完成的探测结果不落盘。

    // 收集所有配置指向的素材路径（跨路径去重）
    const allVideos = await this._gatherAllVideos();

    const report = (s) => { if (onProgress) { try { onProgress(s); } catch (e) {} } };
    const total = allVideos.length;
    let probed = 0, valid = 0;
    const cache = this._loadVideoCache();
    const token = ++this._precheckToken; // 本次探测的令牌：作废任何更早的后台探测
    await this._runWithLimit(allVideos, async (f) => {
      // 行内预检测优先：后台探测遇用户操作让路（每批轮询，短暂让出 IO）
      if (this._inlineProbing > 0) await new Promise((r) => setTimeout(r, 80));
      const info = await this._probeVideoAsync(f);
      cache[f] = { LastWriteTime: this._ticksToStr(this._mtimeToTicks(f)), Duration: info.duration, Valid: info.valid, Width: info.width, Height: info.height, FileSize: this._fileSize(f) };
      this._videoInfoCache.set(f, info);
      probed++;
      if (info.valid) valid++;
      report({ done: probed, total });
    }, this.probeConcurrency, () => token !== this._precheckToken);

    const cancelled = token !== this._precheckToken;
    if (cancelled) { // 取消/中断：丢弃本次内存探测结果，下次从原缓存文件重新加载（不覆盖原文件）
      this._videoCache = null;
      this._videoInfoCache = new Map();
    } else { await this._saveVideoCache(true); } // 全部完成才整体替换缓存；取消/中断时保留原缓存
    report({ done: probed, total, finished: true, cancelled });
    return { ok: true, total, valid, invalid: total - probed, cancelled };
  }

  // 仅刷新预缓存：不删缓存、不重置，只对「缺失或 mtime 已变」的视频重新探测更新；命中（缓存有效）的路径直接跳过，进度按全量候选回报（起始即跳过数）
  async refreshPrecache(onProgress) {
    const envG = this._envGuard('refresh_precache');
    if (envG) return envG;
    const report = (s) => { if (onProgress) { try { onProgress(s); } catch (e) {} } };
    const allVideos = await this._gatherAllVideos();
    const total = allVideos.length;
    const cache = this._loadVideoCache();
    const toProbe = [];
    for (const f of allVideos) {
      const c = cache[f];
      // 指纹 = mtime + 大小：覆盖同名素材时时间戳可能被保留（CopyFile / 解压 / 同步工具都如此），
      // 只比 mtime 会漏判 —— 表现为「刷新预缓存」跳过了其实已被替换的文件
      const fp = this._fileFingerprint(f);
      if (c && this._fingerprintMatches(fp, c.LastWriteTime, c.FileSize)) continue; // 已缓存且文件未变：跳过
      toProbe.push(f);
    }
    const base = total - toProbe.length; // 进度起点 = 已跳过数
    const token = ++this._precheckToken; // 作废旧探测，保证只跑本次
    let probed = 0, valid = 0;
    await this._runWithLimit(toProbe, async (f) => {
      // 行内预检测优先：与全量重置同一让路策略
      if (this._inlineProbing > 0) await new Promise((r) => setTimeout(r, 80));
      const info = await this._probeVideoAsync(f);
      cache[f] = { LastWriteTime: this._ticksToStr(this._mtimeToTicks(f)), Duration: info.duration, Valid: info.valid, Width: info.width, Height: info.height, FileSize: this._fileSize(f) };
      this._videoInfoCache.set(f, info);
      this._markVideoCacheDirty(f);
      probed++;
      if (info.valid) valid++;
      report({ done: base + probed, total });
    }, this.probeConcurrency, () => token !== this._precheckToken);

    const cancelled = token !== this._precheckToken;
    if (cancelled) { // 取消/中断：丢弃本次内存增量，下次从原缓存重新加载（不覆盖原缓存）
      this._videoCache = null;
      this._videoInfoCache = new Map();
    } else { await this._saveVideoCache(); } // 已完成的增量结果才写入缓存；取消/中断保留原缓存
    report({ done: base + probed, total, finished: true, cancelled });
    // 失效清理放到后台执行（用户主动点刷新即清，不受后台 1h 节流限制）。
    // 传入本次刚枚举出的路径集合：这些文件必然存在，GC 直接判「保留」，不逐条 fs.stat
    // （同步 existsSync 会占住主线程，堵住紧随其后的行内预检测 IPC）。
    if (!cancelled) {
      const maskFiles = [];
      for (const d of this._maskSessionDirs()) {
        try {
          const st = fs.statSync(d);
          if (st.isDirectory()) { for (const f of walkFiles(d)) if (VIDEO_EXTS.has(path.extname(f).toLowerCase())) maskFiles.push(f); }
          else if (VIDEO_EXTS.has(path.extname(d).toLowerCase())) maskFiles.push(d);
        } catch (e) { /* 目录不存在时跳过（软删除留待保留期处理） */ }
      }
      if (maskFiles.length) {
        const claimedMask = this._claimUsageForPaths(maskFiles, this._scopes.mask);
        if (claimedMask > 0) console.log('[video_cache] 遮罩素材认领既有使用计数 ' + claimedMask + ' 条');
        for (const f of maskFiles) {
          const c = cache[f];
          if (c && typeof c.Duration === 'number') {
            this._saveScopedVideoInfo(f, { duration: c.Duration, width: c.Width || 0, height: c.Height || 0, valid: !!c.Valid }, this._scopes.mask);
          }
        }
      }
    }
    if (!cancelled) {
      this._gcVideoCache(new Set(allVideos))
        .then((n) => { if (n > 0) console.log('[video_cache] 后台清理失效条目 ' + n + ' 条'); })
        .catch(() => { /* 后台清理失败不影响刷新结果 */ });
    }
    return { ok: true, total, updated: probed, valid, cancelled, removed: 0 };
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
