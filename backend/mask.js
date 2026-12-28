// Video Lab 后端领域模块：遮罩叠加领域、运行日志读取与诊断包导出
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
  // 遮罩叠加任务：payload 来自主窗口遮罩叠加模式（mode/rawDirs/videos/maskDirs/watermark/outputDir），
  // 经环境变量 MASK_* 驱动内置引擎的 mask 模块；无设置页配置组，参数随任务提交
  runMask(p) {
    const envG = this._envGuard('run_mask');
    if (envG) return envG;
    if (!this.shouldUseNodeEngine('mask')) return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验程序文件' };
    const errs = [];
    const dirs = Array.isArray(p && p.rawDirs) ? p.rawDirs.filter((d) => String(d).trim()) : [];
    if (!dirs.length) errs.push('原片文件夹');
    if (!String((p && p.outputDir) || '').trim()) errs.push('输出目录');
    const mode = parseInt(p && p.mode, 10);
    const needMask = mode === 1 || mode === 3;
    const needWm = mode === 1 || mode === 2;
    // 遮罩项可能是目录（扫描其下 .mov），也可能是用户添加的单个 .mov 文件（路径即文件本身）——
    // 文件项必须归入 MASK_MASKS（遮罩清单），若混进 MASK_MASK_DIRS 会被引擎当目录判「不存在」
    const maskDirs = [], maskFiles = [];
    if (needMask && Array.isArray(p && p.maskDirs)) {
      for (const d of p.maskDirs) {
        const v = String(d || '').trim();
        if (!v) continue;
        const rp = path.resolve(v);
        let isFile = false;
        try { isFile = fs.statSync(rp).isFile(); } catch (e) {}
        (isFile ? maskFiles : maskDirs).push(rp);
      }
    }
    if (needMask && !maskDirs.length && !maskFiles.length) errs.push('遮罩');
    if (needWm && !String((p && p.watermark) || '').trim()) errs.push('水印文件');
    if (errs.length) return { ok: false, error: '遮罩叠加配置缺失：' + errs.join('、') };
    // 勾选视频序列化：完整路径分号分隔（空=该文件夹全部）
    const pickVids = [];
    const vids = (p && p.videos) || {};
    for (const dir of Object.keys(vids)) {
      // 原片项可能是目录（名称+相对路径）或用户添加的单个视频文件（路径即文件本身）
      let dirIsFile = false;
      try { dirIsFile = fs.statSync(dir).isFile(); } catch (e) {}
      for (const name of (vids[dir] || [])) {
        if (String(name).trim()) pickVids.push(dirIsFile ? path.resolve(dir) : path.resolve(dir, name));
      }
    }
    // 任务列表标题：项目名 / 遮罩名（遮罩名按 mov 前缀去重，与遮罩主题分组口径一致）
    const maskPfx = (name) => String(name || '').replace(/\.[^.]+$/, '').replace(/[-_ ]+\d+$/, '').replace(/\d+$/, '');
    const projName = String((p && p.projectName) || '').trim() || (dirs[0] ? path.basename(dirs[0]) : '');
    const themeNames = [];
    const themeSeen = new Set();
    String((p && p.masks) || '').split(';').forEach((s) => {
      const fp = String(s).trim();
      if (!fp) return;
      const pfx = maskPfx(path.basename(fp));
      if (!themeSeen.has(pfx)) { themeSeen.add(pfx); themeNames.push(pfx); }
    });
    const title = projName + (themeNames.length ? ' / ' + themeNames.join('+') : '');
    const env = {
      MASK_MODE: String(mode || 1),
      MASK_RAW_DIRS: dirs.map((d) => path.resolve(d)).join(';'),
      MASK_VIDEOS: pickVids.join(';'),
      MASK_MASK_DIRS: maskDirs.join(';'),
      MASK_MASKS: [String((p && p.masks) || '').trim(), maskFiles.join(';')].filter((x) => x).join(';'),
      MASK_WATERMARK: needWm ? path.resolve(p.watermark) : '',
      MASK_OUTPUT_DIR: path.resolve(p.outputDir),
      MASK_PROJECT_NAME: String((p && p.projectName) || '').trim(),
      MASK_SUFFIX_MARK: String((p && p.suffix) || '').trim(),
      MASK_LOG_DIR: String((p && p.logDir) || '').trim(),
      MASK_WATERMARK_ALPHA: this._maskWmAlphaString(p && p.watermarkAlpha),
      MASK_SUBMIT_TS: String(Date.now()),
    };
    Object.assign(env, this._cacheEnvBase());
    const task = this._enqueueTask(this._createTask('mask', title, env, dirs[0]));
    return { ok: true, taskId: task.id };
  }

  // 前端异常上报：界面报错若不落盘，事后无从回溯 —— 统一落进错误日志（与引擎失败同一份）。payload: { kind, msg, stack, where, href }
  reportUiError(p) {
    try {
      const o = (p && typeof p === 'object') ? p : {};
      const kind = String(o.kind || 'exception');
      // 不截断：stack 全文入 data，超长由 briefData 分片多行承载；摘要取首行（formatLine 会折叠换行，此处显式取首行保扫读）
      const msg = String(o.msg || o.message || '');
      const stack = String(o.stack || '');
      const where = String(o.where || '').slice(0, 80);
      const href = String(o.href || '').slice(0, 240);
      // 前端可带当前任务 id（logbootstrap 的 vlSetTaskId）：排查时前端异常能与任务日志串起来
      const taskId = String(o.taskId || '').slice(0, 80);
      // ── 用户操作与界面提示也落日志 ──
      //   界面动作/提示（非异常）记 kind=action；level=error 的额外记一条，便于按错误筛选。
      if (kind === 'action') {
        const action = String(o.action || 'ui.action').slice(0, 60);
        const level = String(o.level || 'info').toLowerCase();
        const text = (msg || '').slice(0, 400);
        const info = {
          level,
          where: where || undefined,
          taskId: taskId || undefined,
          ctx: (o.ctx && typeof o.ctx === 'object') ? this._briefUiCtx(o.ctx) : undefined,
        };
        // ⚠ 级别必须体现在 **verb** 上：runlog.logEvent 只按 verb 查级别表，data.level 形同虚设。
        //   UIA = 普通操作（info，进 app 日志）· ERR = 需要排查（error，进 error 日志）。
        //   分开是为了不冲淡 error 文件 —— 它保留 30 天，且是排查时第一个要看的东西。
        info.src = 'ui-action';
        this._lg(level === 'error' ? 'ERR' : 'UIA', action, text, info);
        return { ok: true };
      }
      this._lg('UI', kind === 'rejection' ? 'ui.rejection' : 'ui.exception',
        (msg || '前端异常（无错误消息）').split('\n')[0] + (where ? ' @ ' + where : ''),
        { where, href, stack, taskId: taskId || undefined, ctx: (o.ctx && typeof o.ctx === 'object') ? o.ctx : undefined });
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  /** 界面动作的上下文：只留标量字段并限长（对象会被 formatLine 折行淹没，也可能含长路径） */
  _briefUiCtx(ctx) {
    const out = {};
    let n = 0;
    for (const k in ctx) {
      if (n >= 6) break;
      const v = ctx[k];
      if (v == null || typeof v === 'object') continue;
      const t = String(v);
      if (!t) continue;
      out[k] = t.slice(0, 60);
      n++;
    }
    return out;
  }

  // ── 日志体系 ──
  /** 运行日志读取（排查视图）：app/error/engine 三类 + lvl/mod 过滤（透传 runlog.readLog） */
  readLog(o) {
    try {
      return this._ensureRunLog().readLog(o || {});
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }
  getLogLevel() {
    try {
      const log = this._ensureRunLog();
      return { ok: true, level: log.getLevel(), persisted: this.getAppSetting('log_level', '') || '' };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }
  /** 级别运行时切换（排查临时切 debug）。**同时持久化**（settings.db scope='app'），
   *  重启后由 _restoreLogLevel 恢复 —— 否则只在本会话生效，排查一次就要重切一次。 */
  setLogLevel(lvl) {
    try {
      const log = this._ensureRunLog();
      log.setLevel(String(lvl));
      const level = log.getLevel();
      try { if (this._useSettings() && this._settingsStore) this._settingsStore.set('app', 'log_level', level); } catch (e) {}
      this._lg('CFG', 'log.level', '日志级别切换 · ' + level, { level });
      return { ok: true, level };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }
  /** 启动后台恢复持久化级别（由空闲队列调用，不在启动关键路径上）：
   *  设置库里存过就恢复，让「切到 debug 排查」在重启后依然生效。 */
  _restoreLogLevel() {
    try {
      const saved = String(this.getAppSetting('log_level', '') || '').trim();
      if (!saved) return;
      const log = this._ensureRunLog();
      if (log.getLevel() === saved) return;
      log.setLevel(saved);
      this._lg('CFG', 'log.level', '日志级别已按持久化设置恢复 · ' + log.getLevel(), { level: log.getLevel() });
    } catch (e) {}
  }
  /** 一键诊断包：该任务相关的 app/error/engine 行 + env 快照 + 任务标记 + 产物清单 → 单个 txt。
   *  包内含本机路径 → 文件头附提示（外发前自行打码）。 */
  // 诊断包路径打码（外发前用）：只保留**文件名**，盘符与各级目录一律折叠 ——
  // 目录名、盘符、任务名都可能含业务信息，而排查只需知道"是哪个文件"。
  // 例：`<工作根>\项目名\9月\0927\配置.txt` → `<路径>\配置.txt`。
  _maskDiagPaths(text) {
    const s = String(text == null ? '' : text);
    return s
      .replace(/[A-Za-z]:\\+(?:[^\\/:*?"<>|\r\n]+\\+)*[^\\/:*?"<>|\r\n]*/g, (m) => {
        const segs = m.split(/\\+/).filter(Boolean);
        const base = segs.length ? segs[segs.length - 1] : '';
        return base ? '<路径>\\' + base : '<路径>';
      })
      .replace(/\\\\[^\\/\s"',]+\\[^\\/\s"',\\]+/g, (m) => {
        const segs = m.split(/\\+/).filter(Boolean);
        const base = segs.length ? segs[segs.length - 1] : '';
        return base ? '<路径>\\' + base : '<路径>';
      });
  }

  /** 全局现场包：没有可用任务时的诊断导出。 */
  _exportGlobalDiagPack(opts) {
    try {
      const since = Date.now() - 24 * 60 * 60 * 1000;
      const parts = [];
      parts.push('Video Lab 诊断包（全局现场）');
      parts.push('生成时间: ' + new Date().toLocaleString());
      parts.push('');
      parts.push('════ 环境快照（已脱敏）════');
      try { parts.push(this._ensureRunLog().scrub(JSON.stringify(this._envBrief({}), null, 1))); } catch (e) { parts.push('(取不到)'); }
      parts.push('');
      parts.push('════ 最近任务（最多 30 条）════');
      try {
        const list = Array.from(this.tasks.values())
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 30);
        parts.push(list.length ? list.map((t) => [
          String(t.id || '').slice(0, 40), String(t.type || ''), String(t.status || ''),
          new Date(t.createdAt || 0).toLocaleString(),
          t.endedAt ? new Date(t.endedAt).toLocaleString() : '进行中',
          String(t.title || '').slice(0, 40),
        ].join(' · ')).join('\n') : '(无任务)');
      } catch (e) { parts.push('(取不到)'); }
      parts.push('');
      const ro = { tail: 20000, maxBytes: 16 * 1024 * 1024 };
      for (const name of ['app', 'error', 'engine']) {
        let r = null;
        try { r = this._ensureRunLog().readLog(Object.assign({ file: name }, ro)); } catch (e) {}
        parts.push('════ ' + name + '-*.log 尾部（' + (r && r.lines ? r.lines.length : 0) + ' 行）════');
        parts.push(r && r.lines && r.lines.length ? r.lines.join('\n') : '(无)');
        parts.push('');
      }
      try {
        const all = this._ensureRunLog().readLog({ file: 'app', tail: 60000, maxBytes: 32 * 1024 * 1024 });
        const toTs = (ln) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\.(\d{3})/.exec(ln);
          return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime() : 0;
        };
        const uiLines = (all.lines || [])
          .filter((ln) => ln.indexOf('"verb":"UIA"') >= 0 && toTs(ln) >= since).slice(-5000);
        parts.push('════ 近 24 小时用户操作时间线（' + uiLines.length + ' 行）════');
        parts.push(uiLines.length ? uiLines.join('\n') : '(无)');
        parts.push('');
      } catch (e) {}
      const dir = path.join(this._ensureRunLog().getDir(), '..', 'diag');
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e2) {}
      const file = path.join(dir, 'diag-global-' + Date.now().toString(36) + (opts && opts.maskPaths ? '-masked' : '') + '.txt');
      const body = (opts && opts.maskPaths) ? this._maskDiagPaths(parts.join('\n')) : parts.join('\n');
      fs.writeFileSync(file, body, 'utf8');
      this._lg('SYS', 'diag.export', '导出诊断包 · 全局现场'
        + (opts && opts.maskPaths ? ' · 路径已打码' : '') + ' · ' + path.basename(file),
        { path: file, masked: !!(opts && opts.maskPaths), scope: 'global' });
      return { ok: true, path: file, masked: !!(opts && opts.maskPaths), scope: 'global' };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  // 按时间范围导出反馈包，逐日保留原始日志文件
  _exportRangeDiagPack(range, opts) {
    try {
      const rl = this._ensureRunLog();
      const o = opts || {};
      const logDir = rl.getDir();
      const DAYS = { today: 1, '3d': 3, '7d': 7, all: 0 };
      const days = DAYS[range] != null ? DAYS[range] : 1;
      // 只收录 app / error / engine 三类日志
      const RE = /^(app|error|engine)-(\d{4}-\d{2}-\d{2})(?:-\d+)?\.log(?:\.gz)?$/;
      let cutoff = null;
      if (days) {
        const t = new Date();
        cutoff = new Date(t.getFullYear(), t.getMonth(), t.getDate() - (days - 1));
      }
      const picked = [];
      let names = [];
      try { names = fs.readdirSync(logDir); } catch (e) {}
      for (const n of names) {
        const m = RE.exec(n);
        if (!m) continue;
        if (cutoff) {
          const d = new Date(+m[2].slice(0, 4), +m[2].slice(5, 7) - 1, +m[2].slice(8, 10));
          if (!(d >= cutoff)) continue;
        }
        picked.push({ name: n, day: m[2], size: 0 });
      }
      picked.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.name.localeCompare(b.name)));
      for (const f of picked) {
        try { f.size = fs.statSync(path.join(logDir, f.name)).size; } catch (e) {}
      }
      // 日志读一次，既用于生成包内任务索引也用于打包
      const zlib = require('node:zlib');
      const loaded = [];
      let failed = 0;
      for (const f of picked) {
        try {
          let buf = fs.readFileSync(path.join(logDir, f.name));
          if (/\.gz$/i.test(f.name)) { try { buf = zlib.gunzipSync(buf); } catch (e2) {} }
          loaded.push({ f, buf });
        } catch (e) { failed++; }
      }
      // 任务索引取自包内 app 日志的 task.* 事件
      const tMap = new Map();
      for (const it of loaded) {
        if (!/^app-/.test(it.f.name)) continue;
        for (const ln of it.buf.toString('utf8').split('\n')) {
          const m = /\btask\.(\w+)\s+(.+?)\s+·\s+\{/.exec(ln);
          if (!m) continue;
          const id = (/"(?:taskId|id)":"(task_[^"]+)"/.exec(ln) || [])[1];
          if (!id) continue;
          let e = tMap.get(id);
          if (!e) { e = { n: 0, ev: m[1], msg: m[2] }; tMap.set(id, e); }
          e.n++;
          if (m[1] === 'start') { e.ev = 'start'; e.msg = m[2]; }
        }
      }
      const tIdx = [...tMap.entries()].map(([id, e]) =>
        '  ' + id + ' · ' + e.n + ' 条记录 · ' + e.ev + ' · ' + String(e.msg || '').slice(0, 46));

      const head = [];
      head.push('Video Lab 问题反馈包');
      head.push('生成时间: ' + new Date().toLocaleString());
      head.push('日志范围: ' + (range === 'all' ? '全部' : range === 'today' ? '今天' : '近 ' + days + ' 天')
        + '（命中 ' + picked.length + ' 个文件）');
      head.push('');
      head.push('════ 本机概况（设置项，敏感字段已剔除）════');
      try {
        const st = this._settingsStore ? this._settingsStore.all('app') : {};
        const safe = {};
        for (const k of Object.keys(st)) {
          if (/token|secret|password/i.test(k)) continue;
          safe[k] = st[k];
        }
        head.push(rl.scrub(JSON.stringify(safe, null, 1).slice(0, 8000)));
      } catch (e) { head.push('(取不到)'); }
      head.push('');
      head.push('════ 包内任务（' + tIdx.length + ' 个）════');
      head.push(tIdx.length ? tIdx.join('\n') : '（本次范围内没有任务日志）');
      head.push('');
      head.push('════ 包内文件索引 ════');
      head.push('app-* 运行事件流（一行一事）· error-* warn/error 索引行');
      head.push('engine-* 引擎 stdout/stderr（含 ffmpeg 行）· task-* 任务标记与产物归属');
      head.push('');
      head.push(picked.length ? picked.map((f) => '  ' + f.name + '  ' + rl.humanSize(f.size)).join('\n') : '（该范围内没有日志文件）');

      const entries = [{ name: '概况.txt', data: head.join('\n') }];
      const { zip } = require(path.join(APP_ROOT, 'engines', 'base', 'zipwriter.js'));
      for (const it of loaded) {
        entries.push({ name: '日志/' + it.f.name.replace(/\.gz$/i, ''), data: it.buf });
      }
      const zipBuf = zip(entries);
      const t = new Date();
      const tag = range === 'all' ? '全部' : range === 'today' ? '今日' : '近' + days + '天';
      const dflt = 'VideoLab-' + tag + '记录-' + t.getFullYear()
        + String(t.getMonth() + 1).padStart(2, '0') + String(t.getDate()).padStart(2, '0') + '.zip';
      const outPath = String(o.outPath || '').trim() || path.join(logDir, '..', 'diag', dflt);
      try { fs.mkdirSync(path.dirname(outPath), { recursive: true }); } catch (e) {}
      fs.writeFileSync(outPath, zipBuf);
      this._lg('SYS', 'diag.export', '导出问题反馈包 · ' + tag + ' · ' + picked.length + ' 个文件 · '
        + rl.humanSize(zipBuf.length) + (failed ? ' · ' + failed + ' 个读取失败' : ''),
        { path: outPath, files: picked.length, bytes: zipBuf.length });
      return { ok: true, path: outPath, files: picked.length, days: days, bytes: zipBuf.length };
    } catch (e) {
      const msg = String((e && e.message) || e);
      try { this._lg('SYS', 'diag.export', '导出问题反馈包失败 · ' + msg, { error: msg, range }); } catch (e2) {}
      return { ok: false, error: msg };
    }
  }

  exportDiagPack(id, opts) {
    // 按范围导出（界面的「问题反馈包」用）
    // ⚠ 判断必须放在 try 之外：本方法块内有 `const opts` 声明，块内任意位置读参数都会撞 TDZ
    const range = opts && opts.range;
    if (range) {
      try { return this._exportRangeDiagPack(range, opts); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    }
    try {
      let t = id ? this.tasks.get(id) : null;
      if (!t && !id) {
        // 留空 = 最近一个失败/中断/停止任务（按结束时间降序）
        for (const t2 of this.tasks.values()) {
          if (!['error', 'interrupted', 'stopped'].includes(t2.status)) continue;
          if (!t || (t2.endedAt || 0) > (t.endedAt || 0)) t = t2;
        }
      }
      // 无可用任务时导出全局现场包；指定了 id 但任务不存在则按原样报错
      if (id && !t) return { ok: false, error: '任务不存在' };
      if (!t) return this._exportGlobalDiagPack(opts);
      id = t.id;
      // ⚠ 刻意不叫 opts：块级 const 会遮蔽同名参数，且从块起始就进入 TDZ
      const readOpts = { grep: id, tail: 20000, maxBytes: 16 * 1024 * 1024 };
      const app = this._ensureRunLog().readLog(Object.assign({ file: 'app' }, readOpts));
      const error = this._ensureRunLog().readLog(Object.assign({ file: 'error' }, readOpts));
      const engine = this._ensureRunLog().readLog(Object.assign({ file: 'engine' }, readOpts));
      const marker = this._loadMarker(t);
      const outs = Array.isArray(marker && marker.videos) ? marker.videos : [];
      const parts = [];
      parts.push('Video Lab 诊断包');
      parts.push('生成时间: ' + new Date().toLocaleString());
      parts.push('任务: ' + id + ' · ' + t.type + ' · ' + String(t.title || '').slice(0, 80) + ' · 状态 ' + t.status);
      parts.push('');
      parts.push('════ 任务 env 快照（已脱敏）════');
      parts.push(this._ensureRunLog().scrub(JSON.stringify(this._envBrief(t.env), null, 1)));
      parts.push('');
      parts.push('════ 任务标记（产物归属）════');
      parts.push(marker ? this._ensureRunLog().scrub(JSON.stringify(marker, null, 1).slice(0, 20000)) : '(无)');
      parts.push('');
      parts.push('════ 产物清单（' + outs.length + ' 个文件）════');
      parts.push(JSON.stringify(this._describeForLog(outs), null, 1));
      parts.push('');
      for (const [name, r] of [['app', app], ['error', error], ['engine', engine]]) {
        parts.push('════ ' + name + '-*.log 中与该任务相关的行（' + (r.lines ? r.lines.length : 0) + ' 行，窗口内）════');
        parts.push(r.lines && r.lines.length ? r.lines.join('\n') : '(无匹配行)');
        parts.push('');
      }
      // ── 用户操作时间线（含不带 taskId 的界面动作）──
      // 按任务时间窗收录界面动作，带不带 taskId 都算相关。
      try {
        const since = Number(t.startedAt || t.createdAt || 0) - 30 * 60 * 1000;   // 前置 30 分钟：覆盖操作前的准备
        const until = Number(t.endedAt || Date.now()) + 30 * 60 * 1000;
        const all = this._ensureRunLog().readLog({ file: 'app', tail: 60000, maxBytes: 32 * 1024 * 1024 });
        const toTs = (ln) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\.(\d{3})/.exec(ln);
          return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime() : 0;
        };
        const uiLines = (all.lines || []).filter((ln) => {
          if (ln.indexOf('"verb":"UIA"') < 0) return false;   // 只要界面动作（UIA）
          const ts = toTs(ln);
          return ts >= since && ts <= until;
        }).slice(-3000);
        parts.push('════ 用户操作时间线（' + uiLines.length + ' 行 · ' + new Date(since).toLocaleString() + ' ~ ' + new Date(until).toLocaleString() + ' · 含无 taskId 的动作）════');
        parts.push(uiLines.length ? uiLines.join('\n') : '(无匹配行)');
        parts.push('');
      } catch (e) { /* 时间线取不到不影响其余段落 */ }
      const dir = path.join(this._ensureRunLog().getDir(), '..', 'diag');
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e2) {}
      const file = path.join(dir, 'diag-' + String(id).replace(/[^\w-]/g, '') + '-' + Date.now().toString(36) + (opts && opts.maskPaths ? '-masked' : '') + '.txt');
      // 路径打码：整包统一处理一次（日志行 / env 快照 / 产物清单都含路径）
      const body = (opts && opts.maskPaths) ? this._maskDiagPaths(parts.join('\n')) : parts.join('\n');
      fs.writeFileSync(file, body, 'utf8');
      this._lg('SYS', 'diag.export', '导出诊断包 · ' + t.type + (opts && opts.maskPaths ? ' · 路径已打码' : '') + ' · ' + path.basename(file), { id, path: file, masked: !!(opts && opts.maskPaths) });
      return { ok: true, path: file, masked: !!(opts && opts.maskPaths) };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  // 遮罩水印透明度解析：任务传入值优先，其次设置页配置；留空/非法回退脚本默认 0.3
  _maskWmAlphaString(v) {
    let raw = (v == null || String(v).trim() === '') ? this.config.mask.watermark_alpha : v;
    const n = parseFloat(String(raw == null ? '' : raw));
    if (!(n >= 0.05 && n <= 1)) return '0.3';
    return String(n);
  }

  // 断点续跑：失败/中断/停止的遮罩叠加任务，仅续跑失败成片（MASK_ONLY_NAMES 过滤），不删已成功产物
  continueMask(id) {
    const envG = this._envGuard('continue_mask');
    if (envG) return envG;
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status !== 'error' && t.status !== 'interrupted' && t.status !== 'stopped') return { ok: false, error: '仅失败/中断/停止的任务可继续制作' };
    if (t.type !== 'mask') return { ok: false, error: '仅遮罩叠加任务支持继续制作' };
    const failNames = new Set();
    if (Array.isArray(t.failedVideos)) {
      for (const f of t.failedVideos) if (f && f.name) failNames.add(f.name);
    }
    if (!failNames.size) {
      for (const ln of (t.log || [])) {
        const m = /❌ 失败成片：([^|]+)/.exec(String(ln));
        if (m) failNames.add(String(m[1]).trim());
      }
    }
    if (!failNames.size) return { ok: false, error: '没有发现需要续跑的成片，请检查任务日志' };
    const namesArr = [...failNames].filter(Boolean);
    const env = Object.assign({}, t.env || {});
    env.MASK_ONLY_NAMES = namesArr.join(';');
    env.MASK_SUBMIT_TS = String(Date.now());
    if (!env.MASK_RAW_DIRS) return { ok: false, error: '原任务缺少原片文件夹信息，无法继续制作' };
    // 续写进原输出目录
    try {
      const realOut = String(t.outDir || '').trim();
      if (realOut && fs.existsSync(realOut)) env.MASK_OUTPUT_DIR = realOut;
    } catch (e) {}
    // 与批量一致：续跑沿用原任务
    this._markRunStop(t);
    t.env = env;
    t.status = 'queued';
    t.paused = false;
    t.endedAt = null;
    t.failReason = '';
    t.failedVideos = [];
    this._taskLog(t, '[继续制作] 补做 ' + namesArr.length + ' 个成片');
    this._enqueueTask(t);
    return { ok: true, taskId: t.id, count: namesArr.length };
  }

  // 遮罩主题组前缀：与前端 maskGroupPrefix 一致（去扩展名、去尾部序号），徽章与右栏分组口径统一
  _maskThemePrefix(name) {
    let s = String(name || '').replace(/\.[^.]+$/, '');
    s = s.replace(/[-_ ]+\d+$/, '').replace(/\d+$/, '');
    return s;
  }

  // 单次遍历项目目录同时算出 themes（一级子目录中直接含 .mov 的目录名）与
  // themeCount（全目录 mov 名称前缀去重数），每个目录只读一次。
  _maskProjectStatsSync(pdir) {
    const themes = [];
    const seenPrefix = new Set();
    const countMovs = (ents, d) => {
      for (const en of ents) {
        if (en.isDirectory() && en.name === '已完成') continue; // 与右栏主题列表同口径：旧脚本产物目录不参与计数
        const full = path.join(d, en.name);
        if (en.isDirectory()) {
          let sub = [];
          try { sub = fs.readdirSync(full, { withFileTypes: true }); } catch (e) { continue; }
          countMovs(sub, full);
        } else if (/\.mov$/i.test(en.name)) seenPrefix.add(this._maskThemePrefix(en.name));
      }
    };
    let ents = [];
    try { ents = fs.readdirSync(pdir, { withFileTypes: true }); } catch (e) { return { themes, themeCount: 0 }; }
    for (const en of ents) {
      if (!en.isDirectory()) {
        if (/\.mov$/i.test(en.name)) seenPrefix.add(this._maskThemePrefix(en.name));
        continue;
      }
      const subDir = path.join(pdir, en.name);
      let sub = [];
      try { sub = fs.readdirSync(subDir, { withFileTypes: true }); } catch (e) { continue; }
      if (sub.some((s) => !s.isDirectory() && /\.mov$/i.test(s.name))) themes.push(en.name);
      if (en.name !== '已完成') countMovs(sub, subDir);
    }
    themes.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    return { themes, themeCount: seenPrefix.size };
  }

  async _maskProjectStatsAsync(pdir) {
    const themes = [];
    const seenPrefix = new Set();
    const countMovs = async (ents, d) => {
      for (const en of ents) {
        if (en.isDirectory() && en.name === '已完成') continue;
        const full = path.join(d, en.name);
        if (en.isDirectory()) {
          let sub = [];
          try { sub = await fs.promises.readdir(full, { withFileTypes: true }); } catch (e) { continue; }
          await countMovs(sub, full);
        } else if (/\.mov$/i.test(en.name)) seenPrefix.add(this._maskThemePrefix(en.name));
      }
    };
    let ents = [];
    try { ents = await fs.promises.readdir(pdir, { withFileTypes: true }); } catch (e) { return { themes, themeCount: 0 }; }
    for (const en of ents) {
      if (!en.isDirectory()) {
        if (/\.mov$/i.test(en.name)) seenPrefix.add(this._maskThemePrefix(en.name));
        continue;
      }
      const subDir = path.join(pdir, en.name);
      let sub = [];
      try { sub = await fs.promises.readdir(subDir, { withFileTypes: true }); } catch (e) { continue; }
      if (sub.some((s) => !s.isDirectory() && /\.mov$/i.test(s.name))) themes.push(en.name);
      if (en.name !== '已完成') await countMovs(sub, subDir);
    }
    themes.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    return { themes, themeCount: seenPrefix.size };
  }

  // 遮罩叠加项目素材只读扫描：仅扫描遮罩叠加独立工作路径（设置-遮罩叠加 配置）。
  listMaskProjects() {
    // 仅使用遮罩叠加独立工作路径（不允许复用批量项目管理路径）
    const root = (this.config && this.config.mask && String(this.config.mask.root || '').trim());
    if (!root) return [];
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return []; }
    // 一级目录名集合（含空目录）—— 供核验项目登记表：遮罩列表会遍历目录，所以「登记项是否还存在」的核验在这里是零额外 IO 的（外部删除 → 下次即摘除）
    const dirNames = new Set();
    for (const en of entries) if (en.isDirectory()) dirNames.add(en.name);
    // 遮罩侧的项目登记表：软件内新建、暂无素材的项目（详见 _projRegKey 上方说明）
    const regNames = this._loadProjReg(root, 'mask');
    const regAlive = regNames.filter((n) => dirNames.has(n));
    if (regAlive.length !== regNames.length) this._saveProjReg(root, 'mask', regAlive);
    const regSet = new Set(regAlive);
    for (const en of entries) {
      if (!en.isDirectory()) continue;
      const pdir = path.join(root, en.name);
      const { themes, themeCount } = this._maskProjectStatsSync(pdir);
      // 纳入条件：项目内有遮罩主题子文件夹，或任意位置（含根目录）存在 .mov 主题素材；或者它是软件内新建并登记过的空项目（保证「添加新项目」后立刻可见）
      const isEmptyProject = !themes.length && themeCount === 0;
      if (!isEmptyProject || regSet.has(en.name)) out.push({ name: en.name, path: pdir, themes, themeCount, isEmptyProject });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
  }

  // 异步版：与 listMaskProjects 同结构，使用 fs.promises.readdir，供 IPC 优先调用
  async listMaskProjectsAsync() {
    const root = (this.config && this.config.mask && String(this.config.mask.root || '').trim());
    if (!root) return [];
    const out = [];
    let entries = [];
    try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch (e) { return []; }
    const dirNames = new Set();
    for (const en of entries) if (en.isDirectory()) dirNames.add(en.name);
    const regNames = this._loadProjReg(root, 'mask');
    const regAlive = regNames.filter((n) => dirNames.has(n));
    if (regAlive.length !== regNames.length) this._saveProjReg(root, 'mask', regAlive);
    const regSet = new Set(regAlive);
    for (const en of entries) {
      if (!en.isDirectory()) continue;
      const pdir = path.join(root, en.name);
      const { themes, themeCount } = await this._maskProjectStatsAsync(pdir);
      const isEmptyProject = !themes.length && themeCount === 0;
      if (!isEmptyProject || regSet.has(en.name)) out.push({ name: en.name, path: pdir, themes, themeCount, isEmptyProject });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
  }

  // 扫描目录下视频/遮罩素材（含子文件夹），返回 { name, sub, dur }；时长异步探测
  _listMaskMedia(dir, exts) {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs)) return Promise.resolve([]);
    // 单文件（用户通过「添加文件或文件夹」添加的单个视频文件）：扩展名匹配则返回该文件
    try {
      const st = fs.statSync(abs);
      if (st.isFile()) {
        if (!exts.has(path.extname(abs).toLowerCase())) return Promise.resolve([]);
        return this._maskMediaInfo(abs).then((r) => [{ name: path.basename(abs), sub: '', dur: r && r.duration > 0 ? r.duration : 0 }]);
      }
    } catch (e) { return Promise.resolve([]); }
    const items = [];
    const walk = (d, rel) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const en of ents) {
        if (en.name === '已完成') continue; // 旧脚本妥协产物目录不参与展示
        const full = path.join(d, en.name);
        if (en.isDirectory()) walk(full, rel ? rel + '/' + en.name : en.name);
        else if (exts.has(path.extname(en.name).toLowerCase())) items.push({ full, name: en.name, sub: rel || '' });
      }
    };
    walk(abs, '');
    items.sort((a, b) => (a.sub === b.sub ? a.name.localeCompare(b.name, 'zh-CN') : a.sub.localeCompare(b.sub, 'zh-CN')));
    return this._runWithLimit(items, (it) => this._maskMediaInfo(it.full).then((r) => ({ name: it.name, sub: it.sub, dur: r && r.duration > 0 ? r.duration : 0 })), 6);
  }

  listMaskVideos(dir) { return this._listMaskMedia(dir, new Set(['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm', '.flv'])); }

  listMaskMasks(dir) { return this._listMaskMedia(dir, new Set(['.mov'])); }

  // 解析 .lnk 快捷方式目标（单个）；非快捷方式/解析失败返回空串
  resolveShortcut(p) {
    if (!p || !/\.lnk$/i.test(p)) return '';
    const m = this._resolveShortcutTargets([p]);
    return (m && m[p]) ? String(m[p]) : '';
  }

  // 统一添加入口（原片/遮罩侧「添加文件或文件夹」）：接受 快捷方式 / 视频文件 / 文件夹，
  // 快捷方式先解析目标，再按类型返回；原片=mp4 等视频，遮罩=mov。返回 { type: 'dir'|'file', path } 或 { error }
  maskAddSource(side, p) {
    if (!p) return { error: '空路径' };
    let target = String(p);
    if (/\.lnk$/i.test(target)) {
      target = this.resolveShortcut(target);
      if (!target) return { error: '快捷方式无效（无法解析目标）' };
    } else {
      target = this._resolveExistingPath(target);
    }
    try {
      const st = fs.statSync(target);
      if (st.isDirectory()) return { type: 'dir', path: target };
      if (st.isFile()) {
        const ext = path.extname(target).toLowerCase();
        const okExt = side === 'theme' ? ['.mov'] : ['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm', '.flv'];
        if (okExt.indexOf(ext) < 0) return { error: side === 'theme' ? '遮罩仅支持 .mov 文件' : '不支持的文件类型' };
        return { type: 'file', path: target };
      }
      return { error: '无法识别该路径' };
    } catch (e) { return { error: '路径不存在' }; }
  }

  _maskRawDirKey(d) { return String(d).replace(/[\\/]+$/, '').toLowerCase(); }

  _maskRawDirsResult(hitDirs) {
    return hitDirs
      .map((d) => ({ path: d, name: path.basename(d) || String(d) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  // 单次 readdir 同时判定「本目录含 .mp4」/「下探子目录」/「收集 .lnk」，消除先 hasMp4 再 walk 的双重遍历
  _walkMaskRawDirsSync(d, hitDirs, hitKeys, lnks) {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((en) => en.isFile() && /\.mp4$/i.test(en.name))) {
      const k = this._maskRawDirKey(d);
      if (!hitKeys[k]) { hitKeys[k] = 1; hitDirs.push(d); }
    }
    for (const en of ents) {
      const full = path.join(d, en.name);
      if (en.isDirectory()) this._walkMaskRawDirsSync(full, hitDirs, hitKeys, lnks);
      else if (en.isFile() && path.extname(en.name).toLowerCase() === '.lnk') lnks.push(full);
    }
  }

  async _walkMaskRawDirsAsync(d, hitDirs, hitKeys, lnks) {
    let ents = [];
    try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((en) => en.isFile() && /\.mp4$/i.test(en.name))) {
      const k = this._maskRawDirKey(d);
      if (!hitKeys[k]) { hitKeys[k] = 1; hitDirs.push(d); }
    }
    for (const en of ents) {
      const full = path.join(d, en.name);
      if (en.isDirectory()) await this._walkMaskRawDirsAsync(full, hitDirs, hitKeys, lnks);
      else if (en.isFile() && path.extname(en.name).toLowerCase() === '.lnk') lnks.push(full);
    }
  }

  // 原片默认扫描：递归收集项目下所有含 mp4 的文件夹（以 mp4 所在文件夹为单位分组，不跳过任何目录；根目录含 mp4 也计入）
  scanMaskRawDirs(dir) {
    const abs = path.resolve(this._resolveExistingPath(dir));
    const hitDirs = [];
    const hitKeys = {};
    const addHit = (d) => { const k = this._maskRawDirKey(d); if (!hitKeys[k]) { hitKeys[k] = 1; hitDirs.push(d); } };
    const lnks = [];
    if (!fs.existsSync(abs)) return [];
    this._walkMaskRawDirsSync(abs, hitDirs, hitKeys, lnks);
    // .lnk 快捷方式：解析目标目录并递归扫描其内容；目标路径/文件夹已存在则跳过
    if (lnks.length) {
      const map = this._resolveShortcutTargets(lnks);
      for (const l of lnks) {
        const t = map[l];
        if (!t) continue;
        const target = String(t).trim();
        if (!target) continue;
        try { if (!fs.statSync(target).isDirectory()) continue; } catch (e) { continue; }
        if (hitKeys[this._maskRawDirKey(target)]) continue; // 目标已存在 → 跳过
        addHit(target);
        this._walkMaskRawDirsSync(target, hitDirs, hitKeys, lnks);
      }
    }
    return this._maskRawDirsResult(hitDirs);
  }

  // 异步版：与 scanMaskRawDirs 同返回结构，使用 fs.promises.readdir
  async scanMaskRawDirsAsync(dir) {
    const abs = path.resolve(this._resolveExistingPath(dir));
    const hitDirs = [];
    const hitKeys = {};
    const addHit = (d) => { const k = this._maskRawDirKey(d); if (!hitKeys[k]) { hitKeys[k] = 1; hitDirs.push(d); } };
    const lnks = [];
    try { await fs.promises.access(abs); } catch (e) { return []; }
    await this._walkMaskRawDirsAsync(abs, hitDirs, hitKeys, lnks);
    if (lnks.length) {
      const map = this._resolveShortcutTargets(lnks);
      for (const l of lnks) {
        const t = map[l];
        if (!t) continue;
        const target = String(t).trim();
        if (!target) continue;
        try { if (!(await fs.promises.stat(target)).isDirectory()) continue; } catch (e) { continue; }
        if (hitKeys[this._maskRawDirKey(target)]) continue;
        addHit(target);
        await this._walkMaskRawDirsAsync(target, hitDirs, hitKeys, lnks);
      }
    }
    return this._maskRawDirsResult(hitDirs);
  }

  // 遮罩主题文件指纹（轻量自愈检测用：仅 readdir 收集 .mov 相对路径集，不探测，不落盘）
  maskThemeSig(dir) {
    try {
      dir = this._resolveExistingPath(dir);
      if (!dir || !fs.existsSync(dir)) return { count: 0, sig: '' };
      const names = [];
      const walk = (d, rel) => {
        let ents = [];
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
        for (const en of ents) {
          if (en.name === '已完成') continue;
          const full = path.join(d, en.name);
          if (en.isDirectory()) walk(full, rel ? rel + '/' + en.name : en.name);
          else if (/\.mov$/i.test(en.name)) names.push(rel ? rel + '/' + en.name : en.name);
        }
      };
      walk(dir, '');
      names.sort();
      return { count: names.length, sig: names.join('|') };
    } catch (e) { return { count: 0, sig: '' }; }
  }

  // 遮罩叠加日志目录约定：项目\遮罩日志
  _maskLogDir(projectPath) { return path.join(projectPath, '遮罩日志'); }

  // 按成片名从视频缓存反查实际文件（用户手动迁移后仍可定位；日志 @out 缺失时兜底）。
  // 查全部作用域：待查成片可能来自任意模式，此处不做来源过滤。
  // cachedMap：调用方在循环外一次性加载好的全表 Map；传入即绝不逐条重读数据库（消除 O(N×M) 卡顿）。
  _findMaskOut(videoName, cachedMap) {
    const target = String(videoName == null ? '' : videoName).toLowerCase();
    if (!target) return '';
    let map = cachedMap;
    if (!map) {
      if (this._useDbCache()) {
        try {
          const mask = this._scopes.batch | this._scopes.replica | this._scopes.mask;
          map = this._cacheStore.loadVideoMap({ scopesMask: mask });
        } catch (e) { /* 库读取失败 → 退回内存缓存 */ }
      }
      if (!map) { try { map = this._loadVideoCache(); } catch (e) { map = null; } }
    }
    if (!map) return '';
    for (const p of Object.keys(map)) {
      if (!p || path.basename(p).toLowerCase() !== target) continue;
      try { if (fs.existsSync(p)) return p; } catch (e) {}
    }
    return '';
  }

  // 从遮罩日志读取成片块中的 @out 路径行（返回候选路径，不要求文件仍存在；前端据此打开文件夹，并用 check_exists 判定「打开成片」是否可点）
  _maskOutFromLog(logPath, videoName) {
    const text = readText(logPath);
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== videoName) continue;
      // 成片名行向下 8 行内找 @out（块内顺序：成片名/使用片段列表：/素材/@out），遇 === 分隔线即止；不能因紧邻的「使用片段列表：」提前退出，否则 @out 永远读不到
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const m = /^@out:\s*(.+)$/.exec(lines[j]);
        if (m) { const p = String(m[1]).trim().replace(/^"|"$/g, ''); return p ? p : ''; }
        if (lines[j].startsWith('===')) break;
      }
      break;
    }
    return '';
  }

  // 列出项目的遮罩叠加日志：每个日志文件只读一次，同步解析成片块与 @out 实际路径；按日志目录内文件 名称+mtime 签名缓存，未变化直接复用（切换项目/进出日志视图不重复解析）
  listMaskLogs(projectPath) {
    const pdir = String(projectPath || '').trim();
    const logDir = this._maskLogDir(pdir);
    if (!pdir || !fs.existsSync(logDir)) return [];
    let files = [];
    try { files = fs.readdirSync(logDir).filter((n) => n.endsWith('.txt')).sort(); } catch (e) { return []; }
    const sig = logDir + '|' + files.map((n) => { let m = 0; try { m = fs.statSync(path.join(logDir, n)).mtimeMs; } catch (e) {} return n + ':' + m; }).join('|');
    if (this._maskLogCache && this._maskLogCache.key === sig) return JSON.parse(JSON.stringify(this._maskLogCache.logs));
    // 仅当确有待查 @out 的条目时才加载一次 video_cache 全表 Map，并传给 _findMaskOut 复用；
    // 严禁在下面的 entries.map 循环内逐条 loadVideoMap()（O(N×M) 全表读库卡顿）。
    let cachedMap = null;
    let mapLoaded = false;
    const findOut = (video) => {
      if (!video) return '';
      if (!mapLoaded) {
        mapLoaded = true;
        cachedMap = {};
        if (this._useDbCache()) {
          try {
            const mask = this._scopes.batch | this._scopes.replica | this._scopes.mask;
            cachedMap = this._cacheStore.loadVideoMap({ scopesMask: mask });
          } catch (e) {}
        } else {
          try { cachedMap = this._loadVideoCache(); } catch (e) {}
        }
      }
      return this._findMaskOut(video, cachedMap);
    };
    const logs = [];
    for (const f of files) {
      const fp = path.join(logDir, f);
      let text;
      try { text = readText(fp); } catch (e) { continue; }
      const lines = text.split(/\r?\n/);
      // 一次扫描构建 成片名 → @out 映射：成片名行（其下一行为「使用片段列表：」）块内取 @out
      const outMap = {};
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() !== '使用片段列表：' || i < 1) continue;
        const name = lines[i - 1].trim();
        if (!name || /^[A-Za-z]:[\\/]/.test(name)) continue;
        for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
          const tm = /^@out:\s*(.+)$/.exec(lines[j]);
          if (tm) { const p = String(tm[1]).trim().replace(/^"|"$/g, ''); if (p) outMap[name] = p; break; }
          if (lines[j].trim() === '使用片段列表：' || lines[j].trim().startsWith('===')) break;
        }
      }
      const entries = this._parseLog(fp, text).map((e) => Object.assign({}, e, { outPath: outMap[e.video] || findOut(e.video) }));
      logs.push({ file: f, path: fp, name: path.basename(f, '.txt'), entries, mtime: fs.existsSync(fp) ? fs.statSync(fp).mtimeMs : 0 });
    }
    logs.sort((a, b) => b.mtime - a.mtime);
    this._maskLogCache = { key: sig, logs };
    return JSON.parse(JSON.stringify(logs));
  }

  // 删除与指定素材（原片/遮罩路径）相关的所有遮罩叠加成片：按日志块片段精确匹配，删除成片文件并同步从日志移除对应块；返回删除列表

  // 原片/遮罩会话状态（缓存，非设置）：存于 cache_kv（键 mask_session:<项目名>）
  // 不手动清除/移除就会一直在列表里；重建缓存菜单项清空后回退自动扫描
  // 遮罩会话登记的全部素材目录（含手动添加的项目外路径）：统一刷新、作用域落库与认领共用
  _maskSessionDirs() {
    const out = [];
    try {
      const projects = (this.listMaskProjects() || []).map((x) => (x && x.name) || x).filter(Boolean);
      for (const name of projects) {
        let sess = null;
        try { sess = this.getMaskSession(name); } catch (e) { sess = null; }
        if (!sess) continue;
        for (const d of [].concat(sess.rawDirs || [], sess.themes || [])) {
          const p = stripQuotes(String((d && d.path) || '').trim());
          if (p) out.push(p);
        }
      }
    } catch (e) { /* 会话不可读时返回已收集部分 */ }
    return out;
  }
  getMaskSession(projectName) {
    if (!this._useDbCache()) return null;
    try {
      const raw = this._cacheStore.getKv('mask_session:' + String(projectName || ''));
      if (!raw) return null;
      const d = JSON.parse(raw);
      return (d && typeof d === 'object') ? d : null;
    } catch (e) { return null; }
  }
  saveMaskSession(projectName, data) {
    if (!this._useDbCache()) return { ok: false, error: '缓存库不可用' };
    try {
      this._cacheStore.setKv('mask_session:' + String(projectName || ''), JSON.stringify(data || {}));
      return { ok: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // projectName 为空 = 清空全部项目会话缓存
  clearMaskSession(projectName) {
    if (!this._useDbCache()) return { ok: true };
    try {
      if (!projectName) {
        const store = this._cacheStore;
        store.transaction(() => {
          for (const k of Object.keys(store.listKv('mask_session:'))) store.removeKv(k);
        });
        return { ok: true };
      }
      this._cacheStore.removeKv('mask_session:' + String(projectName || ''));
      return { ok: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  // —— 项目默认输出目录（项目级设置，独立于会话缓存；供底栏输出目录占位符与选择初始路径）——存于设置库 scope='mask'，键为项目名
  getMaskDefaultDir(projectName) {
    if (!this._useSettings()) return '';
    try { return String(this._settingsStore.get('mask', String(projectName || ''), '') || '').trim(); } catch (e) { return ''; }
  }
  setMaskDefaultDir(projectName, dir) {
    if (!this._useSettings()) return { ok: false };
    try {
      this._settingsStore.set('mask', String(projectName || ''), String(dir || '').trim());
      return { ok: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  // 删除指定遮罩叠加成片（按成片名）：删除文件并同步从日志移除对应块
  deleteMaskVideos(projectPath, videoNames) {
    const pdir = String(projectPath || '').trim();
    const logDir = this._maskLogDir(pdir);
    const names = Array.isArray(videoNames) ? videoNames.map((n) => String(n).trim()).filter(Boolean) : [];
    if (!pdir || !fs.existsSync(logDir)) return { ok: false, error: '项目无遮罩日志' };
    if (!names.length) return { ok: false, error: '未指定成片名' };
    const nset = new Set(names.map((n) => n.toLowerCase()));
    const deleted = [];
    let files = [];
    try { files = fs.readdirSync(logDir).filter((n) => n.endsWith('.txt')); } catch (e) { return { ok: false, error: '读取日志失败' }; }
    for (const f of files) {
      const fp = path.join(logDir, f);
      const text = readText(fp);
      const lines = text.split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
      const keep = [];
      let i = 0;
      let changed = false;
      while (i < lines.length) {
        const line = lines[i];
        const isBlockHead = i + 1 < lines.length && lines[i + 1].trim() === '使用片段列表：';
        if (isBlockHead) {
          let j = i + 2;
          while (j < lines.length) {
            const t = lines[j].trim();
            if (t === '使用片段列表：' || t.startsWith('===')) break;
            j++;
          }
          const block = lines.slice(i, j);
          const vname = (block[0] || '').trim();
          if (vname && nset.has(vname.toLowerCase())) { changed = true; i = j; continue; }
          // 未命中：整块保留（成片名/使用片段列表/素材/@out 原样）
          for (let k = i; k < j; k++) keep.push(lines[k]);
          i = j;
          continue;
        }
        keep.push(line);
        i++;
      }
      if (changed) {
        // 先采集清单留痕，再一律移入回收站
        const outs = [];
        for (const vn of names) {
          const op = this._maskOutFromLog(fp, vn) || this._findMaskOut(vn);
          if (op && fs.existsSync(op)) outs.push(op);
        }
        if (outs.length) {
          const info = this._describeForLog(outs);
          this._lg('DEL', 'mask.videos.remove',
            '删除遮罩成片 · ' + info.count + ' 个文件 · 共 ' + this._humanSize(info.bytes)
            + ' · 日志 ' + path.basename(fp), Object.assign({ project: pdir }, info));
        }
        for (const op of outs) { this._recycleFile(op, '删除遮罩成片'); deleted.push(op); }
        // 仅剩分隔线/空行时视为已空，移除日志文件（走回收站）；否则原子写回
        const outText = keep.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
              if (keep.some((l) => (l || '').trim() && !/^=+$/.test((l || '').trim()))) atomicWrite(fp, outText);
              else this._hardDelete(fp);   // 空壳日志：无信息量，hard 级
      }
    }
    return { ok: true, deleted };
  }

  // 删除指定遮罩日志文件（整份 TXT，非单块）：限定在「项目遮罩日志目录」内，
  // 不依赖批量工作路径（遮罩项目可位于任意路径，removeBranch 的 this.root 校验会误拒）；
  // 删除后若该日志目录为空则一并清理（以遮罩日志目录为边界，不越界）
  deleteMaskLog(projectPath, logPath) {
    const pdir = String(projectPath || '').trim();
    const logDir = this._maskLogDir(pdir);
    if (!pdir || !logDir || !fs.existsSync(logDir)) return { ok: false, error: '项目无遮罩日志' };
    const lp = String(logPath || '').trim();
    if (!lp) return { ok: false, error: '未指定日志文件' };
    const rl = path.resolve(lp);
    const rdir = path.resolve(logDir);
    if (rl !== rdir && !rl.startsWith(rdir + path.sep)) return { ok: false, error: '日志不在项目遮罩日志目录内' };
    if (!rl.toLowerCase().endsWith('.txt')) return { ok: false, error: '仅支持移除遮罩日志 TXT' };
    try {
      if (!fs.existsSync(rl)) return { ok: false, error: '日志文件不存在：' + lp };
      // 先留痕（路径/大小/原修改时间），再移入回收站
      const info = this._describeForLog([rl]);
      this._lg('DEL', 'mask.log.remove',
        '删除遮罩日志 · ' + path.basename(rl) + ' · ' + this._humanSize(info.bytes),
        Object.assign({ project: pdir }, info));
      this._recycleFile(rl, '遮罩日志条目移除后已空');
      try {
        const rest = fs.readdirSync(rdir);
        if (!rest.length) { try { fs.rmdirSync(rdir); } catch (e) {} }
      } catch (e) {}
    } catch (e) { return { ok: false, error: String(e) }; }
    this._maskLogCache = null; // 日志缓存失效，下次 listMaskLogs 重读
    return { ok: true };
  }

  // 重新定位遮罩成片：成片可能被外部移走（@out 路径失效/不在原输出目录），
  // 用户在列表/分支右键选择新目录后，在本目录（含子目录）按「文件名完全一致」查找同名成片；
  // 找到则把该成片所在日志块 @out 行改写成新路径并返回，前端据此刷新视图
  relocateMaskOut(projectPath, videoName, newDir) {
    const pdir = String(projectPath || '').trim();
    const logDir = this._maskLogDir(pdir);
    const vn = String(videoName || '').trim().replace(/^"|"$/g, '');
    const nd = String(newDir || '').trim().replace(/^"|"$/g, '');
    if (!pdir || !logDir || !fs.existsSync(logDir)) return { ok: false, error: '项目无遮罩日志' };
    if (!vn) return { ok: false, error: '未指定成片名' };
    if (!nd || !fs.existsSync(nd) || !fs.statSync(nd).isDirectory()) return { ok: false, error: '所选目录无效' };
    if (!/\.mp4$/i.test(vn)) vn += '.mp4';
    // 目录递归查找同名文件（与外部手动迁移的「文件名=同一成片」语义一致）
    const found = this._findVideoByName(nd, vn);
    if (!found) return { ok: false, error: '所选目录中未找到同名成片：' + path.basename(vn) };
    // 改写日志块 @out：遍历日志文件，命中该成片名行后在其块内替换 @out
    let written = false;
    let files = [];
    try { files = fs.readdirSync(logDir).filter((n) => n.endsWith('.txt')); } catch (e) { return { ok: false, error: '读取日志失败' }; }
    for (const f of files) {
      const fp = path.join(logDir, f);
      const text = readText(fp);
      const lines = text.split(/\r?\n/);
      let changed = false;
      const vnLow = vn.toLowerCase();
      for (let i = 0; i < lines.length; i++) {
        const nameLine = lines[i].replace(/\r$/, '').trim();
        if (nameLine.toLowerCase() !== vnLow) continue;
        // 块内 8 行内找 @out（遇 === 止；「使用片段列表：」允许越过，与 _maskOutFromLog 同口径）
        for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
          const t = lines[j].replace(/\r$/, '');
          if (t.startsWith('===')) break;
          const m = /^@out:\s*(.+)$/.exec(t);
          if (m) { if (String(m[1]).trim().replace(/^"|"$/g, '') !== found) { lines[j] = '@out: ' + found; changed = true; } break; }
        }
        break; // 同名成片只对应一个块
      }
      if (changed) { atomicWrite(fp, lines.join('\n')); written = true; }
    }
    if (!written) {
      // 日志中无该成片记录：仍返回 ok，前端提示已定位但未改写日志
      return { ok: true, path: found, noLog: true };
    }
    this._maskLogCache = null;
    return { ok: true, path: found };
  }

  // 目录内（含子目录）按文件名（含扩展名，大小写不敏感）查找视频；找到返回完整路径，否则空串
  _findVideoByName(dir, fileName) {
    const target = String(fileName || '').toLowerCase();
    const walk = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return ''; }
      for (const en of ents) {
        const full = path.join(d, en.name);
        if (en.isDirectory()) { const r = walk(full); if (r) return r; }
        else if (en.isFile() && en.name.toLowerCase() === target && /\.(mp4|mov|avi|mkv|m4v)$/i.test(en.name)) return full;
      }
      return '';
    };
    return walk(dir);
  }

  // 迁移指定遮罩叠加成片到新文件夹：移动文件并同步更新遮罩日志块的 @out 路径
  moveMaskOut(projectPath, videoName, newDir) {
    const pdir = String(projectPath || '').trim();
    const logDir = this._maskLogDir(pdir);
    const vn = String(videoName || '').trim();
    const nd = String(newDir || '').trim();
    if (!pdir || !fs.existsSync(logDir)) return { ok: false, error: '项目无遮罩日志' };
    if (!vn || !nd) return { ok: false, error: '缺少成片名或目标目录' };
    if (!fs.existsSync(nd)) { try { fs.mkdirSync(nd, { recursive: true }); } catch (e) { return { ok: false, error: '创建目标目录失败' }; } }
    let files = [];
    try { files = fs.readdirSync(logDir).filter((n) => n.endsWith('.txt')); } catch (e) { return { ok: false, error: '读取日志失败' }; }
    for (const f of files) {
      const fp = path.join(logDir, f);
      const src = this._maskOutFromLog(fp, vn) || this._findMaskOut(vn);
      if (!src || !fs.existsSync(src)) continue;
      const ext = path.extname(vn) || '.mp4';
      let dest = path.join(nd, vn);
      let k = 1;
      while (fs.existsSync(dest)) { dest = path.join(nd, path.basename(vn, ext) + '_' + k + ext); k++; }
      try { fs.renameSync(src, dest); } catch (e) { return { ok: false, error: '移动文件失败：' + String(e) }; }
      // 更新日志块 @out 行
      const text = readText(fp);
      const lines = text.split(/\r?\n/);
      const updated = lines.map((l) => {
        const m = /^@out:\s*(.+)$/.exec(l.replace(/\r$/, ''));
        if (m && path.basename(String(m[1]).trim().replace(/^"|"$/g, '')) === vn) return '@out: ' + dest;
        return l;
      });
      atomicWrite(fp, updated.join('\n'));
      return { ok: true, from: src, to: dest };
    }
    return { ok: false, error: '未找到成片：' + vn };
  }

  // 删除二次拼接产物：扫描项目下所有拼接日志/复刻日志，找出片段引用遮罩叠加成片的成片块，删除对应二次成片文件并同步从日志移除块（成片与日志同目录）
  deleteSecondaryProducts(projectPath, maskOutPaths) {
    const pdir = String(projectPath || '').trim();
    const refs = new Set((Array.isArray(maskOutPaths) ? maskOutPaths : []).map((p) => path.basename(String(p)).toLowerCase()));
    if (!pdir || !refs.size) return { ok: false, error: '未指定引用成片' };
    const deleted = [];
    const removedVideos = [];
    const logFiles = [];
    const walk = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const en of ents) {
        if (en.name === '遮罩日志') continue;
        const full = path.join(d, en.name);
        if (en.isDirectory()) walk(full);
        else if (en.isFile() && en.name.endsWith('.txt') && /(拼接日志|复刻日志)/.test(en.name)) logFiles.push(full);
      }
    };
    walk(pdir);
    for (const fp of logFiles) {
      const text = readText(fp);
      const lines = text.split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
      const keep = [];
      const fileVideos = [];   // 本文件命中的成片（不跨文件累积，避免同一成片被重复定位）
      let i = 0;
      let changed = false;
      while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === '使用片段列表：') {
          const block = [];
          let j = Math.max(0, i - 1);
          while (j < lines.length) {
            const l = lines[j];
            if (l.trim() === '使用片段列表：' && j !== i) break;
            if (l.trim().startsWith('===')) break;
            block.push(l);
            j++;
            if (j < lines.length && lines[j].trim() === '使用片段列表：') break;
            if (j < lines.length && lines[j].trim().startsWith('===')) { block.push(lines[j]); j++; break; }
          }
          const clips = block.slice(2).filter((l) => l.trim() && /^[A-Za-z]:[\\/]|^\\\\/.test(l.trim()));
          const hit = clips.some((c) => refs.has(path.basename(c.trim()).toLowerCase()));
          if (hit) {
            changed = true;
            const vname = (block[0] || '').trim();
            if (vname) { fileVideos.push(vname); removedVideos.push(vname); }
            i = j;
            continue;
          }
          for (let k = Math.max(0, i - 1); k < j; k++) keep.push(lines[k]);
          i = j;
          continue;
        }
        keep.push(line);
        i++;
      }
      if (changed) {
        const logDir = path.dirname(fp);
        // 先采集清单留痕，再一律移入回收站
        const outs = [];
        for (const vn of fileVideos) {
          const op = path.join(logDir, vn);
          if (fs.existsSync(op)) outs.push(op);
        }
        if (outs.length) {
          const info = this._describeForLog(outs);
          this._lg('DEL', 'secondary.products.remove',
            '删除二次拼接产物 · ' + info.count + ' 个文件 · 共 ' + this._humanSize(info.bytes)
            + ' · 日志 ' + path.basename(fp), Object.assign({ project: pdir }, info));
        }
        for (const op of outs) { this._recycleFile(op, '删除遮罩成片'); deleted.push(op); }
        // 仅剩分隔线/空行时视为已空，移除日志文件（走回收站）；否则原子写回
        const outText = keep.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
              if (keep.some((l) => (l || '').trim() && !/^=+$/.test((l || '').trim()))) atomicWrite(fp, outText);
              else this._hardDelete(fp);   // 空壳日志：无信息量，hard 级
      }
    }
    return { ok: true, deleted, videos: removedVideos };
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
