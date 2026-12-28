// Video Lab 后端领域模块：FFmpeg 环境探测自愈、备份清理、App 设置关库与系统通知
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
  // 检测应用运行所需的外部环境是否可用（ffmpeg / ffprobe / 内置引擎）；滤镜需实际运行探测，只查存在性拦不住。
  // 内置组件目录：打包形态 = <程序目录>\resources\ffmpeg（extraResources 随包落入；引擎需 spawn 真实文件，故不放 asar）。
  // ⚠ 未打包（开发形态）返回空：`process.resourcesPath` 指向 Electron 自身，开发形态继续走「数据目录\ffmpeg」。
  _ffmpegBuiltinDir() {
    try {
      const el = require('electron');
      if (!el || !el.app || !el.app.isPackaged) return '';
      const rp = process.resourcesPath || '';
      return rp ? path.join(rp, 'ffmpeg') : '';
    } catch (e) { return ''; }
  }
  /** 内置组件是否就位（两个 exe 都在）—— 供启动探测据此**不自动下载/升级** */
  ffmpegBuiltinReady() {
    const d = this._ffmpegBuiltinDir();
    if (!d) return false;
    try { return fs.existsSync(path.join(d, 'ffmpeg.exe')) && fs.existsSync(path.join(d, 'ffprobe.exe')); } catch (e) { return false; }
  }
  // 解析 ffmpeg / ffprobe 实际路径。**优先级**：
  //   ① 内置 `resources\ffmpeg\`（随程序发布，首启离线可用）
  //   ② 配置字段 `ffmpeg_dir`（配置文件字段，设置页无 UI：平时由自动下载/自愈回写，供手工改 config.json 指定自备完整版）
  //   ③ 数据目录\ffmpeg（历史下载遗留，仅为兼容旧装机保留）
  // 逐级取**实际存在两个 exe** 的目录，取到即用；⚠ 不得回退系统 PATH，且纯同步、极快，可用于启动路径。
  _resolveFfmpegBin() {
    const cands = [];
    const bi = this._ffmpegBuiltinDir();
    if (bi) cands.push(bi);
    const cfgDir = String((this.config && this.config.ffmpeg_dir) || '').trim();
    if (cfgDir) cands.push(cfgDir);
    const legacy = this._ffmpegTargetDir();
    if (legacy) cands.push(legacy);
    for (const d of cands) {
      const f = path.join(d, 'ffmpeg.exe'), p = path.join(d, 'ffprobe.exe');
      let ok = false;
      try { ok = fs.existsSync(f) && fs.existsSync(p); } catch (e) { ok = false; }
      if (ok) return { cfgDir: d, ffmpegPath: f, ffprobePath: p };
    }
    // 一处都没有：保持旧语义 —— cfgDir 指向「数据目录\ffmpeg」（历史自愈位置），路径留空由调用方走「组件缺失」提示与（已就位的）自动下载兜底。
    return { cfgDir: legacy || (cands[0] || ''), ffmpegPath: '', ffprobePath: '' };
  }

  // ── 使用前的轻量环境校验（毫秒级：只做 existsSync + where，不启动 ffmpeg 进程）──
  // 启动时的完整探测（checkEnvAsync）只代表「启动那一刻」；环境在运行期间失效（PATH 被改动、组件被移走、
  // 安全软件清理入口）时不会重查，只能在使用时兜住，否则要到素材探测失败才暴露。
  quickEnvCheck() {
    const r = this._resolveFfmpegBin();
    return {
      ok: !!r.ffmpegPath && !!r.ffprobePath,
      ffmpeg: !!r.ffmpegPath,
      ffprobe: !!r.ffprobePath,
      ffmpegPath: r.ffmpegPath,
      ffprobePath: r.ffprobePath,
    };
  }
  /** 环境不可用 → 记日志 + 首次提示（横幅/吐司，见 main.js onEnvLost）+ 返回简短拦截文案；可用返回 null */
  _envGuard(where) {
    const q = this.quickEnvCheck();
    if (q.ok) { this._envLostNotified = false; return null; }
    const miss = [!q.ffmpeg && 'FFmpeg', !q.ffprobe && 'FFprobe'].filter(Boolean).join(' / ');
    const brief = miss + ' 不可用';
    try { this._lg('ERR', 'env.lost', brief + ' · ' + String(where || ''), { ffmpeg: q.ffmpeg, ffprobe: q.ffprobe, where: where || '' }); } catch (e) {}
    // 去重：同一次失效只提示一次（任务连发时不刷屏）；恢复可用后自动复位
    if (!this._envLostNotified) {
      this._envLostNotified = true;
      try { if (typeof this.onEnvLost === 'function') this.onEnvLost({ missing: miss, ffmpeg: q.ffmpeg, ffprobe: q.ffprobe, where: where || '' }); } catch (e) {}
    }
    return { ok: false, error: brief + '，请重新下载组件' };
  }

  // 探测缓存：ffmpeg 路径 + 文件 大小/mtime 作指纹，命中即复用，避免每次启动重跑两个 ffmpeg 进程。
  // ⚠ 指纹必须含文件本身的 stat —— 仅用路径会让「重装/升级 ffmpeg 后仍用旧结论」。
  _envProbeFingerprint(ffmpegPath) {
    if (!ffmpegPath) return '';
    try { const st = fs.statSync(ffmpegPath, { bigint: true }); return ffmpegPath + '|' + String(st.size) + '|' + String(st.mtimeMs); }
    catch (e) { return ffmpegPath + '|?'; }
  }

  // 环境检测（**唯一入口**）：滤镜/编码器探测走异步 execFile，不阻塞主进程事件循环。
  // ⚠ 不得改回同步实现 —— 冷启动首次加载 ffmpeg（安全软件扫描未签名二进制）会长时间阻塞主线程，窗口显示要等很久。
  checkEnvAsync() {
    const { cfgDir, ffmpegPath, ffprobePath } = this._resolveFfmpegBin();
    const finish = (missing, missingEncoders, probeFailed, probeReason) => {
      const realMissing = missing.length > 0 || missingEncoders.length > 0;
      return {
        ffmpeg: !!ffmpegPath,
        ffprobe: !!ffprobePath,
        engine: !!this._engineRunnerPath(),
        ffmpegPath, ffprobePath,
        filtersOk: !!ffmpegPath && !probeFailed && missing.length === 0,
        encodersOk: !!ffmpegPath && !probeFailed && missingEncoders.length === 0,
        missing, missingEncoders,
        probeFailed: !!probeFailed,
        probeReason: probeReason || '',
        // 只有「确证缺失」才建议下载：路径不存在，或探测**成功**却确实缺项
        downloadNeeded: !ffmpegPath || !ffprobePath || realMissing,
        ffmpegDir: cfgDir,
      };
    };
    if (!ffmpegPath) return Promise.resolve(finish([], [], false, ''));
    const fp = this._envProbeFingerprint(ffmpegPath);
    if (this._envProbeCache && this._envProbeCache.fp === fp) {
      const c = this._envProbeCache;
      return Promise.resolve(finish(c.missing.slice(), c.missingEncoders.slice(), false, ''));
    }
    // 持久化命中（verify_cache 的 env:ffmpeg，按 ffmpeg 路径 + size/mtime 指纹）：
    // 启动期直接复用上次结论 —— **不启动 ffmpeg 进程**（省一次进程启动，且消除冷态超时误报）。
    if (fp && this._useDbCache() && this._cacheStore && typeof this._cacheStore.verifyGetMany === 'function') {
      try {
        const row = this._cacheStore.verifyGetMany('env:ffmpeg').get('env:ffmpeg');
        if (row && row.fp === fp && row.result) {
          const c = JSON.parse(row.result) || {};
          const missing = Array.isArray(c.missing) ? c.missing : [];
          const missingEncoders = Array.isArray(c.missingEncoders) ? c.missingEncoders : [];
          this._envProbeCache = { fp, missing: missing.slice(), missingEncoders: missingEncoders.slice(), at: Date.now() };
          const r = finish(missing, missingEncoders, false, '');
          try {
            if (this._lg) this._lg('SYS', 'env.probe', 'FFmpeg 环境探测 · 命中缓存（未启动 ffmpeg 进程）· 缺滤镜 ' + missing.length + ' 项 / 缺编码器 ' + missingEncoders.length + ' 项', { cached: true });
          } catch (e) {}
          return Promise.resolve(r);
        }
      } catch (e) {}
    }
    if (this._envProbeInflight) return this._envProbeInflight;   // 并发合并：同时多处调用只跑一轮
    const startedAt = Date.now();
    const run = (args) => new Promise((resolve) => {
      let done = false;
      const settle = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const p = require('child_process').execFile(ffmpegPath, args,
          { windowsHide: true, timeout: Math.max(1, Number(process.env.VL_ENV_PROBE_TIMEOUT_MS) || ENV_PROBE_TIMEOUT_MS), maxBuffer: 16 * 1024 * 1024 },
          (err, stdout) => {
            if (err) settle({ ok: false, reason: err.killed ? 'timeout' : 'error' });
            else settle({ ok: true, out: String(stdout || '') });
          });
        p.on('error', () => settle({ ok: false, reason: 'spawn' }));
      } catch (e) { settle({ ok: false, reason: 'spawn' }); }
    });
    this._envProbeInflight = (async () => {
      // 两个探测可并行：互不依赖，串行只会让耗时翻倍
      const [rf, re] = await Promise.all([run(['-hide_banner', '-filters']), run(['-hide_banner', '-encoders'])]);
      const missing = [];
      const missingEncoders = [];
      // 探测成功才逐项比对；失败时不塞 missing（那是"没探到"，不是"缺失"）
      if (rf.ok) for (const f of FFMPEG_REQUIRED_FILTERS) if (!rf.out.includes(' ' + f + ' ')) missing.push(f);
      if (re.ok) for (const e3 of FFMPEG_REQUIRED_ENCODERS) if (!re.out.includes(' ' + e3 + ' ')) missingEncoders.push(e3);
      const probeFailed = !rf.ok || !re.ok;
      const probeReason = !rf.ok ? rf.reason : (!re.ok ? re.reason : '');
      // 失败结果**不写缓存**：下次调用（前端 check_env / 启动期延迟重试）会再探一次 ——冷态超时通常几秒后就转热，缓存失败结论等于把误判钉死到进程重启。
      this._envProbeCache = probeFailed
        ? null
        : { fp, missing: missing.slice(), missingEncoders: missingEncoders.slice(), at: Date.now() };
      // 成功结论**持久化**（按 ffmpeg 路径 + size/mtime 指纹）：下次启动直接复用，不启动 ffmpeg 进程。失败仍不写（见上），避免把冷态误判钉死。
      if (!probeFailed && fp && this._useDbCache() && this._cacheStore && typeof this._cacheStore.verifyPut === 'function') {
        try {
          this._cacheStore.verifyPut('env:ffmpeg', fp, JSON.stringify({ missing: missing.slice(), missingEncoders: missingEncoders.slice() }), 0, Date.now());
        } catch (e) {}
      }
      this._envProbeInflight = null;
      const r = finish(missing, missingEncoders, probeFailed, probeReason);
      this._logEnvProbe(r, Date.now() - startedAt);
      return r;
    })();
    return this._envProbeInflight;
  }

  // 环境探测留痕：冷启动是否超时、超时多久、路径是什么 —— 事后唯一可回溯的证据（进程重启后内存缓存即失效，只靠"弹窗出现过"无法判断是缺组件还是冷态没探到）
  _logEnvProbe(r, ms) {
    try {
      this._lg(r.probeFailed ? 'ERR' : 'SYS', 'env.probe',
        'FFmpeg 环境探测 · ' + (r.probeFailed ? '失败（' + r.probeReason + '）' : '完成')
        + ' · ' + ms + 'ms · ffmpeg=' + (r.ffmpeg ? '有' : '无') + ' ffprobe=' + (r.ffprobe ? '有' : '无')
        + ' · 缺滤镜 ' + r.missing.length + ' 项 / 缺编码器 ' + r.missingEncoders.length + ' 项'
        + ' · 需下载=' + (r.downloadNeeded ? '是' : '否'),
        { ms, probeFailed: r.probeFailed, probeReason: r.probeReason, path: r.ffmpegPath || '',
          missing: r.missing.slice(0, 12), missingEncoders: r.missingEncoders.slice(0, 6),
          downloadNeeded: r.downloadNeeded });
    } catch (e) {}
  }

  // 注：环境检测唯一入口 = checkEnvAsync()；不要引入同步实现 —— 同步 spawn 会阻塞启动关键路径。

  // 备份自动清理：删除超过保留天数的处理前备份（走回收站，可还原）；目录取设置里的「默认备份目录」，未设置时用数据目录下的 backup
  _cleanupBackups() {
    try {
      if (this.config.backup_auto_clean !== true) return;
      const days = parseInt(this.config.backup_keep_days, 10) || 7;
      // 与实际备份根一致：用户自选目录时同样落在其下的「Video Lab 备份」层（清理才清得到）
      const root = this.getBackupRoot();
      if (!fs.existsSync(root)) return;
      const expire = Date.now() - days * 24 * 60 * 60 * 1000;
      let n = 0;
          const gone = [];
          const walk = (d) => {
            for (const name of fs.readdirSync(d)) {
              const p2 = path.join(d, name);
              let st = null;
              try { st = fs.statSync(p2); } catch (e) { continue; }
              if (st.isDirectory()) { walk(p2); continue; }
              if (st.mtimeMs < expire) {
                if (this._recycleFile(p2, '过期处理前备份（保留期 ' + days + ' 天）')) { n++; gone.push(p2); }
              }
            }
          };
          walk(root);
          // 备份 = 原始视频副本，删了不可再生：日志必须逐条留路径，否则用户事后无从追溯
          if (n) this._lg('DEL', 'backup.cleanup', '清理过期备份 · ' + n + ' 个文件 · 保留 ' + days + ' 天',
            { count: n, files: gone.slice(0, 50) });
    } catch (e) {}
  }

  // 备份自动清理（异步版，供启动后台调用）：启动路径不能同步遍历（备份目录可能在机械盘），故用 fs.promises 后台跑，与成片存在性预热同一模式。
  async _cleanupBackupsAsync() {
    try {
      if (this.config.backup_auto_clean !== true) return 0;
      const days = parseInt(this.config.backup_keep_days, 10) || 7;
      const root = this.getBackupRoot();
      let exists = false;
      try { exists = (await fs.promises.stat(root)).isDirectory(); } catch (e) { exists = false; }
      if (!exists) return 0;
      const expire = Date.now() - days * 24 * 60 * 60 * 1000;
      let n = 0;
      const gone = [];
      const walk = async (d) => {
        let names = [];
        try { names = await fs.promises.readdir(d); } catch (e) { return; }
        for (const name of names) {
          const p2 = path.join(d, name);
          let st = null;
          try { st = await fs.promises.stat(p2); } catch (e) { continue; }
          if (st.isDirectory()) { await walk(p2); continue; }
          if (st.mtimeMs < expire) {
            if (this._recycleFile(p2, '过期处理前备份（保留期 ' + days + ' 天）')) { n++; gone.push(p2); }
          }
        }
      };
      await walk(root);
      if (n) this._lg('DEL', 'backup.cleanup', '清理过期备份 · ' + n + ' 个文件 · 保留 ' + days + ' 天',
        { count: n, files: gone.slice(0, 50) });
      return n;
    } catch (e) { return 0; }
  }

  // 启动后台：把「数据目录 backup\ 里的存量备份」迁到用户当前设置的备份根。
  // migrateBackups 只在**保存设置时值发生变化**才触发，旧版写进数据目录的那批备份否则永远不会被搬走；
  // 仅在用户设了自定义根时迁移（没设时数据目录就是正确位置），源目录不存在直接返回 0。
  async migrateLegacyBackupsAsync() {
    try {
      const custom = String(this.config.backup_dir || '').trim();
      if (!custom) return 0;
      const n = await this.migrateBackups('', custom);   // rootOf('') = 数据目录 backup
      if (n > 0) {
        try {
          this._lg('SYS', 'backup.migrate.legacy',
            '已把数据目录下的存量备份迁至当前备份根（' + n + ' 个文件）', { to: this.getBackupRoot(), files: n });
        } catch (e) {}
      }
      return n;
    } catch (e) { return 0; }
  }

  // 备份目录变更时迁移旧备份：把旧备份根下的内容搬到新根（改了路径，里面的备份一起迁移）。
  // 逐文件移动（rename 优先，跨盘失败退回「复制 + 删源」）；同名文件保留新目录已有内容（不覆盖）。
  // ⚠ 迁移完成后只删除**已空**的旧目录（绝不 rm -rf 有内容的目录），避免中途失败时丢备份。
  async migrateBackups(oldDir, newDir) {
    try {
      const rootOf = (d) => {
        const c = String(d || '').trim();
        return c ? path.join(c, 'Video Lab 备份')
          : path.join(this.storageDir || process.cwd(), 'backup');
      };
      const from = rootOf(oldDir), to = rootOf(newDir);
      if (path.resolve(from) === path.resolve(to)) return 0;   // 同一位置：无需迁移
      let ok = false;
      try { ok = (await fs.promises.stat(from)).isDirectory(); } catch (e) { ok = false; }
      if (!ok) return 0;                                       // 旧目录不存在：无内容可迁
      await fs.promises.mkdir(to, { recursive: true });
      let n = 0;
      const walk = async (rel) => {
        const srcDir = path.join(from, rel);
        let names = [];
        try { names = await fs.promises.readdir(srcDir); } catch (e) { return; }
        for (const name of names) {
          const r = rel ? path.join(rel, name) : name;
          const s = path.join(from, r), t = path.join(to, r);
          let st = null;
          try { st = await fs.promises.stat(s); } catch (e) { continue; }
          if (st.isDirectory()) {
            try { await fs.promises.mkdir(t, { recursive: true }); } catch (e) {}
            await walk(r);
            continue;
          }
          let exists = false;
          try { exists = (await fs.promises.stat(t)).isFile(); } catch (e) { exists = false; }
          if (exists) continue;                                // 目标已存在同名文件：保留目标的
          try { await fs.promises.rename(s, t); n++; }
          catch (e) {
            try { await fs.promises.copyFile(s, t); await fs.promises.unlink(s); n++; } catch (e2) {}
          }
        }
      };
      await walk('');
      // 只清理已空的旧目录壳（逐层判断，非空一律保留）
      const pruneEmpty = async (d) => {
        let names = [];
        try { names = await fs.promises.readdir(d); } catch (e) { return; }
        for (const nm of names) {
          const p2 = path.join(d, nm);
          let st = null;
          try { st = await fs.promises.stat(p2); } catch (e) { continue; }
          if (st.isDirectory()) await pruneEmpty(p2);
        }
        try { if (!(await fs.promises.readdir(d)).length) await fs.promises.rmdir(d); } catch (e) {}
      };
      await pruneEmpty(from);
      if (n) this._lg('SYS', 'backup.migrate', '备份目录迁移 · ' + n + ' 个文件', { from, to });
      return n;
    } catch (e) { return 0; }
  }

  // 自动兜底清理（手动清单之外的另一路，启动后经空闲队列执行）：
  //   ① preview\ 下的预览图（png/jpg）：生成后即删，留下的无用途；
  //   ② txt-snap\ 里**任务记录已不存在**的快照。
  // ⚠ 不按时间、不按任务终态清理快照；删除走回收站，并跨「当前 + 历史」数据根。
  async _sweepLegacyAuto() {
    try {
      const roots = [String(this.storageDir || '')].concat(this._legacyDirs || []);
      let n = 0, freed = 0;
      const drop = (p) => {
        try { const sz = this._ddSize(p); if (this._hardDelete(p)) { n++; freed += (sz || 0); } } catch (e) {}
      };
      for (const r of roots) {
        // ① 预览图（成品文件即删，空壳顺手收回）
        try {
          const pv = path.join(r, 'preview');
          if (fs.existsSync(pv) && fs.statSync(pv).isDirectory()) {
            for (const f of fs.readdirSync(pv)) {
              if (!/\.(png|jpe?g)$/i.test(f)) continue;
              const p = path.join(pv, f);
              try { if (fs.statSync(p).isFile()) drop(p); } catch (e) {}
            }
            try { if (fs.readdirSync(pv).length === 0) fs.rmdirSync(pv); } catch (e) {}
          }
        } catch (e) {}
        try {
          const sd = path.join(r, 'txt-snap');
          if (fs.existsSync(sd) && fs.statSync(sd).isDirectory()) {
            for (const f of fs.readdirSync(sd)) {
              if (!/(\.txt|\.replica\.json)$/i.test(f)) continue;
              const tid = f.replace(/(\.txt|\.replica\.json)$/i, '');
              const t = this.tasks.get(tid);
              if (!t || t.status === 'done') drop(path.join(sd, f));
            }
          }
        } catch (e) {}
      }
      if (n) {
        try {
          this._lg('SYS', 'legacy.autoSweep',
            '遗留文件自动清理 · ' + n + ' 个文件 · 释放 ' + this._humanSize(freed),
            { removed: n, freed, roots: roots.length });
        } catch (e) {}
      }
    } catch (e) { /* 兜底清理失败绝不能影响启动 */ }
  }

  // 清掉某个目录里的过期锁（进程已死 或 mtime 超 60s）。返回清掉的个数。
  // 引擎有**三处**写锁，落点各不相同，只清 <数据根>\.locks\ 会漏掉后两处：
  //   batch  → <数据根>\.locks\.video-lab-batch.lock
  //   mask   → <成片输出目录>\.video-lab-mask.lock
  //   replica→ <成片输出根>\.video-lab-replica.lock
  _cleanupLocksIn(dir) {
    let n = 0;
    try {
      if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return 0;
      for (const name of fs.readdirSync(dir)) {
        if (!/\.lock$/i.test(name)) continue;
        const lockFile = path.join(dir, name);        // 锁文件是进程间同步用的临时控制文件，非业务数据
        let st = null;
        try { st = fs.statSync(lockFile); } catch (e) { continue; }
        if (!st || !st.isFile()) continue;
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch (e) { holder = null; }
        let alive = false;
        if (holder && holder.pid) {
          try { process.kill(holder.pid, 0); alive = true; } catch (e) { alive = (e && e.code === 'EPERM'); }
        }
        const stale = !alive || (Date.now() - (st.mtimeMs || 0) > 60 * 1000);
        if (stale) { try { fs.unlinkSync(lockFile); n++; } catch (e) {} }
      }
    } catch (e) {}
    return n;
  }

  _cleanupStaleLocks() {
    try {
      const base = String(this.storageDir || process.cwd());
      const dir = path.join(base, '.locks');
      this._cleanupLocksIn(dir);
      // 空壳顺手收回：锁目录只建不删；⚠ 只在**真的空了**时收，还有未过期锁（任务在跑）时保持原样。
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch (e) {}
    } catch (e) {}
  }

  // ── 应用级设置（settings.db scope='app'）──
  // 设置项能进 settings 就进 settings —— config.json 只留「定位数据目录」的锚点，
  // 其余业务键一律存 settings.db，读取只认 settings、**不回退读 config.json**。
  // 启动时把 settings.db 的 app scope 全量载入内存 config（覆盖 DEFAULT_CONFIG 的默认值）。
  // 未落过库的键保持默认值 —— 这就是「不回退 config」后的取值语义：
  // 库里有就用库里的，库里没有就用默认值，绝不回头读 config.json。
  _loadAppSettings() {
    if (!this._useSettings()) return;
    let all = {};
    try { all = this._settingsStore.all('app') || {}; } catch (e) { all = {}; }
    for (const k of Object.keys(all)) {
      if (all[k] === undefined || all[k] === null) continue;
      this.config[k] = all[k];
    }
  }

  // 单个应用级设置的读取 —— 供 main 的 get_settings / 通知开关等使用。
  // fallback 只在「设置库不可用」这一极端情形下使用（此时内存 config 也仅有默认值）。
  getAppSetting(key, fallback) {
    if (this._useSettings()) {
      const v = this._settingsStore.get('app', key);
      if (v !== undefined && v !== null) return v;
    }
    return (this.config && this.config[key] !== undefined) ? this.config[key] : fallback;
  }

  // 全量读取 app scope（供 main 端组装完整配置：settings.db 是唯一来源）
  getAppSettings() {
    if (!this._useSettings()) return {};
    try { return this._settingsStore.all('app') || {}; } catch (e) { return {}; }
  }

  // 写入任意应用级设置（不限键）：main 端保存配置时逐键落库。
  // 显式传对象而非默认取 this.config —— main.config 与 backend.config 是两个对象，
  // 保存时必须由调用方给出要写的键值，避免两边不同步。
  _saveAppSettings(values) {
    if (!this._useSettings()) return;
    const vals = (values && typeof values === 'object') ? values : {};
    const keys = Object.keys(vals).filter((k) => vals[k] !== undefined);
    if (!keys.length) return;
    // 单事务写完全部键：避免中途失败留下半套设置，也省去逐键提交的写放大
    try {
      this._settingsStore.transaction(() => {
        for (const k of keys) this._settingsStore.set('app', k, vals[k]);
      });
    } catch (e) {}
  }

  // 退出收口：先落盘任务，再对两个 SQLite 库执行 checkpoint + close 并置空引用（供主进程退出时调用）
  closeStores() {
    try { this.persistTasks(); } catch (e) {}
    setTextCacheBackend(null);
    for (const key of ['_cacheStore', '_settingsStore']) {
      const store = this[key];
      if (store) {
        try { if (typeof store.checkpoint === 'function') store.checkpoint(); } catch (e) {}
        try { if (typeof store.close === 'function') store.close(); } catch (e) {}
      }
      this[key] = null;
    }
  }

  // 删除应用级设置键（供一次性迁移用：旧键搬走后不留残留，保持「单一真相」）
  _removeAppSetting(key) {
    if (!this._useSettings()) return false;
    try { return Number(this._settingsStore.remove('app', String(key))) > 0; } catch (e) { return false; }
  }

  // ── Windows 系统通知（任务失败 / 本轮跑完）──
  // 走主进程 Notification（app.setAppUserModelId 已在 main 设置，通知才能正常显示）；不可用时静默，提示失败绝不能影响任务流本身。
  // ⚠ 用 toastXml 独占模式（才能控制声音/停留时长/署名行，此时 title/body/icon 被忽略）；声音走系统音（ms-winsoundevent:*）。
  _notify(opts) {
    try {
      // 开关：设置的 notify_task_end —— **默认开启**（设置页「通用设置」里可关）
      if (!(this.config && this.config.notify_task_end === true)) return;
      const { Notification } = require('electron');
      if (!Notification || (Notification.isSupported && !Notification.isSupported())) return;
      const p = opts || {};
      const lines = [].concat(p.lines || []).filter(Boolean);
      const n = new Notification({
        toastXml: this._toastXml(p.title, lines, p.attribution, p.sound, p.duration),
      });
      // 点击通知 → 主窗口置前并定位到该任务（回调由 main.js 注入，见 _noticeActivateHandler）
      if (p.taskId) { try { n.on('click', () => this._noticeActivate(p.taskId)); } catch (e) {} }
      n.show();
      this._lg('RUN', 'notify', '系统通知 · ' + String(p.title || '')
        + ' · ' + lines.concat(p.attribution ? [p.attribution] : []).join(' | ').slice(0, 120));
    } catch (e) {}
  }

  // XML 文本转义：标题与正文来自配置名 / 失败原因，用户可以起任何名字（含 & < >）
  _xmlEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 组装 Windows Toast XML；⚠ 开头必须有 XML 声明 —— WinRT 的 ToastNotificationManager 不接受无声明的片段
  _toastXml(title, lines, attribution, sound, duration) {
    const texts = ['<text>' + this._xmlEsc(title) + '</text>'];
    for (const l of [].concat(lines || [])) { if (l) texts.push('<text>' + this._xmlEsc(l) + '</text>'); }
    if (attribution) texts.push('<text placement="attribution">' + this._xmlEsc(attribution) + '</text>');
    return '<?xml version="1.0" encoding="UTF-8"?>'
      + '<toast duration="' + (duration === 'long' ? 'long' : 'short') + '">'
      + '<visual><binding template="ToastGeneric">' + texts.join('') + '</binding></visual>'
      + '<audio src="ms-winsoundevent:Notification.' + this._xmlEsc(sound || 'Default') + '"/>'
      + '</toast>';
  }

  // 通知点击 → 激活主窗口并定位任务（由 main.js 注入具体实现，避免 backend 直接依赖窗口对象）
  _noticeActivate(taskId) {
    try {
      if (typeof this._noticeActivateHandler === 'function') this._noticeActivateHandler(taskId);
    } catch (e) {}
  }

  // 任务类型 → 通知标题用的中文名。⚠ 遮罩叠加的任务 type 也是 'batch'，只能靠 env 里的遮罩专有字段区分，否则会把遮罩失败报成「批量拼接失败」。
  _noticeKind(task) {
    const t = task || {};
    if (t.type === 'tool') return '视频处理';
    if (t.type === 'replica') return '复刻';
    const E = t.env || {};
    if (E.MASK_OUTPUT_DIR || E.MASK_THEMES || E.MASK_RAW_DIRS || E.MASK_PROJECT_NAME) return '遮罩叠加';
    return '批量拼接';
  }

  // 失败原因 → 归类短语：完整原因在任务详情里已有，通知横幅只需「哪一类问题」。顺序：特异 → 通用（先判时长，再判环境、配置、素材，最后兜底）。
  _noticeFailCategory(reason) {
    const s = String(reason || '');
    if (!s) return '未知原因，可在任务详情中查看';
    // 顺序有讲究：
    //   ① 「有失败成片可续跑」必须最先判 —— 它是最常见的失败，却不含任何特征词，
    //     放到后面会被下面的宽松规则（如「时长」）误伤。
    if (/可点击「继续制作」续跑|存在失败成片/.test(s)) return '有失败成片 · 可点「继续制作」续跑';
    if (/没有可用素材|无任何合规视频|里没有可用素材/.test(s)) return '素材问题 · 没有可用素材';
    if (/时长要求|找不到符合时长|时长组合|时长超标/.test(s)) return '时长不足 · 拼不出符合要求的组合';
    if (/FFmpeg|FFprobe|编码失败|运行组件/.test(s)) return '环境问题 · FFmpeg 或编码异常';
    if (/TXT 配置|不是 TXT 格式|水印|重复的成片名|视频路径/.test(s)) return '配置问题 · 检查 TXT 或水印';
    if (/不存在|缺失|无可用|没有可用|没有可用的视频文件夹|无有效|没有可用于拼接/.test(s)) return '素材问题 · 视频缺失或不合规';
    return '运行异常 · 可在任务详情中查看';
  }

  // 失败通知的**节流合并**：首次失败起 2.5 秒静默窗口，窗口内失败只累加不发送；
  // 窗口结束发**一条**「批量拼接失败（N 项）」。
  // ⚠ 用定时器而非「先发后合并」：toast 一旦 show 就无法修改内容，合并必然残留两条。
  _notifyFailSoon(task) {
    const kind = this._noticeKind(task);
    const cat = this._noticeFailCategory(task.failReason);
    const now = Date.now();
    const buckets = this._noticeFailBuckets || (this._noticeFailBuckets = {});
    const b = buckets[kind];
    if (b && b.timer) { b.count++; b.last = task; return; }
    const entry = { count: 1, last: task, cat, timer: null };
    entry.timer = setTimeout(() => {
      delete buckets[kind];
      const n = entry.count;
      const t = entry.last;
      const lines = [];
      if (n > 1) lines.push('本轮共 ' + n + ' 个任务失败');
      lines.push(entry.cat);
      lines.push(String(t.title || '').slice(0, 40));
      this._notify({
        title: kind + '失败' + (n > 1 ? '（' + n + ' 项）' : ''),
        lines, attribution: this._noticeStamp(t), sound: 'Critical', duration: 'long', taskId: t.id,
      });
    }, 2500);
    buckets[kind] = entry;
  }

  // 立刻把待发窗口内的失败通知冲出去（队列清空时用，避免与「本轮跑完」通知撞在一起）
  _noticeFlushFail() {
    const buckets = this._noticeFailBuckets || {};
    for (const kind of Object.keys(buckets)) {
      const b = buckets[kind];
      if (!b || !b.timer) continue;
      clearTimeout(b.timer);
      delete buckets[kind];
      const t = b.last;
      this._notify({
        title: kind + '失败' + (b.count > 1 ? '（' + b.count + ' 项）' : ''),
        lines: [b.cat, String(t.title || '').slice(0, 40)],
        attribution: this._noticeStamp(t), sound: 'Critical', duration: 'long', taskId: t.id,
      });
    }
  }

  // 署名行：时间 + 队列规模 —— 让人知道「这是刚才那批」的收尾通知
  _noticeStamp(task) {
    const d = new Date();
    const p2 = (n) => (n < 10 ? '0' : '') + n;
    const hhmm = p2(d.getHours()) + ':' + p2(d.getMinutes());
    let n = 0;
    try { for (const t of this.tasks.values()) if (t && (t.status === 'queued' || t.status === 'running')) n++; } catch (e) {}
    return hhmm + ' · 队列剩余 ' + n + ' 项' + (task && task.title ? ' · ' + String(task.title).split('/')[0].trim() : '');
  }

  _ffmpegTargetDir() {
    return path.join(this.storageDir || process.cwd(), 'ffmpeg');
  }

  // 引擎子进程的 FFmpeg 路径注入：**唯一来源**（引擎侧已无 PATH 回退 —— 缺注入即明确报「组件缺失」，
  // 不会静默借用系统 PATH，避免出现「主进程判定与引擎实际使用不一致」）
  _ffmpegBinEnv() {
    // 与 _resolveFfmpegBin 同源（含「默认自愈目录」兜底）：主进程判定与引擎实际使用的必须是同一份
    const { ffmpegPath, ffprobePath } = this._resolveFfmpegBin();
    const out = {};
    if (ffmpegPath) out.VL_FFMPEG_BIN = ffmpegPath;
    if (ffprobePath) out.VL_FFPROBE_BIN = ffprobePath;
    return out;
  }

  // 环境自愈：下载 FFmpeg / FFprobe（npmmirror 国内镜像，gzip 单文件用内置 zlib 解压）
  // 到数据目录 ffmpeg\ 并写回 ffmpeg_dir 配置；失败回滚配置，不留半成品路径
  async ensureFfmpeg(opts) {
    const force = !!(opts && opts.force);
    if (this._ffmpegBusy) return { ok: false, error: '已有 FFmpeg 修复在进行中' };
    const env0 = await this.checkEnvAsync();
    // force：用户显式点「自动下载」——跳过合格检查强制走完整下载（演示/重装数据目录组件）
    if (!force && !env0.downloadNeeded) return { ok: true, skipped: true, env: env0 };
    this._ffmpegBusy = true;
    const emit = (p) => { try { if (typeof this.onFfmpegProgress === 'function') this.onFfmpegProgress(p); } catch (e) {} };
    // A3'：**下载落点 = 内置目录 `resources\ffmpeg`**。
    //   内置组件是唯一权威，缺了就地修复即可，不在数据目录再养一份副本。
    //   仅当内置目录**不可写**（装到受保护位置 / 盘只读）才退回数据目录。
    const biDir = this._ffmpegBuiltinDir();
    let dir = this._ffmpegTargetDir();
    let toBuiltin = false;
    if (biDir) {
      try {
        fs.mkdirSync(biDir, { recursive: true });
        const probe = path.join(biDir, '.write-probe');
        fs.writeFileSync(probe, 'x');
        fs.unlinkSync(probe);
        dir = biDir; toBuiltin = true;
      } catch (e) { toBuiltin = false; }
    }
    const prevDir = String(this.config.ffmpeg_dir || '');
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 落内置目录时**不写** ffmpeg_dir：解析优先内置（见 _resolveFfmpegBin），写了反而留下一条指向"数据目录那份"的旧配置；只有退回数据目录时才需要写。
      if (!toBuiltin) this.config.ffmpeg_dir = dir;
      emit({ phase: 'check' });
      // ── 主源：npmmirror 的 FFmpeg-Builds 镜像（BtbN 构建，国内可直连，版本可达 8.x）──
      // 该源进度行含 elapsed（实际耗时）；ffmpeg-static 最高只到 6.1.1 且进度行缺 elapsed，
      // 用旧源会让界面「已用时」那一行永远为空。
      let ver = '';
      let src = 'npmmirror:ffmpeg-static';   // 实际使用的源，写入 _meta.json 供事后核对
      try {
        const pick = await this._pickFfmpegBuilds();
        if (pick) {
          const url = 'https://registry.npmmirror.com/-/binary/ffmpeg-builds/' + pick.ver + '/' + pick.file;
          await this._downloadFile(url, path.join(dir, '_ffmpeg.tar.xz'), (pct) => {
            emit({ phase: 'download', file: 'ffmpeg-builds', percent: Math.min(80, Math.round(pct * 0.8)) });
          });
          await this._extractFfmpegBuild(path.join(dir, '_ffmpeg.tar.xz'), dir);
          ver = String(pick.ver).replace(/^v/, '');
          src = 'npmmirror:ffmpeg-builds';
        }
      } catch (e) {
        this._lg('ENV', 'ffmpeg.ensure', 'FFmpeg-Builds 源失败，回退 ffmpeg-static · ' + String((e && e.message) || e));
      }
      try { fs.rmSync(path.join(dir, '_ffmpeg.tar.xz'), { force: true }); } catch (e) {}
      // 回退：ffmpeg-static（gzip 单文件，内置 zlib 解压）—— 最高 6.1.1，但一定能用
      if (!ver) {
        let v = 'b6.1.1';
        try {
          const list = await this._httpGetJson('https://registry.npmmirror.com/-/binary/ffmpeg-static/');
          const vers = (list || []).map((x) => String(x.name || ''))
            .filter((n) => /^b[\d.]+\/$/.test(n)).map((n) => n.replace(/\/$/, ''))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
          if (vers.length) v = vers[vers.length - 1];
        } catch (e) {}
        const base = 'https://registry.npmmirror.com/-/binary/ffmpeg-static/' + v + '/';
        let pctBase = 0;
        for (const pair of [['ffmpeg-win32-x64.gz', 'ffmpeg.exe'], ['ffprobe-win32-x64.gz', 'ffprobe.exe']]) {
          await this._downloadGunzip(base + pair[0], path.join(dir, pair[1]), (pct) => {
            emit({ phase: 'download', file: pair[1], percent: Math.min(99, Math.round(pctBase + pct / 2)) });
          });
          pctBase += 50;
        }
        ver = v;
      }
      const env1 = await this.checkEnvAsync();
      if (env1.downloadNeeded) throw new Error('下载完成但校验未通过：' + (env1.missing || []).join('、'));
      // 落地元信息（_meta.json）：事后可核对「两个版本用的是不是同一份组件 / 何时下载的 / 版本号」，双版本共用数据目录时，这份记录是「用的是不是同一份组件」的唯一凭据
      try {
        const meta = { version: ver, downloadedAt: new Date().toISOString(), source: src, files: {} };
        for (const n of ['ffmpeg.exe', 'ffprobe.exe']) {
          const st = fs.statSync(path.join(dir, n));
          meta.files[n] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
        }
        atomicWrite(path.join(dir, '_meta.json'), JSON.stringify(meta, null, 2) + '\n');
      } catch (e) {}
      emit({ phase: 'done', ok: true, dir: dir, version: ver });
      this._lg('ENV', 'ffmpeg.ensure', 'FFmpeg 环境就绪 · ' + ver + ' · ' + dir, { dir: dir, version: ver });
      return { ok: true, dir: dir, version: ver, env: env1 };
    } catch (e) {
      if (!toBuiltin) this.config.ffmpeg_dir = prevDir;   // 没改过它就不回滚（落内置目录时压根没写）
      emit({ phase: 'error', error: String((e && e.message) || e) });
      this._lg('ERR', 'ffmpeg.ensure', 'FFmpeg 自动下载失败 · ' + String((e && e.message) || e), { dir: dir, toBuiltin: toBuiltin });
      return { ok: false, error: String((e && e.message) || e) };
    } finally { this._ffmpegBusy = false; }
  }

  /**
   * 从 npmmirror 的 FFmpeg-Builds 镜像挑最新的 Windows x64 构建（BtbN 出品，国内可直连）。
   * 目录形如 v6.1.3/ v7.1.5/ v8.1.3/（含 v8.1/ 这类聚合项，跳过）。
   */
  async _pickFfmpegBuilds() {
    const list = await this._httpGetJson('https://registry.npmmirror.com/-/binary/ffmpeg-builds/');
    const vers = (list || []).map((x) => String(x.name || '').replace(/\/$/, ''))
      .filter((n) => /^v\d+\.\d+\.\d+$/.test(n))
      .sort((a, b) => {
        const pa = a.replace(/^v/, '').split('.').map(Number);
        const pb = b.replace(/^v/, '').split('.').map(Number);
        for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
        return 0;
      });
    if (!vers.length) return null;
    for (let i = vers.length - 1; i >= 0; i--) {
      const ver = vers[i];
      const n = String(ver).replace(/^v/, '');
      // 全功能（gpl）版：编码要用 libx264 等；只用静态包（非 shared，免带 dll）
      const file = 'ffmpeg-' + n + '-win32-x64-gpl.tar.xz';
      try {
        const items = await this._httpGetJson('https://registry.npmmirror.com/-/binary/ffmpeg-builds/' + ver + '/');
        if ((items || []).some((x) => String(x.name || '') === file)) return { ver: ver, file: file };
      } catch (e) {}
    }
    return null;
  }

  /** 下载到文件（一次性缓冲；仅在组件自愈时用，140MB 级一次性操作可接受） */
  _downloadFile(url, dest, onPct) {
    return new Promise((resolve, reject) => {
      this._httpGet(url, (buf) => {
        try { fs.writeFileSync(dest, buf); resolve(dest); } catch (e) { reject(e); }
      }, reject);
    }).then((r) => { if (typeof onPct === 'function') onPct(100); return r; });
  }

  /**
   * 解压 FFmpeg-Builds 的 tar.xz 并取出 ffmpeg.exe / ffprobe.exe 到目标目录。
   * 用 Windows 自带的 tar.exe（bsdtar，支持 xz）—— 不引入新依赖，也不依赖系统 PATH 上的 7z。
   * 压缩包内结构：<name>/bin/ffmpeg.exe
   */
  _extractFfmpegBuild(archive, destDir) {
    return new Promise((resolve, reject) => {
      const tmp = path.join(destDir, '_xtmp');
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
      fs.mkdirSync(tmp, { recursive: true });
      const { execFile } = require('child_process');
      execFile('tar', ['-xf', archive, '-C', tmp], { windowsHide: true, timeout: 600000, maxBuffer: 8 * 1024 * 1024 }, (err) => {
        if (err) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {} return reject(new Error('解压失败：' + String(err.message || err))); }
        try {
          const find = (name) => {
            const stack = [tmp];
            while (stack.length) {
              const d = stack.pop();
              let ents = [];
              try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
              for (const e of ents) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) stack.push(p);
                else if (String(e.name).toLowerCase() === name) return p;
              }
            }
            return '';
          };
          const f1 = find('ffmpeg.exe'), f2 = find('ffprobe.exe');
          if (!f1 || !f2) throw new Error('包内缺少 ffmpeg.exe / ffprobe.exe');
          fs.copyFileSync(f1, path.join(destDir, 'ffmpeg.exe'));
          fs.copyFileSync(f2, path.join(destDir, 'ffprobe.exe'));
          fs.rmSync(tmp, { recursive: true, force: true });
          resolve(true);
        } catch (e2) {
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e3) {}
          reject(e2);
        }
      });
    });
  }

  _httpGetJson(url) {
    return new Promise((resolve, reject) => {
      this._httpGet(url, (buf) => {
        try { resolve(JSON.parse(buf.toString('utf8'))); } catch (e) { reject(e); }
      }, reject);
    });
  }

  _httpGet(url, onOk, onErr) {
    const mod = url.indexOf('https:') === 0 ? require('node:https') : require('node:http');
    const req = mod.get(url, { headers: { 'User-Agent': 'VideoLab' }, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); this._httpGet(res.headers.location, onOk, onErr); return;
      }
      if (res.statusCode !== 200) { res.resume(); onErr(new Error('HTTP ' + res.statusCode)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => onOk(Buffer.concat(chunks)));
      res.on('error', onErr);
    });
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', onErr);
  }

  // 下载 gz → 流式解压写盘；进度按 5% 步进回调
  _downloadGunzip(url, dest, onPct) {
    return new Promise((resolve, reject) => {
      const get = (u, n) => {
        const mod = u.indexOf('https:') === 0 ? require('node:https') : require('node:http');
        const req = mod.get(u, { headers: { 'User-Agent': 'VideoLab' }, timeout: 30000 }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && n < 5) {
            res.resume(); get(res.headers.location, n + 1); return;
          }
          if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
          const zlib = require('node:zlib');
          const total = parseInt(res.headers['content-length'], 10) || 0;
          const chunks = []; let got = 0, last = 0;
          res.on('data', (c) => {
            got += c.length; chunks.push(c);
            const pct = total ? Math.floor((got / total) * 100) : 0;
            if (pct - last >= 5) { last = pct; if (onPct) onPct(pct); }
          });
          res.on('end', () => {
            try { fs.writeFileSync(dest, zlib.gunzipSync(Buffer.concat(chunks))); resolve(); }
            catch (e) { reject(e); }
          });
          res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.on('error', reject);
      };
      get(url, 0);
    });
  }
}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
