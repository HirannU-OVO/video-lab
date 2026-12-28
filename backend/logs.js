// Video Lab 后端领域模块：日志解析、成片索引 clip_index、全文检索与任务定位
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
  // 收集某配置目录下的日志候选并解析为成片条目（按目录 mtime 缓存）
  _collectLogEntries(baseDir) {
    const candidates = new Set();
    try {
      for (const f of fs.readdirSync(baseDir)) {
        if (!f.toLowerCase().endsWith('.txt')) continue;
        if (LOG_NAME_RE.test(f)) candidates.add(path.join(baseDir, f));
      }
      for (const sub of fs.readdirSync(baseDir)) {
        const d = path.join(baseDir, sub);
        if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
        if (!sub.endsWith('成片')) continue;
        for (const f of fs.readdirSync(d)) if (f.toLowerCase().endsWith('.txt') && LOG_NAME_RE.test(f)) candidates.add(path.join(d, f));
      }
    } catch (e) {}
    let entries = [];
    for (const lp of [...candidates].sort()) entries = entries.concat(this._parseLog(lp));
    return entries;
  }

  // 解析日志文件名，拆分为 tag 前缀、配置名、后缀：
  // 命名形如：<MMdd[-HH时MM分]>-<配置名>-<拼接|复刻>日志.txt
  _parseLogFilename(filename) {
    const base = path.basename(filename || '');
    const m = /^(\d{4,8}(?:[-_](?:\d+时\d+分(?:\d+秒)?|\d{4,6}))?)-(.+)-(拼接日志|复刻日志)\.txt$/i.exec(base);
    if (!m) return null;
    return {
      tag: m[1],
      config: m[2].trim(),
      kind: m[3],
      ext: '.txt',
      prefix: m[1] + '-',
      suffix: '-' + m[3] + '.txt',
    };
  }

  // 从日志文件名提取其所归属的配置名（批量拼接日志形如 MMdd-HH时MM分-配置名-拼接日志.txt）
  _configNameFromLog(logPath) {
    const p = this._parseLogFilename(logPath);
    return p ? p.config : '';
  }

  // 收集根目录下所有属于某复刻模式的日志文件（命名形如 MMdd-模式名日志.txt）
  // 复刻日志清单：**结果缓存化**（不要直接 walkFiles 全量遍历）—— `_buildProjectsData` 会为
  // 两种复刻模式各调一次，未缓存时启动期 readdirSync 次数很多。
  _replicaLogFiles(modeName) {
    const esc = String(modeName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pat = new RegExp('^\\d{4}-' + esc + '日志\\.txt$');
    // ① 内存/持久化缓存（零 IO）——缓存优先是默认行为
    const cached = this._replicaLogFilesCached(modeName);
    if (cached) return cached;
    // ② 缓存缺失（首次运行 / 新机器）：不在这里全量遍历，排队后台重建后刷新界面
    this._enqueueReplicaLogRebuild();
    return [];
  }

  // 复刻日志清单缓存：一次遍历把「所有复刻模式的日志」都算出来存库，之后启动零遍历
  _replicaLogFilesCached(modeName) {
    const key = String(modeName || '');
    const mem = this._replicaLogCache;
    if (mem && mem.root === this.root && mem.byMode && mem.byMode[key]) return mem.byMode[key];
    if (!this._useDbCache()) return null;
    try {
      const raw = this._cacheStore.getKv('replica_logs:' + this.root);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !data.byMode) return null;
      this._replicaLogCache = { root: this.root, byMode: data.byMode, fp: String(data.fp || '') };
      this._enqueueScanVerify();
      return Array.isArray(data.byMode[key]) ? data.byMode[key] : null;
    } catch (e) { return null; }
  }

  _saveReplicaLogCache() {
    if (!this._useDbCache() || !this._replicaLogCache) return;
    try {
      this._cacheStore.setKv('replica_logs:' + this.root,
        JSON.stringify({ fp: this._replicaLogCache.fp || '', byMode: this._replicaLogCache.byMode || {} }));
    } catch (e) {}
  }

  // 启动期缓存缺失 → 后台一次性遍历，把所有复刻模式的日志清单都建好并落库
  _enqueueReplicaLogRebuild() {
    this._verifyEnqueue('repbuild', this.root, async () => {
      const byMode = {};
      let modes = [];
      try { modes = REPLICA_MODES.slice(); } catch (e) { modes = []; }
      let fp = '';
      try { fp = await this._logTreeFingerprintAsync(); } catch (e) {}
      if (this.root && fs.existsSync(this.root)) {
        const all = [];
        try { for (const full of walkFiles(this.root)) { if (path.basename(full).toLowerCase().endsWith('.txt')) all.push(full); } } catch (e) {}
        for (const m of modes) {
          const esc = String(m || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const pat = new RegExp('^\\d{4}-' + esc + '日志\\.txt$');
          byMode[m] = all.filter((f) => pat.test(path.basename(f))).sort();
        }
      }
      this._replicaLogCache = { root: this.root, byMode, fp };
      this._saveReplicaLogCache();
      this._projectsCache = null;
      try { this._emitTasks(); } catch (e) {}
      try { if (this._lg) this._lg('ADD', 'replica.logs.rebuild', '复刻日志清单已后台重建并落库', { modes: Object.keys(byMode).length }); } catch (e) {}
    });
  }

  _replicaLogs(modeName) {
    let entries = [];
    for (const lp of this._replicaLogFiles(modeName)) entries = entries.concat(this._parseLog(lp));
    return entries;
  }

  // 复刻模式对应的完整日志行内容（与 logContent 同结构，便于右侧继续跳转高亮）
  _replicaLogContent(modeName) {
    const files = []; const entries = []; let running = 1;
    for (const lp of this._replicaLogFiles(modeName)) {
      let text;
      try { text = readText(lp); } catch (e) { continue; }
      const lines = text.split(/\r?\n/);
      files.push({ path: lp, name: path.basename(lp), lines });
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() !== '使用片段列表：') continue;
        if (i < 1) continue;
        let name = lines[i - 1].trim();
        const m = /第\s*\d+\s*个成片\s*[：:]\s*(.+?)\s*$/.exec(name);
        if (m) name = m[1].trim().replace(/=+$/, '').trim();
        entries.push({ video: name, logPath: lp, lineStart: running + i });
      }
      running += lines.length;
    }
    return { files, entries };
  }

  listLogs(project, name, versionPath) {
    if (versionPath && String(versionPath).startsWith(REPLICA_MARK)) {
      return this._replicaLogs(String(versionPath).slice(REPLICA_MARK.length));
    }
    const all = this._clipEntriesFor(path.dirname(path.resolve(versionPath)));
    const target = String(name == null ? '' : name).trim();
    if (!target) return all;
    return all.filter((e) => this._configNameFromLog(e.log_path) === target);
  }

  // ── 成片名搜索索引：仅索引日志解析出的成片条目（video/clips/watermark/log_path）。
  //    以「配置目录」为单位按目录 mtime 失效，命中直接读内存，未命中重扫该目录；
  //    与数据缓存同库（cache.db 的 clip_index 表），冷启动直接复用，避免每次搜索全量读盘解析。
  _openClipDb() {
    try {
      if (!this._useDbCache() || !this._cacheStore) return null;
      return this._cacheStore.open();
    } catch (e) { return null; }
  }

  _loadClipIndex() {
    if (this._clipIndex && this._clipIndexRoot === this.root) return;
    this._clipIndexRoot = this.root;
    this._clipIndex = new Map();
    const db = this._openClipDb();
    if (!db) return;
    try {
      const rows = db.prepare('SELECT dir, mtime, entries FROM clip_index').all();
      // 带分隔符比较：前缀匹配需加路径分隔符，避免 /path/A 误匹配 /path/A2/...
      const prefix = String(this.root || '').replace(/[\\/]+$/, '') + path.sep;
      for (const r of rows) {
        if (!String(r.dir).startsWith(prefix)) continue; // 仅载入当前工作目录下的条目
        try { this._clipIndex.set(r.dir, { mtime: r.mtime, entries: JSON.parse(r.entries) }); } catch (e) {}
      }
    } catch (e) {}
  }

  _saveClipIndex() {
    if (!this._clipIndexDirty) return;
    if (!this._openClipDb()) { this._clipIndexDirty = false; return; } // 纯内存态：无需落盘
    const db = this._cacheStore.open();
    try {
      this._cacheStore.transaction(() => {
        const ins = db.prepare('INSERT INTO clip_index(dir, mtime, entries) VALUES (?, ?, ?) ON CONFLICT(dir) DO UPDATE SET mtime=excluded.mtime, entries=excluded.entries');
        this._clipIndex.forEach((v, k) => { if (Array.isArray(v.entries)) ins.run(k, v.mtime, JSON.stringify(v.entries)); });
      });
      this._clipIndexDirty = false;
    } catch (e) {}
  }

  // 某配置目录的成片条目：目录 mtime 未变直接命中索引，否则重扫该目录并重建索引条目
  _clipEntriesFor(baseDir) {
    this._loadClipIndex();
    let mtime = 0;
    try { mtime = fs.statSync(baseDir).mtimeMs; } catch (e) {}
    const hit = this._clipIndex.get(baseDir);
    if (hit && hit.mtime === mtime) return hit.entries;
    const entries = this._collectLogEntries(baseDir);
    this._clipIndex.set(baseDir, { mtime, entries });
    this._clipIndexDirty = true;
    this._saveClipIndex();
    return entries;
  }

  // 重新检测配置时全量重建索引并落盘（后续搜索/日志列表直接命中，无需再逐目录解析），onStep(done,total)：每批目录解析完回调一次（供实时进度），末批后落盘
  _rebuildClipIndex(onStep) {
    this._loadClipIndex();
    this._clipIndex.clear();
    const dirs = new Set();
    for (const t of this._collectAllTxt()) dirs.add(path.dirname(t.full));
    const list = [...dirs];
    const total = list.length;
    const tick = (done) => { if (typeof onStep === 'function') { try { onStep(done, total); } catch (e) {} } };
    const step = () => {
      if (!this._rebuildingClip) { this._saveClipIndex(); return; } // 换工作目录等取消信号：停止并落盘当前进度
      const batch = list.splice(0, 20);
      for (const d of batch) {
        let entries;
        try { entries = this._collectLogEntries(d); } catch (e) { entries = []; }
        let mtime = 0;
        try { mtime = fs.statSync(d).mtimeMs; } catch (e) {}
        this._clipIndex.set(d, { mtime, entries });
        this._clipIndexDirty = true;
      }
      tick(total - list.length);
      if (list.length > 0) setImmediate(step);
      else {
        this._saveClipIndex();
        this._rebuildingClip = false;
        this._emitScan('done');
      }
    };
    setImmediate(step);
  }

  // 成片索引后台重建入口：防并发重复触发；每 20 目录让出一次事件循环，避免长时间阻塞主线程
  _rebuildClipIndexAsync() {
    if (this._rebuildingClip) return;
    this._rebuildingClip = true;
    this._rebuildClipIndex((done, total) => this._emitScan('clip', done, total));
  }

  _logsForTxt(txtFull) {
    return this._clipEntriesFor(path.dirname(txtFull));
  }

  // 全局成片名搜索：跨越所有项目/TXT/日期分支，返回包含该成片的日志定位信息
  searchLogs(query) {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return [];
    const out = [];
    const seen = new Set();
    for (const t of this._collectAllTxt()) {
      const entries = this._logsForTxt(t.full);
      for (const e of entries) {
        const v = String(e.video || '');
        if (!v.toLowerCase().includes(q)) continue;
        // 日志条目仅归属其同名配置（同日期目录下多配置并存时互不串扰）
        const cfgName = this._configNameFromLog(e.log_path);
        if (!cfgName) continue;
        let tName = t.name;
        if (tName.charAt(0) === '*') tName = tName.slice(1).trim(); // 当日外部 * 配置：按去前缀名匹配
        if (cfgName !== tName) continue;
        const key = e.log_path + '\u0000' + v;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          project: path.basename(t.pdir),
          txtName: t.name,
          label: relativeDateLabel(t.parts),
          logPath: e.log_path,
          txtPath: t.full,
          video: v,
          clips: e.clips,
          watermark: e.watermark,
        });
      }
    }
    return out;
  }

  // 返回某配置对应的日志文件列表（日志模式下日期分支使用）
  // 与配置同一判定规则：取 fromPath(配置) 路径中最近的 4 位 MMdd 目录作为日期分支，日志按同项目+同日期+同名匹配
  listLogFiles(fromPath, configName) {
    if (fromPath && String(fromPath).startsWith(REPLICA_MARK)) {
      const mode = String(fromPath).slice(REPLICA_MARK.length);
      // 排序与普通项目保持一致：按日期降序（最新在前）。⚠ 不能直接返回未排序列表 ——
      // 那会按「项目名 → 月份目录 → 日期目录」的路径字符串排列，跨月即错乱（如 "10月" < "7月"）。
      // date 取文件名前 4 位「月日」；跨年不区分（届时再想简洁的区分办法）。
      const list = this._replicaLogFiles(mode).map((f) => {
        const name = path.basename(f);
        const date = name.slice(0, 4);
        // 分支标签带项目名（MMDD-项目名）：同一天多个项目都做过复刻时，仅凭 MMDD 分辨不出是哪个项目。项目名取相对根目录的第一段目录。
        const proj = this._projectOf(f);
        return { path: f, name, date, label: proj ? (date + '-' + proj) : date };
      });
      list.sort((a, b) => (b.date.localeCompare(a.date) || a.name.localeCompare(b.name)));
      return list;
    }
    // 使用刷新时写入的日志缓存，按项目 + 配置名过滤（不限定单一日期，展示该配置的全部日志日期分支）
    // 每条日志附加所属配置版本 label（同成片文件夹的序号化 -N/正本优先，否则当日外部 *），
    // 使日志分支序号与配置版本序号一一对应
    const project = this._projectOf(fromPath);
    const target = String(configName == null ? '' : configName).trim();
    const versions = this.listVersions(project, target);
    const files = this._collectLogFiles().files
      .filter((f) => f.project === project && (!target || f.config === target))
      .map((f) => {
        const d = f.date;
        let label = null;
        for (const v of versions) {
          if (v.isExternal) continue;
          if (String(v.label || '').slice(0, 4) === d && path.dirname(v.path) === path.dirname(f.path)) { label = v.label; break; }
        }
        if (!label) {
          for (const v of versions) {
            if (v.isExternal && String(v.label || '').slice(0, 4) === d) { label = v.label; break; }
          }
        }
        return { path: f.path, name: f.name, date: f.date, label: label || f.date };
      });
    files.sort((a, b) => (b.date.localeCompare(a.date) || a.name.localeCompare(b.name)));
    return files;
  }

  // 日志对应的复刻输出目录：取日志路径中首个日期段（月份/MMdd）之前为基址，
  // 拼接 <月份>/<MMdd>/<模式目录>；返回复刻目录及命中的复刻产物（无匹配文件时仍给目录，供"打开文件夹"使用）
  findReplicaOutput(logPath, videoName) {
    const out = { originalDir: '', replicaDir: '', replicaFile: '' };
    if (!logPath) return out;
    const abs = path.resolve(String(logPath));
    out.originalDir = path.dirname(abs);
    const parts = abs.split(path.sep);
    let idx = parts.findIndex((p) => /^\d+月$/.test(p));
    if (idx < 0) idx = parts.findIndex((p) => /^\d{4}$/.test(p));
    if (idx < 0) return out;
    const base = parts.slice(0, idx).join(path.sep);
    const month = parts[idx];
    const day = parts[idx + 1] && /^\d{4}$/.test(parts[idx + 1]) ? parts[idx + 1] : '';
    const root = day ? path.join(base, month, day) : path.join(base, month);
    for (const mode of ['去重复刻', '原片复刻']) {
      const dir = path.join(root, mode);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      out.replicaDir = dir;
      try {
        const baseName = String(videoName || '').replace(/\.mp4$/i, '').toLowerCase();
        if (baseName) {
          const hit = fs.readdirSync(dir).find((n) => /\.mp4$/i.test(n) && (n.toLowerCase().replace(/\.mp4$/i, '') === baseName || n.toLowerCase().replace(/\.mp4$/i, '').replace(/^\d{6}改\d*-/, '') === baseName));
          if (hit) out.replicaFile = path.join(dir, hit);
        }
      } catch (e) {}
      break;
    }
    return out;
  }

  logContent(fromPath, configName) {
    if (fromPath && String(fromPath).startsWith(REPLICA_MARK)) {
      return this._replicaLogContent(String(fromPath).slice(REPLICA_MARK.length));
    }
    const baseDir = path.dirname(path.resolve(fromPath));
    const target = String(configName == null ? '' : configName).trim();
    const candidates = new Set();
    try {
      for (const f of fs.readdirSync(baseDir)) {
        if (!f.toLowerCase().endsWith('.txt')) continue;
        if (LOG_NAME_RE.test(f)) candidates.add(path.join(baseDir, f));
      }
      for (const sub of fs.readdirSync(baseDir)) {
        const d = path.join(baseDir, sub);
        if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
        if (!sub.endsWith('成片')) continue;
        for (const f of fs.readdirSync(d)) if (f.toLowerCase().endsWith('.txt') && LOG_NAME_RE.test(f)) candidates.add(path.join(d, f));
      }
    } catch (e) {}
    const files = [];
    const entries = [];
    let running = 1;
    for (const lp of [...candidates].sort()) {
      if (target && this._configNameFromLog(lp) !== target) continue;
      let text;
      try { text = readText(lp); } catch (e) { continue; }
      const lines = text.split(/\r?\n/);
      files.push({ path: lp, name: path.basename(lp), lines });
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() !== '使用片段列表：') continue;
        if (i < 1) continue;
        let name = lines[i - 1].trim();
        const m = /第\s*\d+\s*个成片\s*[：:]\s*(.+?)\s*$/.exec(name);
        if (m) name = m[1].trim().replace(/=+$/, '').trim();
        entries.push({ video: name, logPath: lp, lineStart: running + i });
      }
      running += lines.length;
    }
    return { files, entries };
  }

  // 批量检查片段路径是否存在，返回 { 原路径: true/false }
  checkExists(paths) {
    const out = {};
    const arr = Array.isArray(paths) ? paths : [];
    for (const p of arr) {
      const s = String(p == null ? '' : p).trim().replace(/^"|"$/g, '');
      if (!s) continue;
      try { out[s] = fs.existsSync(s); } catch (e) { out[s] = false; }
    }
    return out;
  }

  // 读取指定日志文件尾部 N 行
  readLogTail(filePath, nLines) {
    try {
      if (!filePath) return { ok: false, error: '缺少日志文件路径' };
      const abs = path.resolve(filePath);
      if (!fs.existsSync(abs)) return { ok: false, error: '日志文件不存在: ' + filePath };
      const n = Math.max(1, parseInt(nLines, 10) || 100);
      const text = fs.readFileSync(abs, 'utf8');
      const lines = text.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      const totalLines = lines.length;
      const tail = lines.slice(-n);
      return { ok: true, path: abs, lines: tail, totalLines, count: tail.length };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  _parseLog(logPath, text) {
    if (text == null) text = readText(logPath);
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const entries = [];
    let current = { video: '', clips: [], watermark: '', log_path: logPath };
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line === '使用片段列表：') {
        if (current.video || current.clips.length) entries.push(current);
        let name = '';
        if (idx > 0) name = lines[idx - 1];
        const m = /第\s*\d+\s*个成片\s*[：:]\s*(.+?)\s*$/.exec(name);
        if (m) name = m[1].trim().replace(/=+$/, '').trim();
        current = { video: name, clips: [], watermark: '', log_path: logPath };
        continue;
      }
      if (/^[A-Za-z]:[\\/]/.test(line) || /^\\\\/.test(line)) {
        const p = line.trim().replace(/^['"]|['"]$/g, '');
        if (p.toLowerCase().endsWith('.png')) current.watermark = p;
        else if (VIDEO_EXTS.has(path.extname(p).toLowerCase())) current.clips.push(p);
        else current.clips.push(p);
      }
    }
    if (current.video || current.clips.length) entries.push(current);
    return entries;
  }

  // 任务管理 -------------------------------------------------
  // 任务定位信息：解析任务来源（配置 TXT / 日志 TXT）供主窗口「定位至配置/日志」
  taskLocate(taskId) {
    const t = this.tasks.get(taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    const info = { ok: true, project: '', name: '', txtPath: '', logPath: '', mode: t.type === 'replica' ? 'log' : '' };
    const src = String((t.env && t.env.REPLICA_TXT) || '').trim();
    if (src) {
      // 定位前确保配置在位（strict:false：不覆盖原位已有内容）
      const fixed = this._ensureTaskTxt(t, { strict: false });
      const abs = path.resolve(fixed || src);
      info.name = path.basename(abs, path.extname(abs));
      if (this.root) {
        const rel = path.relative(this.root, abs).split(path.sep);
        if (rel.length && rel[0] !== '..') info.project = rel[0];
      }
      if (t.type === 'replica') {
        info.project = REPLICA_PROJECT; // 主窗口定位目标为虚拟复刻项目
        // 输出目录与复刻日志按提交日期推算（与脚本 Get-TaskDate 一致），模式名来自 REPLICA_MODE
        const outc = this._replicaOutInfo(t);
        if (!outc) return { ok: false, error: '缺少复刻源日志，无法定位' };
        // 复刻输出目录未生成：不允许定位（不得退回源日志日期目录）
        if (!outc.outDir || !fs.existsSync(outc.outDir) || !fs.statSync(outc.outDir).isDirectory()) {
          return { ok: false, error: '复刻成片文件夹未生成，无法定位' };
        }
        info.replicaMode = outc.mode;
        // 定位本次复刻生成的输出日志（<MMdd>-<模式名>日志.txt，取同日最新）；无日志文件同样拒绝定位
        let logFile = '';
        try {
          const pat = new RegExp('^\\d{4}-' + outc.mode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '日志\\.txt$');
          const logs = fs.readdirSync(outc.outDir).filter((n) => pat.test(n)).sort();
          if (logs.length) logFile = path.join(outc.outDir, logs[logs.length - 1]);
        } catch (e) {}
        if (!logFile) return { ok: false, error: '未找到本次复刻的日志文件，无法定位' };
        info.logPath = logFile;
      }
      else info.txtPath = abs;
    }
    // 批量任务：成片目录内优先匹配当前配置的日志 TXT
    if (t.type === 'batch' && t.outDir) {
      try {
        const hit = fs.readdirSync(t.outDir).find((n) => LOG_NAME_RE.test(n));
        if (hit) info.logPath = path.join(t.outDir, hit);
      } catch (e) {}
    }
    return info;
  }

  // 复刻任务的输出目录推算：与 旧版脚本 的 Get-TaskDate + baseDir 规则完全一致——
  // 日期用提交时刻（REPLICA_SUBMIT_TS，续跑亦注入），层级 月份/MMdd/模式名；
  // baseDir 取源日志路径中首个月份/MMdd 段之前，无日期段时回退日志所在目录
  _replicaOutInfo(t) {
    const env = (t && t.env) || {};
    const src = String(env.REPLICA_TXT || '').trim();
    const mode = String(env.REPLICA_MODE || '1') === '2' ? '去重复刻' : '原片复刻';
    if (!src) return null;
    let d = new Date();
    const ts = Number(env.REPLICA_SUBMIT_TS || 0);
    if (ts > 0) d = new Date(ts);
    const month = (d.getMonth() + 1) + '月';
    const day = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    const parts = path.resolve(src).split(path.sep);
    let idx = parts.findIndex((p) => /^\d+月$/.test(p));
    if (idx < 0) idx = parts.findIndex((p) => /^\d{4}$/.test(p));
    let base;
    if (idx > 0) base = parts.slice(0, idx).join(path.sep);
    else if (idx === 0) base = parts[0];
    else base = path.dirname(path.resolve(src));
    return { outDir: path.join(base, month, day, mode), mode };
  }

  // 复刻任务的成片输出目录：按提交日期推算复刻产物目录（月份/MMdd/模式目录）；目录不存在即明确报错「未生成」，绝不退而求其次指向源日志目录（那里是原始日志与素材）
  taskReplicaOutputDir(taskId) {
    const t = this.tasks.get(taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.type !== 'replica') return { ok: false, error: '非复刻任务' };
    const outc = this._replicaOutInfo(t);
    if (!outc) return { ok: false, error: '缺少复刻源日志' };
    if (!outc.outDir || !fs.existsSync(outc.outDir) || !fs.statSync(outc.outDir).isDirectory()) {
      return { ok: false, error: '复刻成片文件夹未生成' };
    }
    return { ok: true, dir: outc.outDir };
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
