// Video Lab 后端领域模块：设置同步、项目主流水印与项目新建/改名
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
  // 设置页保存后同步 Api 持有的配置副本；批量工作目录（batch.root）变化时重设根目录
  updateSettings(s) {
    const cfg = s || {};
    // 工作路径读 batch.root（顶层 root 只是旧锚点）
    const br = (cfg.batch && typeof cfg.batch === 'object' && typeof cfg.batch.root === 'string')
      ? cfg.batch.root.trim() : '';
    if (br && br !== this.root) this.setRoot(br);
    if (cfg.batch && typeof cfg.batch === 'object') this.config.batch = Object.assign({}, this.config.batch, cfg.batch);
    if (cfg.replica && typeof cfg.replica === 'object') this.config.replica = Object.assign({}, this.config.replica, cfg.replica);
    if (cfg.mask && typeof cfg.mask === 'object') this.config.mask = Object.assign({}, this.config.mask, cfg.mask);
    // 应用级设置（通知开关 / 备份项等）：backend 侧 _notify 等直接读 this.config，运行时改动必须同步，否则「关了通知仍在弹」直到下次重启。
    for (const k of this.constructor.APP_SETTING_KEYS) {
      if (cfg[k] !== undefined) this.config[k] = cfg[k];
    }
    if (cfg.ffmpeg_dir !== undefined) this.config.ffmpeg_dir = cfg.ffmpeg_dir;
  }

  // 水印归属校验：以本项目「主流水印」为基准做一致性判定；仅在用户启用判定时参与判断。未启用判定的项目一律放行（默认不启用，勾选后才判定）。只返回布尔值（不暴露真实路径/文件名）。
  checkWatermarkProject(project, watermarkPath) {
    const wm = String(watermarkPath || '').trim();
    try {
      if (!wm) return { inProject: true, fileMissing: false };
      const pdir = path.resolve(path.join(this.root, project));
      const wmAbs = path.isAbsolute(wm) ? path.resolve(wm) : path.resolve(pdir, wm);
      // 水印文件本身不存在 → 返回 fileMissing，前端据此阻断启动（与归属判定分离，两种错误分别提示）
      if (!fs.existsSync(wmAbs) || !fs.statSync(wmAbs).isFile()) return { inProject: false, fileMissing: true };
      const wmKey = wmAbs.toLowerCase();
      this._loadWatermarkCache();
      const cacheKey = this.root + '\u0000' + project;
      // 未启用判定：直接放行
      if (!this._wmEnabled[cacheKey]) return { inProject: true, fileMissing: false };
      if (!Object.prototype.hasOwnProperty.call(this._wmCache, cacheKey)) {
        // 本项目主流水印未固化：现场统计一次并落盘（保存前默认取配置主流作为初始值）
        this._wmCache[cacheKey] = this._computeMajorityWatermark(pdir);
        this._saveWatermarkCache();
      }
      const majority = this._wmCache[cacheKey] || '';
      // 无主流水印(项目无任何水印)放行；有则当前水印必须与其一致（路径比较大小写不敏感）
      return { inProject: !majority || wmKey === String(majority).toLowerCase(), fileMissing: false };
    } catch (e) { return { inProject: true, fileMissing: false }; }
  }

  // 读取项目主流水印设置（弹窗初始化）：main=已保存的设置（无则现场统计主流作为初始默认值）；enabled=是否启用判定
  getProjectWatermark(project) {
    try {
      if (!this.root || !project) return { ok: true, main: '', enabled: false, group: 0, groupEnabled: false };
      const pdir = path.resolve(path.join(this.root, project));
      this._loadWatermarkCache();
      const cacheKey = this.root + '\u0000' + project;
      let main = this._wmCache[cacheKey] || '';
      if (!main) main = this._computeMajorityWatermark(pdir); // 保留统计主流作初始默认值
      // 缓存里可能存的是全小写路径：磁盘上真实存在同名文件时，纠正为原始大小写并回写缓存
      if (main && main === main.toLowerCase() && fs.existsSync(main)) {
        const real = this._realCasePath(main);
        if (real) {
          main = real;
          this._wmCache[cacheKey] = real;
          this._saveWatermarkCache();
        }
      }
      return { ok: true, main, enabled: !!this._wmEnabled[cacheKey], group: parseInt(this._wmGroup[cacheKey], 10) || 0, groupEnabled: !!this._wmGroupEnabled[cacheKey] };
    } catch (e) { return { ok: false, error: String(e), main: '', enabled: false, group: 0, groupEnabled: false }; }
  }

  // 将路径各段替换为磁盘上的真实大小写（逐级向上查找同名目录/文件）
  _realCasePath(p) {
    try {
      const abs = path.resolve(p);
      const parts = abs.split(path.sep);
      let cur = parts[0] + path.sep; // 盘符保持原样
      for (let i = 1; i < parts.length; i++) {
        const seg = parts[i];
        if (!seg) continue;
        let found = '';
        try {
          const entries = fs.readdirSync(cur, { withFileTypes: true });
          const lower = seg.toLowerCase();
          for (const ent of entries) {
            if (ent.name.toLowerCase() === lower) { found = ent.name; break; }
          }
        } catch (e) {}
        cur = path.join(cur, found || seg);
      }
      return cur;
    } catch (e) { return ''; }
  }

  // 保存项目设置：更新主流水印（判定参照文件与启用标记）与默认分组数；applyToAll=true 时把本项目全部 txt（含日志）的水印行改为新水印
  setProjectWatermark(project, watermark, enabled, applyToAll, group, groupEnabled) {
    try {
      const wm = String(watermark || '').trim();
      const pdir = path.resolve(path.join(this.root, project));
      // 存储保留原始大小写的绝对路径（Windows 显示友好）；比较时另做大小写不敏感归一
      const wmStore = wm ? (path.isAbsolute(wm) ? path.resolve(wm) : path.resolve(pdir, wm)) : '';
      this._loadWatermarkCache();
      const cacheKey = this.root + '\u0000' + project;
      if (wmStore) { this._wmCache[cacheKey] = wmStore; this._wmEnabled[cacheKey] = !!enabled; }
      else {
        delete this._wmCache[cacheKey];
        delete this._wmEnabled[cacheKey]; // 未设置水印时视同不启用
      }
      // 默认分组数：启用状态 + 数值（0/非数字视为未启用）
      const g = parseInt(group, 10) || 0;
      const ge = !!groupEnabled && g > 0;
      if (ge) { this._wmGroup[cacheKey] = g; this._wmGroupEnabled[cacheKey] = true; }
      else { delete this._wmGroup[cacheKey]; delete this._wmGroupEnabled[cacheKey]; }
      this._saveWatermarkCache();
      if (applyToAll && wm && fs.existsSync(pdir) && fs.statSync(pdir).isDirectory()) {
        const replaced = this._replaceProjectWatermarks(pdir, wm);
        this._markConfigModified(); // 改动配置：清内存缓存并触发前端即时刷新
        return { ok: true, replaced };
      }
      return { ok: true, replaced: 0 };
    } catch (e) { return { ok: false, error: String(e) }; }
  }

  // 递归改写本项目目录下全部 txt 的水印行：配置 txt 替换末尾水印行（保留其余行原样），日志 txt 替换全部 .png 行
  _replaceProjectWatermarks(pdir, newWm) {
    let replaced = 0;
    const walk = (dir) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const en of entries) {
        const fp = path.join(dir, en.name);
        if (en.isDirectory()) { walk(fp); continue; }
        if (!en.isFile() || path.extname(en.name).toLowerCase() !== '.txt') continue;
        if (this._replaceWmLine(fp, newWm)) replaced++;
      }
    };
    walk(pdir);
    return replaced;
  }
  _replaceWmLine(fp, newWm) {
    let text;
    try { text = fs.readFileSync(fp, 'utf-8'); } catch (e) { return false; }
    const eol = (text.replace(/\r?\n/g, '\n').length === text.length) ? '\n' : (text.includes('\r\n') ? '\r\n' : '\n');
    const lines = text.split(/\r?\n/);
    const isLog = LOG_NAME_RE.test(path.basename(fp));
    let changed = false;
    if (isLog) {
      // 日志 txt：水印行是成片块末尾的 .png 路径行，全部替换为新水印
      for (let i = 0; i < lines.length; i++) {
        const s = lines[i].trim();
        if (!s || !/\.png$/i.test(s)) continue;
        if (lines[i] !== newWm) { lines[i] = newWm; changed = true; }
      }
    } else {
      // 配置 txt：水印行 = 最后一个 PNG 路径行（非排除/非注释）；无则追加
      let idx = -1;
      for (let i = lines.length - 1; i >= 0 && idx < 0; i--) {
        const s = lines[i].trim();
        if (!s || s.startsWith('=') || s.startsWith('-')) continue;
        if (/\.png$/i.test(s)) idx = i;
      }
      if (idx >= 0) {
        if (lines[idx] !== newWm) { lines[idx] = newWm; changed = true; }
      } else {
        if (lines.length && lines[lines.length - 1].trim()) lines.push('');
        lines.push(newWm);
        changed = true;
      }
    }
    if (!changed) return false;
    try { fs.writeFileSync(fp, lines.join(eol), 'utf-8'); } catch (e) { return false; }
    return true;
  }

  // 查找主流水印与指定水印一致的项目（归属判定升级：供保存/启动时选择目标项目）
  // 复用 watermark_cache 缓存，缺失项目才现场统计并落盘；返回项目名数组（不含复刻）
  // 若当前项目本身就以该水印为主流（共用或多个项目同时使用），归属明确、不触发弹窗
  findWatermarkProject(project, watermarkPath) {
    try {
      const wm = String(watermarkPath || '').trim();
      if (!wm || !this.root) return { hits: [] };
      const pdir = path.resolve(path.join(this.root, project));
      const wmAbs = path.isAbsolute(wm) ? path.resolve(wm) : path.resolve(pdir, wm);
      const wmKey = wmAbs.toLowerCase();
      this._loadWatermarkCache();
      const seen = new Map(); // 项目目录 -> 项目名（去重）
      for (const t of this._collectAllTxt()) {
        const pd = path.resolve(t.pdir);
        if (!seen.has(pd)) seen.set(pd, path.basename(t.pdir));
      }
      let dirty = false;
      const majorityOf = (pd, proj) => {
        const ck = this.root + '\u0000' + proj;
        if (!Object.prototype.hasOwnProperty.call(this._wmCache, ck)) {
          this._wmCache[ck] = this._computeMajorityWatermark(pd);
          dirty = true;
        }
        return this._wmCache[ck] || '';
      };
      // 当前项目自己就在用该水印：共用场景归属明确，直接放行不弹窗
      const curMk = majorityOf(pdir, project);
      if (curMk !== '' && wmKey === String(curMk).toLowerCase()) {
        if (dirty) this._saveWatermarkCache();
        return { hits: [], inOwn: true };
      }
      const hits = [];
      for (const [pd, proj] of seen) {
        if (proj === REPLICA_PROJECT) continue; // 复刻虚拟项目无配置水印
        const mk = majorityOf(pd, proj);
        if (mk !== '' && wmKey === String(mk).toLowerCase()) hits.push(proj);
      }
      if (dirty) this._saveWatermarkCache();
      return { hits };
    } catch (e) { return { hits: [] }; }
  }

  // 统计本项目主流水印：所有配置使用频次最高的水印；计数用大小写不敏感 key（Windows 路径不区分大小写），但返回保留原始大小写的路径（供前端显示与落盘）
  _computeMajorityWatermark(pdir) {
    const counts = new Map(); // key(lower) -> { n, first 原始路径 }
    for (const t of this._collectAllTxt()) {
      if (path.resolve(t.pdir) !== pdir) continue;
      let cfg;
      try { cfg = this.readConfig(t.full); } catch (e) { continue; }
      const w = String(cfg && cfg.watermark || '').trim();
      if (!w) continue;
      const absPath = path.isAbsolute(w) ? path.resolve(w) : path.resolve(pdir, w);
      const k = absPath.toLowerCase();
      const rec = counts.get(k) || { n: 0, first: absPath };
      rec.n++;
      counts.set(k, rec);
    }
    let majorityKey = '', majorityN = 0;
    for (const [k, rec] of counts) { if (rec.n > majorityN) { majorityN = rec.n; majorityKey = rec.first; } }
    return majorityKey;
  }

  // 刷新配置时预填充水印缓存：扫描当前工作目录下所有项目，缺失归属的项目补算主流，已有条目保持不动
  _warmWatermarkCache() {
    if (!this.root) return;
    try {
      this._loadWatermarkCache();
      const seen = new Map(); // 项目目录 -> 项目名（去重）
      for (const t of this._collectAllTxt()) {
        const pdir = path.resolve(t.pdir);
        if (!seen.has(pdir)) seen.set(pdir, path.basename(t.pdir));
      }
      let dirty = false;
      for (const [pdir, project] of seen) {
        const cacheKey = this.root + '\u0000' + project;
        if (Object.prototype.hasOwnProperty.call(this._wmCache, cacheKey)) continue; // 已有条目不动
        this._wmCache[cacheKey] = this._computeMajorityWatermark(pdir);
        dirty = true;
      }
      if (dirty) this._saveWatermarkCache();
    } catch (e) {}
  }

  // ── 批量项目设置（settings.db scope='batch'）：水印主流 / 启用标记 / 默认分组数 / 分组启用 ──
  // 按 root+项目 隔离，保存时只覆盖当前 root 的条目。
  _loadWatermarkCache() {
    if (!this._wmCache) this._wmCache = {};
    if (!this._wmEnabled) this._wmEnabled = {};
    if (!this._wmGroup) this._wmGroup = {};
    if (!this._wmGroupEnabled) this._wmGroupEnabled = {};
    if (this._wmCacheLoadedRoot === this.root) return;
    this._wmCacheLoadedRoot = this.root;
    this._wmCache = {};
    this._wmEnabled = {};
    this._wmGroup = {};
    this._wmGroupEnabled = {};
    if (!this._useSettings()) return;
    const prefix = this.root + '\u0000';
    const want = { watermarks: this._wmCache, enabled: this._wmEnabled, groupCounts: this._wmGroup, groupEnabled: this._wmGroupEnabled };
    try {
      const all = this._settingsStore.all('batch');
      for (const kind of ['watermarks', 'enabled', 'groupCounts', 'groupEnabled']) {
        const src = all[kind];
        if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
        // 只加载当前工作目录下的条目：换 root 后旧条目不参与，保存时自然被清理
        for (const k in src) {
          if (!Object.prototype.hasOwnProperty.call(src, k) || !k.startsWith(prefix)) continue;
          if (kind === 'groupCounts') want[kind][k] = parseInt(src[k], 10) || 0;
          else if (kind === 'enabled' || kind === 'groupEnabled') want[kind][k] = !!src[k];
          else want[kind][k] = src[k];
        }
      }
    } catch (e) {}
  }

  _saveWatermarkCache() {
    if (!this._useSettings()) return;
    // 合并保存：保留其它工作目录（root）的条目，仅覆盖当前 root 的条目，避免切换工作目录后旧 root 的设置被覆盖丢失
    const prefix = this.root + '\u0000';
    const mine = {
      watermarks: this._wmCache || {}, enabled: this._wmEnabled || {},
      groupCounts: this._wmGroup || {}, groupEnabled: this._wmGroupEnabled || {},
    };
    const store = this._settingsStore;
    try {
      const all = store.all('batch');
      store.transaction(() => {
        for (const kind of ['watermarks', 'enabled', 'groupCounts', 'groupEnabled']) {
          const merged = {};
          const src = all[kind];
          if (src && typeof src === 'object' && !Array.isArray(src)) {
            for (const k in src) {
              if (Object.prototype.hasOwnProperty.call(src, k) && !k.startsWith(prefix)) merged[k] = src[k];
            }
          }
          Object.assign(merged, mine[kind]);
          store.set('batch', kind, merged);
        }
      });
    } catch (e) {}
  }

  // ══════════════════════════════════════════════════════════════════════
  // 项目增删改（软件侧新建 / 改名）
  // ══════════════════════════════════════════════════════════════════════
  // 项目名合法性：Windows 文件名约束；前端 validateProjectName 先校验，这里再校验一次（HTTP 侧可能直接调用）。
  _validProjectName(name) {
    const n = String(name == null ? '' : name).trim();
    if (!n) return '名称不能为空';
    if (n === '.' || n === '..') return '名称不能是「.」或「..」';
    if (n.length > 64) return '名称过长（最多 64 个字符）';
    if (/[\\/:*?"<>|]/.test(n)) return '名称不能包含 \\ / : * ? " < > | 这些字符';
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f]/.test(n)) return '名称不能包含控制字符';
    if (/[. ]$/.test(n)) return '名称不能以点或空格结尾';
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(n)) return '「' + n + '」是系统保留名，请换一个';
    return '';
  }
  _projectRootOf(kind) {
    return (kind === 'mask')
      ? String((this.config && this.config.mask && this.config.mask.root) || '').trim()
      : String(this.root || '').trim();
  }
  // 从软件新建项目：在工作根下建目录 + 登记（登记后无需先放素材/TXT 即可在列表里看到）
  createProject(name, kind) {
    const k = (kind === 'mask') ? 'mask' : 'batch';
    const root = this._projectRootOf(k);
    if (!root) return { ok: false, error: (k === 'mask' ? '尚未设置遮罩工作路径' : '尚未设置工作路径') };
    const bad = this._validProjectName(name);
    if (bad) return { ok: false, error: bad };
    const n = String(name).trim();
    const dir = path.join(root, n);
    // 越权双保险：拼接后必须仍在工作根下（名字里的路径分隔符已被 _validProjectName 拦掉）
    const rel = path.relative(root, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: '名称非法' };
    let exists = false;
    try { exists = fs.existsSync(dir); } catch (e) { exists = false; }
    if (exists) return { ok: false, error: '同名项目已存在' };
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch (e) { return { ok: false, error: '创建目录失败：' + ((e && e.message) || e) }; }
    this._addProjReg(root, k, n);
    this._invalidateCaches();   // 列表缓存作废，下次读取即含新项目
    try { console.log('[project] 新建项目 ' + n + ' @ ' + root); } catch (e) {}
    return { ok: true, name: n, path: dir };
  }
  // 项目改名：改目录名 + 迁移一切以「项目名」为键的设置/缓存（否则设置会凭空丢失）
  renameProject(oldName, newName, kind) {
    const k = (kind === 'mask') ? 'mask' : 'batch';
    const root = this._projectRootOf(k);
    if (!root) return { ok: false, error: (k === 'mask' ? '尚未设置遮罩工作路径' : '尚未设置工作路径') };
    const oldN = String(oldName == null ? '' : oldName).trim();
    const newN = String(newName == null ? '' : newName).trim();
    if (!oldN) return { ok: false, error: '原项目名缺失' };
    if (oldN === newN) return { ok: true, name: newN, unchanged: true };
    const bad = this._validProjectName(newN);
    if (bad) return { ok: false, error: bad };
    const oldDir = path.join(root, oldN);
    const newDir = path.join(root, newN);
    const rel = path.relative(root, newDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: '名称非法' };
    let oldOk = false, newExists = false;
    try { oldOk = fs.existsSync(oldDir); } catch (e) { oldOk = false; }
    if (!oldOk) return { ok: false, error: '原项目目录不存在（可能已被外部删除）' };
    try { newExists = fs.existsSync(newDir); } catch (e) { newExists = false; }
    if (newExists) return { ok: false, error: '同名项目已存在' };
    // 有任务在跑/排队时拒绝改目录名：任务持有路径，改完会写错位置
    try {
      const busy = [...(this.tasks || new Map()).values()]
        .filter((t) => t && (t.status === 'running' || t.status === 'queued' || t.status === 'paused'));
      if (busy.length) return { ok: false, error: '有任务正在运行或排队，请等结束后再改名' };
    } catch (e) {}
    try { fs.renameSync(oldDir, newDir); }
    catch (e) { return { ok: false, error: '重命名目录失败：' + ((e && e.message) || e) }; }
    // ① 设置键迁移
    try {
      if (k === 'batch') {
        const oldKey = root + '\u0000' + oldN;
        const newKey = root + '\u0000' + newN;
        if (this._useSettings()) {
          const all = this._settingsStore.all('batch');
          this._settingsStore.transaction(() => {
            for (const kind2 of ['watermarks', 'enabled', 'groupCounts', 'groupEnabled']) {
              const src = all[kind2];
              if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
              if (!Object.prototype.hasOwnProperty.call(src, oldKey)) continue;
              const obj = Object.assign({}, src);
              obj[newKey] = obj[oldKey];
              delete obj[oldKey];
              this._settingsStore.set('batch', kind2, obj);
            }
          });
        }
      } else if (this._useSettings()) {
        const cur = String(this._settingsStore.get('mask', oldN, '') || '');
        if (cur) {
          this._settingsStore.set('mask', newN, cur);
          this._settingsStore.remove('mask', oldN);
        }
      }
    } catch (e) {}
    // ② 遮罩会话缓存键（cache_kv: mask_session:<项目名>）
    if (k === 'mask' && this._useDbCache()) {
      try {
        const raw = this._cacheStore.getKv('mask_session:' + oldN);
        if (raw) {
          this._cacheStore.setKv('mask_session:' + newN, raw);
          this._cacheStore.removeKv('mask_session:' + oldN);
        }
      } catch (e) {}
    }
    // ③ 项目登记表：把登记项从旧名换成新名（新建后改名的情况）
    try {
      const reg = this._loadProjReg(root, k);
      if (reg.includes(oldN)) this._saveProjReg(root, k, reg.map((x) => (x === oldN ? newN : x)));
    } catch (e) {}
    // ④ 项目设置的内存缓存按 root 一次性重载（键已变，简单可靠）
    try {
      this._wmCacheLoadedRoot = null;
      this._loadWatermarkCache();
    } catch (e) {}
    this._invalidateCaches();   // 列表/版本/日志缓存全部作废 → 前端刷新即见新名
    // 成片索引里的目录路径随项目改名全部失效：软重置，避免下一次搜索命中旧路径
    this._clipIndex = new Map();
    this._clipIndexRoot = '';
    this._clipIndexDirty = false;
    try { console.log('[project] 改名 ' + oldN + ' → ' + newN + ' @ ' + root); } catch (e) {}
    return { ok: true, name: newN, oldName: oldN, path: newDir };
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
