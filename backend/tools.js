// Video Lab 后端领域模块：视频处理工具、画布合成预览/预设、批量拼接与复刻调度续跑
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
  // ══════════════════════════════════════════════════════════════════════
  // 视频处理工具（第 4 个模块）
  //
  _toolSteps() {
    try { return require(path.join(this.enginesDir, 'tools', 'index.js')); } catch (e) { return null; }
  }

  /**
   * 画布合成的**方案构造模块**（纯逻辑：参数模型 + buildCanvasPlan）——
   * 与引擎侧执行器 engines/tools/canvas-run.js 分开：主进程只该拿到这份纯逻辑（无 IO / 无子进程），
   * 预览与批量执行共用同一份表达式构造，"预览所见即所得"由结构保证。
   */
  _canvasModule() {
    try { return require(path.join(this.enginesDir, 'tools', 'canvas-plan.js')); } catch (e) { return null; }
  }

  /** 素材尺寸探测（路径 + 大小/mtime 作指纹，结果驻留内存避免反复起进程） */
  _canvasProbeSize(file) {
    return new Promise((resolve) => {
      const p = String(file || '');
      if (!p) return resolve(null);
      let stamp = '';
      try { const st = fs.statSync(p); stamp = st.size + ':' + Math.round(st.mtimeMs); } catch (e) { return resolve(null); }
      if (!this._canvasSizeCache) this._canvasSizeCache = new Map();
      const hit = this._canvasSizeCache.get(p);
      if (hit && hit.stamp === stamp) return resolve(hit);
      const ffprobe = this._resolveFfmpegBin().ffprobePath;
      if (!ffprobe) return resolve(null);
      try {
        const { execFile } = require('child_process');
        execFile(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
          '-show_entries', 'stream=width,height', '-show_entries', 'format=duration', '-of', 'json', p],
        { encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve(null);
          let w = 0, h = 0, dur = 0;
          try {
            const j = JSON.parse(String(stdout || '{}'));
            const s = (j.streams || [])[0] || {};
            w = Number(s.width) || 0; h = Number(s.height) || 0;
            dur = Number((j.format || {}).duration) || 0;
          } catch (e2) {}
          const info = { path: p, width: w, height: h, duration: dur, stamp: stamp };
          this._canvasSizeCache.set(p, info);
          resolve(info);
        });
      } catch (e) { resolve(null); }
    });
  }

  /**
   * 背景候选枚举：扫描目录（两层内）。**不限制背景尺寸** —— 适配方式（填充 / 适应 / 拉伸）能处理任意尺寸，
   * 尺寸只用于界面展示与「小于画布会被放大」的提醒（既然尺寸可调，背景就不该锁尺寸）。
   * 返回稳定排序（按路径）的清单，保证「同索引 = 同背景」，前端上一个/下一个切换才有确定性。
   */
  async canvasListBackgrounds(dir) {
    const envG = this._envGuard('canvas_bg_list');
    if (envG) return envG;
    const root = String(dir || '').trim();
    if (!root) return { ok: false, error: '请先选择背景目录' };
    let isDir = false;
    try { isDir = fs.statSync(root).isDirectory(); } catch (e) {}
    if (!isDir) return { ok: false, error: '背景目录不存在：' + root };
    // 结果缓存：预览路径每次都会列背景候选（拖动/调参高频调用），而目录遍历 + 500 次 stat 属纯浪费。
    // 指纹 = 目录 mtime + 根目录条目数（新增/删除文件会变，命中即复用），并留 30s 兜底上限。
    if (!this._bgListCache) this._bgListCache = new Map();
    let bgStamp = '';
    try {
      const st = fs.statSync(root);
      let n = 0;
      try { n = fs.readdirSync(root).length; } catch (e) {}
      bgStamp = Math.round(st.mtimeMs) + ':' + n;
    } catch (e) {}
    const bgHit = this._bgListCache.get(root);
    if (bgStamp && bgHit && bgHit.stamp === bgStamp && (Date.now() - bgHit.at) < 30000) return bgHit.result;
    const exts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.mp4', '.mov', '.mkv', '.avi']);
    const files = [];
    const walk = (d, depth) => {
      if (files.length >= 500 || depth > 2) return;
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        const p2 = path.join(d, e.name);
        if (e.isDirectory()) { walk(p2, depth + 1); continue; }
        if (exts.has(path.extname(e.name).toLowerCase())) files.push(p2);
      }
    };
    walk(root, 0);
    const infos = await this._runWithLimit(files, (f) => this._canvasProbeSize(f), Math.min(4, this.probeConcurrency || 4), null);
    const list = (infos || []).filter((x) => x && x.width > 0 && x.height > 0)   // 探测失败的剔除（无法参与合成）
      .map((x) => ({
        path: x.path, name: path.basename(x.path),
        kind: /\.(mp4|mov|mkv|avi)$/i.test(x.path) ? 'video' : 'image',
        width: x.width || 0, height: x.height || 0,   // 供界面显示与「小于画布会被放大」提醒
        duration: x.duration || 0,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const result = { ok: true, dir: root, scanned: files.length, matched: list.length, list: list };
    if (bgStamp) this._bgListCache.set(root, { at: Date.now(), stamp: bgStamp, result: result });
    return result;
  }

  /**
   * 预览样本清单：文件夹输入时枚举待处理视频，供预览挑一个样本。
   * 复用引擎的 scanVideos —— 与正式处理**同一套扫描规则**（递归开关、跳过应用自管目录），
   * 否则会出现「预览看到的清单 ≠ 真正会被处理的文件」（如把输出/备份目录里的成片也当样本）。
   */
  canvasListSources(root, recursive) {
    const envG = this._envGuard('canvas_src_list');
    if (envG) return envG;
    const r = String(root || '').trim();
    if (!r) return { ok: false, error: '请先选择要处理的文件夹' };
    let isDir = false;
    try { isDir = fs.statSync(r).isDirectory(); } catch (e) {}
    if (!isDir) return { ok: false, error: '文件夹不存在：' + r };
    let pl = null;
    try { pl = require(path.join(this.enginesDir, 'tools', 'pipeline.js')); } catch (e) {}
    if (!pl || typeof pl.scanVideos !== 'function') return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验' };
    let files = [];
    try {
      files = pl.scanVideos(r, { recursive: recursive !== false, storageDir: this.storageDir }) || [];
    } catch (e) { return { ok: false, error: '扫描失败：' + ((e && e.message) || e) }; }
    files = files.slice().sort((a, b) => String(a).localeCompare(String(b)));
    const total = files.length;
    const cap = 800;   // 样本切换只需清单，不必把上万条路径全传到界面
    const list = files.slice(0, cap).map((f) => ({ path: f, name: path.basename(f) }));
    return { ok: true, root: r, total: total, truncated: total > cap, limit: cap, list: list };
  }

  /** 素材指纹（大小 + mtime）：素材被替换但路径不变时，必须让预览缓存失效 */
  _canvasStamp(file) {
    try { const st = fs.statSync(String(file || '')); return st.size + ':' + Math.round(st.mtimeMs); } catch (e) { return '-'; }
  }

  /** 预览图缓存键：参数 + 表达式 + 时间点 + 素材指纹，任一项变化即重新渲染 */
  _canvasPreviewKey(plan, at, src, scale) {
    const crypto = require('crypto');
    const h = crypto.createHash('sha1');
    h.update(JSON.stringify(plan.meta || {}));
    h.update('|' + plan.filterComplex);
    h.update('|' + String(Math.round((Number(at) || 0) * 1000)));
    h.update('|' + String(scale));
    h.update('|' + [src.contentPath, src.bgPath, src.watermarkPath].join('\u0001'));
    h.update('|' + [this._canvasStamp(src.contentPath), this._canvasStamp(src.bgPath), this._canvasStamp(src.watermarkPath)].join('\u0001'));
    return h.digest('hex');
  }

  /** 预览磁盘产物的最旧淘汰（超出上限时按 mtime 删除，避免长期堆积） */
  _canvasPreviewTrimAsync(outDir, keep) {
    fs.promises.readdir(outDir).then((names) => {
      const list = names.filter((n) => /^canvas-.*\.png$/.test(n));
      if (list.length <= keep) return null;
      const withTime = list.map((n) => {
        const f = path.join(outDir, n);
        try { return { f: f, t: fs.statSync(f).mtimeMs }; } catch (e) { return { f: f, t: 0 }; }
      }).sort((a, b) => a.t - b.t);
      const drop = withTime.slice(0, withTime.length - keep);
      return Promise.all(drop.map((x) => fs.promises.unlink(x.f).catch(() => null)));
    }).catch(() => null);
  }

  /**
   * 单帧预览：一次 ffmpeg 调用同时产出三张 PNG（合成图 / 纯背景层 / 内容原帧），
   * 供前端「底图 + 前景」分层拖动；返回值同时带内存/磁盘缓存与几何元数据。
   */
  async canvasPreviewFrame(payload) {
    const p = payload || {};
    const mod = this._canvasModule();
    if (!mod) return { ok: false, error: '程序文件不完整（缺少画布合成组件），请重新安装或校验程序文件' };
    const envG = this._envGuard('canvas_preview');
    if (envG) return envG;
    const contentPath = String(p.contentPath || '').trim();
    let contentOk = false;
    try { contentOk = fs.statSync(contentPath).isFile(); } catch (e) {}
    if (!contentOk) return { ok: false, error: '请先选择要预览的视频文件' };
    const ffmpeg = this._resolveFfmpegBin().ffmpegPath;
    if (!ffmpeg) return { ok: false, error: 'FFmpeg 不可用，请重新下载组件' };

    const params = Object.assign({}, p.params || {});
    // 背景解析（目录模式按索引取候选，索引归一化到候选范围内）
    let bgPath = String(p.bgPath || params.bgPath || '').trim();
    let bgTotal = 0, bgIndexUsed = 0, bgKind = '';
    let bgW = 0, bgH = 0;                 // 背景尺寸（供「小于画布会被放大」提醒；探测失败则为 0）
    if (params.bgMode === 'dir') {
      const lst = await this.canvasListBackgrounds(params.bgDir);
      if (!lst.ok) return lst;
      if (!lst.list.length) return { ok: false, error: '背景目录里没有可用的图片或视频（已扫描 ' + lst.scanned + ' 个文件）' };
      bgTotal = lst.list.length;
      bgIndexUsed = ((Math.trunc(Number(p.bgIndex) || 0) % bgTotal) + bgTotal) % bgTotal;
      bgPath = lst.list[bgIndexUsed].path;
      bgKind = lst.list[bgIndexUsed].kind;
      bgW = Number(lst.list[bgIndexUsed].width) || 0;
      bgH = Number(lst.list[bgIndexUsed].height) || 0;
    } else if (params.bgMode === 'image' || params.bgMode === 'video') {
      let ok = false;
      try { ok = fs.statSync(bgPath).isFile(); } catch (e) {}
      if (!ok) return { ok: false, error: '背景文件不存在' };
      bgKind = /\.(mp4|mov|mkv|avi)$/i.test(bgPath) ? 'video' : 'image';
      const bInfo = await this._canvasProbeSize(bgPath);   // 指定文件模式现测一次尺寸（用于放大提醒）
      if (bInfo) { bgW = Number(bInfo.width) || 0; bgH = Number(bInfo.height) || 0; }
    }

    // 素材尺寸（内容必测；背景与水印可选）
    const cInfo = await this._canvasProbeSize(contentPath);
    if (!cInfo || !cInfo.width || !cInfo.height) return { ok: false, error: '无法读取视频尺寸（ffprobe 未返回有效信息）' };
    let wmPath = String(p.watermarkPath || params.watermark || '').trim();
    let wmOk = false;
    try { wmOk = fs.statSync(wmPath).isFile(); } catch (e) { wmOk = false; }
    const src = {
      contentW: cInfo.width, contentH: cInfo.height, contentPath: contentPath,
      bgPath: bgPath, bgKind: bgKind, watermarkPath: wmOk ? wmPath : '',
      bgColorValue: params.bgColor,
      duration: cInfo.duration || 0,
      bgW: bgW, bgH: bgH,              // 背景尺寸 → 小于画布时给出「会被放大（可能模糊）」提醒
    };
    if (wmPath && !wmOk) src._wmMissing = true;

    const at = Math.max(0, Number(p.at) || 0);
    if (cInfo.duration > 0 && at >= cInfo.duration) {
      return { ok: false, error: '时间点超出视频时长（' + cInfo.duration.toFixed(1) + 's）', duration: cInfo.duration };
    }

    const plan = mod.buildCanvasPlan(params, src);
    if (src._wmMissing) plan.meta.warnings.push('水印文件不存在，本次预览未叠加水印');

    const scale = (() => {
      const v = Number(p.previewScale);
      if (!isFinite(v) || v <= 0) return 0.5;
      return Math.min(1, Math.max(0.25, v));
    })();
    const key = this._canvasPreviewKey(plan, at, src, scale);

    if (!this._canvasPreviewCache) this._canvasPreviewCache = new Map();
    const cached = this._canvasPreviewCache.get(key);
    if (cached) return Object.assign({ ok: true, fromCache: true, ms: 0 }, cached);

    // 并发上限定为 2：拖动过程中旧请求尚未结束时，前端会收到 BUSY 并稍后用最新参数重试
    if ((this._canvasPreviewRunning || 0) >= 2) return { ok: false, error: 'BUSY' };
    this._canvasPreviewRunning = (this._canvasPreviewRunning || 0) + 1;
    const startedAt = Date.now();
    let previewFiles = [];   // A4：本轮生成的 PNG，finally 统一删除（成功与失败都不留残留）
    try {
      const outDir = path.join(this.storageDir || '', 'preview');
      await fs.promises.mkdir(outDir, { recursive: true });
      const stamp = key.slice(0, 12);
      const outC = path.join(outDir, 'canvas-' + stamp + '-composed.png');
      const outB = path.join(outDir, 'canvas-' + stamp + '-bg.png');
      const outR = path.join(outDir, 'canvas-' + stamp + '-raw.png');
      const pvW = Math.max(2, Math.round(plan.meta.canvasW * scale / 2) * 2);
      const pvH = Math.max(2, Math.round(plan.meta.canvasH * scale / 2) * 2);
      const rawW = Math.max(2, Math.round(plan.meta.contentBox.w * scale / 2) * 2);
      const args = ['-hide_banner', '-loglevel', 'error', '-y'];
      for (let i = 0; i < plan.ffmpegInputs.length; i++) {
        const inp = plan.ffmpegInputs[i];
        // -ss 只作用于紧随其后的输入：内容与背景视频取同一时间点（图片背景不受影响）
        if (i === 0 || /\.(mp4|mov|mkv|avi)$/i.test(String(inp.path || ''))) args.push('-ss', String(at));
        for (const a of (inp.args || [])) args.push(a);
        args.push('-i', inp.lavfi || inp.path);
      }
      args.push('-filter_complex', plan.filterComplex);
      // 预览缩放用输出尺寸选项（-s）：输出流已由 filter_complex 提供，不能再挂 -vf（简单/复杂滤镜不可同时作用于同一流）
      const rawH = Math.max(2, Math.round(rawW * (plan.meta.contentBox.h / Math.max(1, plan.meta.contentBox.w)) / 2) * 2);
      args.push('-map', plan.maps.composed, '-frames:v', '1', '-s', pvW + 'x' + pvH, '-c:v', 'png', outC);
      args.push('-map', plan.maps.bg, '-frames:v', '1', '-s', pvW + 'x' + pvH, '-c:v', 'png', outB);
      args.push('-map', plan.maps.raw, '-frames:v', '1', '-s', rawW + 'x' + rawH, '-c:v', 'png', outR);

      const { execFile } = require('child_process');
      await new Promise((resolve, reject) => {
        execFile(ffmpeg, args, { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) {
            const tail = String(stderr || err.message || '').split('\n').filter(Boolean).slice(-3).join(' / ').slice(0, 300);
            return reject(new Error(tail || 'ffmpeg 执行失败'));
          }
          resolve();
        });
      });

      const toData = (f) => {
        try { return 'data:image/png;base64,' + fs.readFileSync(f).toString('base64'); } catch (e) { return ''; }
      };
      // 三张 PNG 是「生成 base64 的中间产物」，不是需要留存的缓存 ——
      // 前端拿 base64 渲染（tool.js 用它赋 img.src），从不读文件路径（原 files 字段前端零使用）；
      // 唯一的“缓存”是下方内存 Map（重启即空、存的是 base64 而非路径）。
      previewFiles = [outC, outB, outR];
      const result = {
        composed: toData(outC),
        bgOnly: toData(outB),
        raw: toData(outR),
        previewScale: scale,
        previewW: pvW, previewH: pvH,
        meta: Object.assign({}, plan.meta, {
          at: at, duration: cInfo.duration || 0,
          bgTotal: bgTotal, bgIndex: bgIndexUsed,
          bgPath: plan.meta.bgModeUsed === 'color' ? '' : bgPath,
          ms: Date.now() - startedAt, fromCache: false,
        }),
      };
      // 内存缓存（上限 60 组，Map 保持插入序 → 淘汰最旧）
      this._canvasPreviewCache.set(key, result);
      if (this._canvasPreviewCache.size > 60) {
        const first = this._canvasPreviewCache.keys().next();
        if (!first.done) this._canvasPreviewCache.delete(first.value);
      }
      // 磁盘兜底：新产物已即删，此目录**不应有任何文件**，故上限取 0 ——既清掉旧版本遗留的 canvas-*.png，清空后也无需再管（开销可忽略）。
      this._canvasPreviewTrimAsync(outDir, 0);
      // ⚠ verb 用 RUN（info）：VERB_LVL 把 UI 映射为 error 级，而预览是**正常**操作 ——
      //   用 UI 会让每次预览都进 error 日志与 30 天 error 索引
      this._lg('RUN', 'canvas.preview', '画布合成预览 · ' + pvW + '×' + pvH + ' · ' + (Date.now() - startedAt) + 'ms'
        + ' · 内容盒 ' + result.meta.contentBox.w + '×' + result.meta.contentBox.h
        + ' @' + result.meta.contentBox.x + ',' + result.meta.contentBox.y
        + (result.meta.warnings.length ? ' · ' + result.meta.warnings.join('；') : ''),
      { at: at, bgIndex: bgIndexUsed, bgTotal: bgTotal, warnings: result.meta.warnings.length });
      return Object.assign({ ok: true, fromCache: false, ms: result.meta.ms }, result);
    } catch (e) {
      const msg = String((e && e.message) || e);
      this._lg('ERR', 'canvas.preview', '画布合成预览失败 · ' + msg, { at: at });
      return { ok: false, error: '预览渲染失败：' + msg };
    } finally {
      this._canvasPreviewRunning = Math.max(0, (this._canvasPreviewRunning || 1) - 1);
      // 读完 base64 即删（成功与失败路径都不留残留；文件不存在/已被清也无妨）
      for (const previewFile of previewFiles) { try { fs.unlinkSync(previewFile); } catch (e) { /* 忽略 */ } }
    }
  }

  /** 画布参数预设：存设置库 app scope（键 canvas_presets，JSON） */
  canvasPresetList() {
    try {
      const raw = String(this.getAppSetting('canvas_presets', '') || '');
      const obj = raw ? JSON.parse(raw) : {};
      const list = Object.keys(obj).map((k) => ({ name: k, params: obj[k] }));
      return { ok: true, list: list };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  canvasPresetSave(name, params) {
    const n = String(name || '').trim().slice(0, 40);
    if (!n) return { ok: false, error: '预设名称不能为空' };
    if (!this._useSettings() || !this._settingsStore) return { ok: false, error: '设置库不可用，无法保存预设' };
    try {
      const cur = this.canvasPresetList();
      const obj = {};
      (cur.list || []).forEach((x) => { obj[x.name] = x.params; });
      if (!obj[n] && Object.keys(obj).length >= 50) return { ok: false, error: '预设数量已达上限（50）' };
      obj[n] = params || {};
      this._settingsStore.set('app', 'canvas_presets', JSON.stringify(obj));
      this._lg('CFG', 'canvas.preset', '画布合成参数预设 · 保存 ' + n, { name: n });
      return { ok: true, name: n, total: Object.keys(obj).length };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  canvasPresetDelete(name) {
    const n = String(name || '').trim();
    if (!n) return { ok: false, error: '预设名称不能为空' };
    if (!this._useSettings() || !this._settingsStore) return { ok: false, error: '设置库不可用，无法删除预设' };
    try {
      const cur = this.canvasPresetList();
      const obj = {};
      (cur.list || []).forEach((x) => { if (x.name !== n) obj[x.name] = x.params; });
      this._settingsStore.set('app', 'canvas_presets', JSON.stringify(obj));
      this._lg('CFG', 'canvas.preset', '画布合成参数预设 · 删除 ' + n, { name: n });
      return { ok: true, name: n, total: Object.keys(obj).length };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  /** 步骤清单 + 参数 schema + 输出策略可选项（供前端渲染表单） */
  listTools() {
    const mod = this._toolSteps();
    if (!mod) return { ok: false, error: '程序文件不完整（缺少处理组件），请重新安装或校验程序文件' };
    const steps = mod.stepSchema ? mod.stepSchema() : [];
    return {
      ok: true,
      steps,
      groups: mod.stepSchemaByGroup ? mod.stepSchemaByGroup() : [],
      stepCount: steps.length,
      engine: !!this._engineRunnerPath(),
      root: this.root || '',
      output: {
        modes: [{ v: 'overwrite', t: '覆盖原视频' }, { v: 'directory', t: '输出到指定目录' }],
        nameModes: [{ v: 'keep', t: '原名' }, { v: 'suffix', t: '原名 + 后缀' }],
        conflicts: [{ v: 'index', t: '追加序号' }, { v: 'overwrite', t: '覆盖' }, { v: 'skip', t: '跳过' }],
        // 实际默认备份地址：设置里的默认备份目录 > 数据目录下 backup。返回前确保存在（应用自己管理的目录，可直接创建）—— 浏览器端「打开/选择」才能直接定位
        defaultBackupDir: (() => {
          const customRoot = String(this.config.backup_dir || '').trim();
          const root = customRoot ? path.join(customRoot, 'Video Lab 备份')
            : path.join(this.storageDir || '', 'backup');
          try { fs.mkdirSync(root, { recursive: true }); } catch (e) {}
          return root;
        })(),
      },
    };
  }

  /**
   * 浏览器端的目录浏览：列出某目录下的子目录与文件名。
   * 供工具窗口的 Web 路径选择器使用 —— 浏览器侧没有本机文件对话框，
   * 系统对话框又依赖本体窗口的前台状态（焦点在浏览器时会被压在后面）。
   */
  listDir(dir) {
    const target = String(dir || '').trim() ? path.resolve(String(dir).trim()) : path.resolve(this.root || '');
    if (!target) return { ok: false, error: '缺少路径' };
    let st = null;
    try { st = fs.statSync(target); } catch (e) { return { ok: false, error: '路径不存在：' + target }; }
    if (!st.isDirectory()) return { ok: false, error: '不是目录：' + target };
    const dirs = [], files = [];
    try {
      for (const e of fs.readdirSync(target, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) dirs.push(e.name);
        else if (e.isFile()) files.push(e.name);
      }
    } catch (e) {
      return { ok: false, error: '无法读取目录：' + ((e && e.message) || e) };
    }
    const zh = (a, b) => a.localeCompare(b, 'zh-Hans-CN');
    const up = path.dirname(target);
    return {
      ok: true,
      path: target,
      parent: up === target ? '' : up,      // 盘符根没有上级
      dirs: dirs.sort(zh),
      files: files.sort(zh).slice(0, 200),  // 只读名字辅助定位，大目录截断
    };
  }

  /**
   * 创建工具任务。两种模式**各自独立、互不干扰**（参数与输出都只对自己负责）：
   *   · steps（默认）—— 后处理：步骤链，参数 `params[stepId]`
   *   · canvas       —— 画布合成（竖转横批量）：独立执行器，参数 `params.canvas`
   * 两者共享任务队列（type:'tool' 串行不抢 GPU）与输出策略实现，但**互不读取对方的参数**。
   */
  async runTool(spec) {
    const envG = this._envGuard('run_tool');
    if (envG) return envG;
    if (!this.shouldUseNodeEngine('tool')) return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验程序文件' };
    const mod = this._toolSteps();
    if (!mod) return { ok: false, error: '程序文件不完整（缺少处理组件），请重新安装或校验程序文件' };
    const s = spec || {};
    const isCanvas = String(s.mode || 'steps') === 'canvas';

    // ① 步骤：仅后处理需要（画布合成自带一套参数，不走步骤清单）
    let stepIds = [];
    if (!isCanvas) {
      const raw = Array.isArray(s.stepIds) ? s.stepIds.map(String).filter(Boolean) : [];
      const unknown = raw.filter((id) => !mod.getStep(id));
      if (unknown.length) return { ok: false, error: '未知的处理步骤：' + unknown.join('、') };
      stepIds = mod.listSteps().map((x) => x.id).filter((id) => raw.indexOf(id) >= 0);  // 固定位次
      if (!stepIds.length) return { ok: false, error: '请至少勾选一个处理步骤' };
    }

    // ② 输入：显式文件清单优先，否则扫描目录
    const files = (Array.isArray(s.files) ? s.files : [])
      .map(String)
      .filter((p) => { try { return p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (e) { return false; } });
    const root = String(s.root || '').trim();
    let rootOk = false;
    try { rootOk = !!root && fs.existsSync(root) && fs.statSync(root).isDirectory(); } catch (e) { rootOk = false; }
    if (!files.length && !rootOk) return { ok: false, error: '请选择要处理的目录或视频文件' };

    // ③ 输出策略
    const out = s.output || {};
    const mode = out.mode === 'directory' ? 'directory' : 'overwrite';
    const dir = String(out.dir || '').trim();
    if (mode === 'directory' && !dir) return { ok: false, error: '请选择输出目录' };
    if (mode === 'directory' && rootOk && path.resolve(dir) === path.resolve(root)) {
      // 允许（outplan 会自动新建子目录，不会静默覆盖），仅此处不做拦截
    }
    const output = {
      mode,
      dir: mode === 'directory' ? path.resolve(dir) : '',
      nameMode: out.nameMode === 'suffix' ? 'suffix' : 'keep',
      suffix: String(out.suffix == null ? '_处理' : out.suffix),
      onConflict: ['overwrite', 'skip'].indexOf(out.onConflict) >= 0 ? out.onConflict : 'index',
      backup: out.backup === true,
      backupDir: String(out.backupDir || '').trim() ? path.resolve(String(out.backupDir).trim()) : '',
      // 设置里的「默认备份目录」：任务未单独指定备份目录时，引擎用它作为备份根
      defaultBackupDir: String(this.config.backup_dir || '').trim() ? path.resolve(String(this.config.backup_dir).trim()) : '',
    };

    // ④ 建任务（env 传参，与三个成片模块同一机制）
    const scope = files.length ? (files.length + ' 个文件') : path.basename(root);
    const toolName = isCanvas ? '画布合成' : '视频处理';
    const title = isCanvas
      ? ('画布合成 · ' + scope)
      : ('视频处理 · ' + stepIds.map((id) => (mod.getStep(id) || {}).title || id).join(' + ') + ' · ' + scope);
    const toolSpec = isCanvas
      ? {
        mode: 'canvas',
        params: { canvas: (s.params && s.params.canvas) || {} },
        root, recursive: s.recursive !== false, files, output, toolName,
      }
      : { stepIds, params: s.params || {}, root, recursive: s.recursive !== false, files, output, toolName };

    // ★ 画布合成的「每个背景各出一批」：**在引擎内**按 内容 × 背景 逐条出片（一个任务），
    //   不在这里拆成 N 个任务（否则一个背景一条任务记录）；进度按产物数走。
    //   ⚠ 清单长度 >1 时才置 eachBackground 并保留 bgList（引擎靠它枚举背景），其余情况剔掉。
    const cvParams = (toolSpec.params && toolSpec.params.canvas) || {};
    const bgList = (isCanvas && Array.isArray(cvParams.bgList))
      ? cvParams.bgList.map(String).filter((p) => {
        try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (e) { return false; }
      })
      : [];
    if (isCanvas) {
      const cvs = Object.assign({}, cvParams);
      if (bgList.length > 1) { cvs.eachBackground = true; cvs.bgList = bgList; }
      else delete cvs.bgList;
      toolSpec.params = Object.assign({}, toolSpec.params, { canvas: cvs });
    }
    const env = {
      TOOL_SPEC: JSON.stringify(toolSpec),
      VL_STORAGE_DIR: this.storageDir || '',
    };
    const task = this._createTask('tool', title, env, files.length ? files[0] : root);
    // 进度总量按**产物数**：批量时是 内容 × 背景，否则按内容数
    task.progress.total = (bgList.length > 1) ? (files.length * bgList.length) : (files.length || 0);
    this._enqueueTask(task);
    // ★ 完整技术快照 → 既有 app-<date>.log（不另开文件种类）：env 会随任务记录一起被清除，而任务要「按同样参数重跑 / 还原」时，这份快照是唯一凭据。
    try { this._lg('RUN', 'tool.spec', '任务参数快照 · ' + title, { spec: await this._taskSpecTextAsync(task, title, toolSpec, isCanvas ? s : null) }); } catch (e3) {}
    this._lg('RUN', 'tool.start', toolName + '任务 · ' + title,
      { id: task.id, mode: isCanvas ? 'canvas' : 'steps', stepIds, files: files.length, output, 背景数: bgList.length });
    // ⚠ 仍返回 taskIds（单元素）：前端沿用同一套"逐条告知"的分支逻辑，不必分两路
    return { ok: true, taskId: task.id, taskIds: [task.id] };
  }

      /**
   * 组装「可完全还原」的任务参数快照文本（作为字段写入 app-<date>.log）。
   * 须逐项列出输入路径与规格、参数数值与来源、输出策略，确保事后能完整还原当时参数。
   */
  /**
   * 结果快照 —— 任务终态时追加进同一份 app-<date>.log。
   *
   * 提交侧快照只记录「打算做什么」，这份补上实际发生了什么：成败条数、失败明细、耗时。
   */
  _taskResultText(task, status) {
    const L = [];
    const push = (k, v) => L.push('  ' + String(k).padEnd(14, ' ') + String(v == null ? '' : v));
    const t = task || {};
    const P = t.progress || {};
    const now = new Date();
    const p2 = (n) => (n < 10 ? '0' : '') + n;
    L.push('【结果】');
    push('终态', ({ done: '完成', error: '失败', stopped: '已停止', interrupted: '已中断', paused: '暂停' }[status] || String(status || '')));
    push('结束时间', now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate())
      + ' ' + p2(now.getHours()) + ':' + p2(now.getMinutes()) + ':' + p2(now.getSeconds()) + '（本地时区）');
    // 耗时：优先用任务自带的时间戳，缺失时用"现在"兜底（不编造，如实标注）
    try {
      const st = Number(t.startedAt) || Number(t.createdAt) || 0;
      if (st > 0) {
        const sec = Math.max(0, Math.round((Date.now() - st) / 1000));
        push('耗时', Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒');
      } else { push('耗时', '（任务未记录起始时间）'); }
    } catch (e) { push('耗时', '（读取失败）'); }
    // 产出规模：这是"做了什么、做出来多少"的直接答案
    push('产出', '成功 ' + (Number(P.current) || 0) + ' / 目标 ' + (Number(P.total) || 0) + ' 条');
    if (P.groupCount) push('分组数', P.groupCount);
    if (P.clip) push('成片时长', Math.round(Number(P.clip) * 100) / 100 + ' 秒');
    if (t.failReason) { L.push(''); L.push('【失败原因】'); L.push('  ' + String(t.failReason)); }
    // 失败清单：逐条列出 —— 还原/续跑全靠它（只给 log 时必须能知道是哪几条出了问题）
    const fv = Array.isArray(t.failedVideos) ? t.failedVideos : [];
    const fi = Array.isArray(t.failedIndices) ? t.failedIndices : [];
    if (fv.length || fi.length) {
      L.push('');
      L.push('【失败明细】');
      if (fi.length) push('失败序号', fi.slice(0, 40).join(', ') + (fi.length > 40 ? ' …共 ' + fi.length + ' 个' : ''));
      if (fv.length) {
        push('失败成片', fv.length + ' 条');
        fv.slice(0, 20).forEach((x, i) => L.push('    ' + (i + 1) + '. ' + x));
        if (fv.length > 20) L.push('    …其余 ' + (fv.length - 20) + ' 条');
      }
    }
    return L.join('\n');
  }

  /**
   * 快照的「任务头」—— 四类任务共用。
   *
   * 三条信息（程序版本 / FFmpeg 路径 / 系统环境）是「只给 log 也能排查」的底座；
   * 抽出来是为了避免两条快照路径（spec 型 / env 型）各自维护一份而漂移。
   */
  _taskSpecHead(push, task, title) {
    const now = new Date();
    const p2 = (n) => (n < 10 ? '0' : '') + n;
    const localTime = now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate())
      + ' ' + p2(now.getHours()) + ':' + p2(now.getMinutes()) + ':' + p2(now.getSeconds());
    push('任务 id', task && task.id);
    push('类型', String(task && task.type || ''));
    push('标题', title);
    push('提交时间', localTime + '（本地时区）');
    push('工作路径', this.root || '');
    // 批量展开的任务（画布"每个背景各出一批"）：标明它是这一批里的第几个、用的是哪个背景 ——否则 log 里只有 N 份看起来雷同的快照，无从判断哪个任务是哪一批、对应哪张背景图。
    if (task && task.bgBatch) {
      push('同批展开', '共 ' + task.bgBatch.total + ' 个任务，本任务固定使用背景「' + task.bgBatch.bg + '」');
      if (task.bgBatch.outNote) push('输出落点', task.bgBatch.outNote);
    }
    try {
      const pkg = require(path.join(APP_ROOT, 'package.json'));
      push('程序版本', String(pkg.version || '') + (pkg.build && pkg.build.appId ? '  (' + pkg.build.appId + ')' : ''));
    } catch (e) { push('程序版本', '（读取失败）'); }
    try {
      const bin = this._resolveFfmpegBin();
      push('FFmpeg', String((bin && bin.ffmpegPath) || '（未就绪）'));
      push('FFprobe', String((bin && bin.ffprobePath) || '（未就绪）'));
    } catch (e) { push('FFmpeg', '（读取异常）'); }
    try {
      push('系统', os.type() + ' ' + os.release() + ' · ' + os.arch() + ' · CPU ' + os.cpus().length + ' 核 · 内存 '
        + Math.round(os.totalmem() / 1024 / 1024 / 1024) + ' GB');
    } catch (e) { /* 环境信息取不到不影响快照 */ }
  }

  /**
   * 完整技术快照（env 型任务：批量拼接 / 遮罩叠加 / 复刻）。
   *
   * 与人话摘要的分工：这份是"给机器与深度排查"的 —— 逐项列出 env 的**全部**业务字段
   * 与原始 JSON，不做归纳、不省略；用户只打包 log 文件夹时，这份必须能独立还原现场。
   */
  _taskSpecTextEnv(task, title, env) {
    const L = [];
    const push = (k, v) => L.push('  ' + String(k).padEnd(18, ' ') + String(v == null ? '' : v));
    const E = env || {};
    const has = (k) => E[k] !== undefined && E[k] !== null && String(E[k]) !== '';
    const split = (k) => String(E[k] || '').split(';').filter(Boolean);
    L.push('【任务】');
    this._taskSpecHead(push, task, title);

    // 输入清单：路径类字段逐个列出（不写"N 个"，否则无法还原喂了哪些文件）
    L.push('');
    L.push('【输入】');
    if (has('REPLICA_TXT')) push('配置/日志', E.REPLICA_TXT);
    for (const [label, key] of [['原片目录', 'MASK_RAW_DIRS'], ['遮罩目录', 'MASK_MASK_DIRS']]) {
      const arr = split(key);
      if (arr.length) { L.push('  ' + label + '（' + arr.length + '）'); arr.forEach((x, i) => L.push('    ' + (i + 1) + '. ' + x)); }
    }
    for (const [label, key] of [['勾选原片', 'MASK_VIDEOS'], ['遮罩文件', 'MASK_MASKS']]) {
      const arr = split(key);
      if (arr.length) { L.push('  ' + label + '（' + arr.length + '）'); arr.forEach((x, i) => L.push('    ' + (i + 1) + '. ' + x)); }
    }
    if (has('MASK_WATERMARK')) push('水印文件', E.MASK_WATERMARK);
    if (!has('REPLICA_TXT') && !has('MASK_RAW_DIRS') && !has('MASK_MASKS')) L.push('  （无外部输入文件，见下方参数）');

    // 参数：env 的业务字段逐项列出（跳过内部/缓存类键）
    L.push('');
    L.push('【参数】');
    const SKIP = /^(VL_|CACHE_|BATCH_SUBMIT_TS$|REPLICA_SUBMIT_TS$|MASK_SUBMIT_TS$|BATCH_ONLY_NAMES$|MASK_ONLY_NAMES$|REPLICA_ONLY_NAMES$)/;
    const CN = {
      BATCH_COUNT: '成片数', BATCH_GROUP: '分组数', BATCH_PRODUCER: '创作者名', BATCH_SUFFIX_MARK: '后缀标记',
      BATCH_MAX_DURATION: '成片时长上限(秒)', BATCH_SPEED_LIMIT: '加速阈值', BATCH_MAX_RETRY: '重试次数',
      BATCH_TXT_PREFIX: '提取前缀', MASK_MODE: '遮罩模式(1遮罩+水印/2仅水印/3仅遮罩)', MASK_PROJECT_NAME: '项目名',
      MASK_SUFFIX_MARK: '后缀标记', MASK_OUTPUT_DIR: '输出目录', MASK_LOG_DIR: '片段日志目录',
      MASK_WATERMARK_ALPHA: '水印透明度', REPLICA_MODE: '复刻模式(1原片/2去重)', REPLICA_DEDUP_MIN: '重复度下限',
      REPLICA_DEDUP_MAX: '重复度上限', REPLICA_DEDUP_MIN_ON: '下限启用', REPLICA_DEDUP_MAX_ON: '上限启用',
      REPLICA_ONLY_NAME: '只复刻该成片',
    };
    Object.keys(E).sort().forEach((k) => {
      if (SKIP.test(k)) return;
      if (!has(k)) return;
      push(k + (CN[k] ? '（' + CN[k] + '）' : ''), E[k]);
    });

    // 流程：把"这批任务实际会怎么跑"写清楚，使日志能自证执行路径
    L.push('');
    L.push('【流程】');
    // ⚠ 按 task.type 判，不能靠 env 字段猜（批量 env 里也有 REPLICA_TXT）
    const isMask = String(task && task.type) === 'mask' || (!(task && task.type) && has('MASK_RAW_DIRS'));
    const isReplica = String(task && task.type) === 'replica';
    if (isMask) {
      L.push('  1. 扫描原片目录与遮罩目录，得到原片集与遮罩集');
      L.push('  2. 两两组合（原片 × 遮罩）逐条叠加' + (String(E.MASK_MODE) === '3' ? '（仅遮罩，不加水印）' : ''));
      if (String(E.MASK_MODE) === '1' || String(E.MASK_MODE) === '2') L.push('  3. 叠加水印' + (has('MASK_WATERMARK_ALPHA') ? '（透明度 ' + E.MASK_WATERMARK_ALPHA + '）' : ''));
      L.push('  4. 输出 mp4 到 ' + (E.MASK_OUTPUT_DIR || '（见参数）') + '，并写「使用片段」日志');
    } else if (isReplica) {
      L.push('  1. 读取源日志 ' + E.REPLICA_TXT + ' 中的片段清单');
      L.push('  2. ' + (String(E.REPLICA_MODE) === '2' ? '按重复度区间重新替换片段（去重模式）' : '按原片顺序复刻（原片模式）'));
      L.push('  3. 按时长上限与加速阈值拼接，失败按重试次数重试');
      L.push('  4. 按原命名规则写出成片');
    } else {
      L.push('  1. 读取配置 ' + (E.REPLICA_TXT || '（见参数）') + ' 的片段清单');
      L.push('  2. 按分组数抽取片段，拼到时长上限' + (has('BATCH_SPEED_LIMIT') ? '（加速阈值 ' + E.BATCH_SPEED_LIMIT + '）' : ''));
      L.push('  3. 按创作者名与后缀标记生成成片名');
      L.push('  4. 写出成片与匹配日志');
    }
    if (has('BATCH_ONLY_NAMES') || has('MASK_ONLY_NAMES') || has('REPLICA_ONLY_NAMES')) {
      const names = split(has('MASK_ONLY_NAMES') ? 'MASK_ONLY_NAMES' : (has('REPLICA_ONLY_NAMES') ? 'REPLICA_ONLY_NAMES' : 'BATCH_ONLY_NAMES'));
      L.push('  ★ 本次为**续跑**：只处理下列 ' + names.length + ' 条，其余已完成的不重做');
      names.slice(0, 20).forEach((x, i) => L.push('    ' + (i + 1) + '. ' + x));
      if (names.length > 20) L.push('    …其余 ' + (names.length - 20) + ' 条');
    }

    // 原始 env：完整不截断（排查时靠它拿到任何未归纳的字段）
    L.push('');
    L.push('【原始 env】');
    let raw = '';
    try { raw = JSON.stringify(E, null, 2); } catch (e) { raw = '（序列化失败）'; }
    L.push(raw.split('\n').map((s) => '  ' + s).join('\n'));
    return L.join('\n');
  }

  // 异步单文件规格探测：优先复用 video_cache（mtime/大小指纹一致即复用基础规格），
  // 未命中或需流/音轨细节时用异步 execFile 调 ffprobe（15s 超时）；由 _taskSpecTextAsync 限流并发调用。
  async _probeToolSpecAsync(p) {
    try {
      const fp = this._fileFingerprint(p);
      if (this._useDbCache() && fp) {
        const mask = this._scopes.batch | this._scopes.replica | this._scopes.mask;
        const row = this._cacheStore.getVideo(p, { scopesMask: mask });
        if (row && row.valid && this._fingerprintMatches(fp, row.last_write, row.file_size)) {
          const w = Number(row.width) || 0, h = Number(row.height) || 0;
          const dur = Number(row.duration) || 0;
          return [
            w && h ? w + '×' + h : '（无视频流）',
            dur > 0 ? (Math.round(dur * 100) / 100) + 's' : '静态（无时长）',
            '（缓存规格）',
          ].join(' · ');
        }
      }
    } catch (e) { /* 缓存不可读 → 走实时探测 */ }
    try {
      const bin = this._resolveFfmpegBin();
      if (!bin || !bin.ffprobePath) return '（无 ffprobe，未探测）';
      const { execFile } = require('child_process');
      const out = await new Promise((resolve, reject) => {
        const child = execFile(bin.ffprobePath, [
          '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', p,
        ], { timeout: 15000, encoding: 'utf8', windowsHide: true },
        (err, stdout) => { if (err) reject(err); else resolve(stdout); });
        child.on('error', () => {});
      });
      const j = JSON.parse(out || '{}');
      const v = (j.streams || []).find((x) => x.codec_type === 'video') || {};
      const aud = (j.streams || []).filter((x) => x.codec_type === 'audio');
      const dur = Number((j.format && j.format.duration) || v.duration || 0);
      const w = Number(v.width || 0), h = Number(v.height || 0);
      const parts = [];
      parts.push(w && h ? w + '×' + h : '（无视频流）');
      parts.push(dur > 0 ? (Math.round(dur * 100) / 100) + 's' : '静态（无时长）');
      parts.push(aud.length ? '有音轨' : '无音轨');
      if (v.pix_fmt) parts.push(v.pix_fmt);
      return parts.join(' · ');
    } catch (e) { return '（探测失败）'; }
  }

  // 异步版任务参数快照：并发限流 4 路探测输入文件规格，供 async runTool 在 IPC 中 await
  async _taskSpecTextAsync(task, title, spec, rawSpec) {
    const f = (spec && spec.files) || [];
    const specs = await this._runWithLimit(f, (p) => this._probeToolSpecAsync(p), 4);
    const map = {};
    f.forEach((p, i) => { map[p] = specs[i]; });
    return this._taskSpecText(task, title, spec, rawSpec, map);
  }

  _taskSpecText(task, title, spec, rawSpec, asyncSpecs) {
    const L = [];
    const push = (k, v) => L.push('  ' + String(k).padEnd(14, ' ') + String(v == null ? '' : v));
    L.push('【任务】');
    this._taskSpecHead(push, task, title);
    // 输入清单：逐个列规格。异步路径用预先限流探测好的结果；同步兜底才用同步 ffprobe。
    const probe = asyncSpecs
      ? (p) => asyncSpecs[p]
      : (p) => {
      try {
        const bin = this._resolveFfmpegBin();
        if (!bin || !bin.ffprobePath) return '（无 ffprobe，未探测）';
        const { execFileSync } = require('child_process');   // 局部引入：backend 一贯不在顶层引 child_process
        const out = execFileSync(bin.ffprobePath, [
          '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', p,
        ], { timeout: 15000, encoding: 'utf8', windowsHide: true });
        const j = JSON.parse(out || '{}');
        const v = (j.streams || []).find((x) => x.codec_type === 'video') || {};
        const aud = (j.streams || []).filter((x) => x.codec_type === 'audio');
        const dur = Number((j.format && j.format.duration) || v.duration || 0);
        const w = Number(v.width || 0), h = Number(v.height || 0);
        const parts = [];
        parts.push(w && h ? w + '×' + h : '（无视频流）');
        parts.push(dur > 0 ? (Math.round(dur * 100) / 100) + 's' : '静态（无时长）');
        parts.push(aud.length ? '有音轨' : '无音轨');
        if (v.pix_fmt) parts.push(v.pix_fmt);
        return parts.join(' · ');
      } catch (e) { return '（探测失败）'; }
    };
    L.push('');
    L.push('【输入】');
    const f = (spec && spec.files) || [];
    if (f.length) f.forEach((p, i) => L.push('  ' + String(i + 1) + '. ' + p + '   ' + probe(p)));
    else L.push('  （目录扫描）' + (spec && spec.root ? spec.root : '') + (spec && spec.recursive ? '  含子目录' : ''));
    // 参数：逐项列数值 + 来源标注
    L.push('');
    L.push('【参数】');
    const cv = (spec && spec.params && spec.params.canvas) || {};
    // 参数来源按引擎 DEFAULTS 逐项比对判定，不用前端上报的 touched（漏传/版本不匹配会把改过的值标成默认值，比不标更误导航查）。
    let CV_DEFAULTS = {};
    try { CV_DEFAULTS = require(path.join(this.enginesDir, 'tools', 'canvas-plan.js')).DEFAULTS || {}; } catch (e) { CV_DEFAULTS = {}; }
    const presetName = rawSpec && rawSpec.params && rawSpec.params.presetName;
    // 参数来源判定 + **当时生效的默认值**一并留档：默认值会随版本变化，写死当时数值，新旧版本比对才不失真。
    const srcOf = (k, v) => {
      if (!(k in CV_DEFAULTS)) return '界面设置（该键无引擎默认值）';
      const dft = CV_DEFAULTS[k];
      const same = String(dft) === String(v);
      if (same) return (presetName ? '预设「' + presetName + '」或默认值' : '默认值') + '｜当时默认 ' + String(dft);
      return '界面改过｜当时默认 ' + String(dft);
    };
    const fmt = (obj, skip) => Object.keys(obj || {}).sort().forEach((k) => {
      if (skip && skip.indexOf(k) >= 0) return;
      L.push('  ' + k.padEnd(16) + String(obj[k]) + '   ← ' + srcOf(k, obj[k]));
    });
    // ⚠ 以引擎 DEFAULTS 为基准**补全**：cv 里没出现的键也照样列出（值即引擎默认），否则「没动过这一项」在快照里是空白，答不出参数当时到底是多少、无法解释成片。
    const cvMerged = Object.assign({}, CV_DEFAULTS, cv);
    if (spec && spec.mode === 'canvas') { L.push('  （画布合成参数）'); fmt(cvMerged, ['touched', 'presetName']); }
    else if (spec && Array.isArray(spec.stepIds) && spec.stepIds.length) { L.push('  处理步骤  ' + spec.stepIds.join(' → ')); }
    // 输出策略
    L.push('');
    L.push('【输出】');
    const o = (spec && spec.output) || {};
    L.push('  模式            ' + (o.mode === 'directory' ? '按目录' : '覆盖原文件'));
    L.push('  目录            ' + (o.dir || '（与输入同目录）'));
    L.push('  命名            ' + (o.nameMode === 'suffix' ? '加后缀 ' + (o.suffix || '') : '保持原名'));
    L.push('  冲突            ' + ({ overwrite: '覆盖', skip: '跳过已有', index: '加序号' }[o.onConflict] || o.onConflict));
    L.push('  备份            ' + (o.backup ? '开' : '关') + (o.backup ? '  → ' + (o.backupDir || o.defaultBackupDir || '默认目录') : ''));
    L.push('');
    L.push('【原始入参】' + (spec && spec.mode === 'canvas' ? 'params.canvas' : 'params'));
    let raw = '';
    try { raw = JSON.stringify((spec && spec.params) || {}, null, 2); } catch (e) { raw = '（序列化失败）'; }
    L.push(raw.split('\n').map((s) => '  ' + s).join('\n'));
    return L.join('\n');
  }

  /**
   * 工具任务「重新执行」：按同样参数重跑一遍 —— **不删除任何文件**。
   * 与 rerunTask 的本质区别：工具任务的产物就是被覆盖的源视频，没有第二份副本，
   * 任何"先删旧产物"的动作都可能删掉唯一的那份视频。
   */
  async rerunToolTask(id) {
    const envG = this._envGuard('rerun_tool');
    if (envG) return envG;
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.type !== 'tool') return { ok: false, error: '该任务不是视频处理任务' };
    if (t.status === 'running' || t.status === 'queued' || t.status === 'paused') {
      return { ok: false, error: '进行中的任务不能重新执行' };
    }
    const marker = this._loadMarker(t);
    const env = Object.assign({}, (marker && marker.env) || t.env || {});
    if (!env.TOOL_SPEC) return { ok: false, error: '原任务缺少处理参数，无法重新执行' };
    const nt = this._createTask('tool', String(t.title || '视频处理'), env, '');
    nt.progress.total = (t.progress && t.progress.total) || 0;
    this._enqueueTask(nt);
    this._lg('RUN', 'tool.rerun', '视频处理 · 重新执行（不删除任何文件）· ' + String(t.title || '').slice(0, 50),
      { from: id, to: nt.id });
    try {
      const toolSpec = JSON.parse(env.TOOL_SPEC);
      this._lg('RUN', 'tool.spec', '重新执行 · 任务参数快照 · ' + String(t.title || '').slice(0, 50),
        { spec: await this._taskSpecTextAsync(nt, String(t.title || ''), toolSpec, null) });
    } catch (e4) {}
    return { ok: true, taskId: nt.id };
  }

  // 排队期批量任务改名：仅修改任务快照名、标题与规划输出目录，不触碰工作区原位 TXT
  renameQueuedTask(id, newName) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.type !== 'batch') return { ok: false, error: '仅批量拼接任务支持排队改名' };
    if (t.status !== 'queued' && !(t.status === 'paused' && !t.startedAt)) {
      return { ok: false, error: '仅尚未开始运行的排队或暂停任务可改名' };
    }
    const clean = String(newName == null ? '' : newName)
      .trim()
      .replace(/\.txt$/i, '')
      .replace(/[\\/:*?"<>|]/g, '')
      .trim();
    if (!clean) return { ok: false, error: '配置名称不能为空' };
    const oldTitle = String(t.title || '');
    const proj = oldTitle.includes(' / ') ? oldTitle.split(' / ')[0].trim() : '';
    t.env = Object.assign({}, t.env || {}, { BATCH_CONFIG_NAME: clean });
    t.title = proj ? (proj + ' / ' + clean) : clean;
    t.outDir = '';
    const detail = this._batchTaskOutDetail(t, false);
    if (detail && detail.outDir) t.outDir = detail.outDir;
    this._taskLog(t, '[排队改名] ' + (oldTitle || t.id) + ' → ' + t.title);
    this._lg('MOD', 'task.rename', '排队任务改名 · ' + oldTitle + ' → ' + t.title, { id: t.id, name: clean });
    this.persistTasks();
    this._emitTasks();
    return { ok: true, name: clean, title: t.title, outDir: t.outDir };
  }

  // 生成不撞车的下一个建议配置名（支持末尾字母递增 28E→28F、末尾数字递增 01→02、默认追加 -2）
  _suggestNextConfigName(baseName, existingLowerSet) {
    const base = String(baseName || '').trim().replace(/\.txt$/i, '');
    if (!base) return '新配置';
    const has = (s) => existingLowerSet && existingLowerSet.has(String(s).toLowerCase());
    const incLetters = (letters) => {
      const arr = letters.split('');
      let i = arr.length - 1;
      while (i >= 0) {
        const code = arr[i].charCodeAt(0);
        const isLower = code >= 97 && code <= 122;
        const limit = isLower ? 122 : 90;
        const start = isLower ? 97 : 65;
        if (code < limit) { arr[i] = String.fromCharCode(code + 1); return arr.join(''); }
        arr[i] = String.fromCharCode(start);
        i--;
      }
      const first = letters.charCodeAt(0);
      const padChar = (first >= 97 && first <= 122) ? 'a' : 'A';
      return padChar + arr.join('');
    };
    const nextOnce = (s) => {
      const mNum = /^(.*?)(\d+)$/.exec(s);
      if (mNum) {
        const width = mNum[2].length;
        const nextNum = String(parseInt(mNum[2], 10) + 1).padStart(width, '0');
        return mNum[1] + nextNum;
      }
      const mAlpha = /^(.*?)([A-Za-z]{1,2})$/.exec(s);
      if (mAlpha && mAlpha[1].length > 0) {
        return mAlpha[1] + incLetters(mAlpha[2]);
      }
      return s + '-2';
    };
    let cand = nextOnce(base);
    for (let guard = 0; guard < 100 && has(cand); guard++) {
      cand = nextOnce(cand);
    }
    return cand;
  }

  // 当日同名碰撞检测：核查同项目当日已提交批量任务与当日输出目录，返回冲突详情与建议新名
  checkBatchNameConflict(project, configName) {
    const proj = String(project || '').trim();
    const name = String(configName || '').trim().replace(/\.txt$/i, '');
    if (!proj || !name) return { ok: true, conflict: false, reasons: [], suggestedName: name };
    const now = new Date();
    const bizDate = new Date(now.getTime());
    if (bizDate.getHours() < 4) bizDate.setDate(bizDate.getDate() - 1);
    const pad2 = (n) => (n < 10 ? '0' : '') + n;
    const todayMmdd = pad2(bizDate.getMonth() + 1) + pad2(bizDate.getDate());
    const todayMonth = (bizDate.getMonth() + 1) + '月';
    const nameLower = name.toLowerCase();
    const existingLower = new Set([nameLower]);
    const existingTasks = [];
    const existingDirs = [];

    // ① 查当日同项目的批量任务（排除已手动取消的 stopped）
    for (const t of this.tasks.values()) {
      if (!t || t.type !== 'batch' || t.status === 'stopped') continue;
      const tGroupDate = t.groupDate || this._taskGroupDate('batch', t.env, t.createdAt);
      if (tGroupDate !== todayMmdd) continue;
      const tTitle = String(t.title || '');
      const tProj = tTitle.includes(' / ') ? tTitle.split(' / ')[0].trim() : '';
      if (tProj && tProj.toLowerCase() !== proj.toLowerCase()) continue;
      const tName = (t.env && t.env.BATCH_CONFIG_NAME && String(t.env.BATCH_CONFIG_NAME).trim())
        || (tTitle.includes(' / ') ? tTitle.split(' / ').slice(1).join(' / ').trim() : '')
        || (t.env && t.env.REPLICA_TXT ? path.basename(String(t.env.REPLICA_TXT), '.txt') : '');
      if (!tName) continue;
      existingLower.add(tName.toLowerCase());
      if (tName.toLowerCase() === nameLower) {
        existingTasks.push({ id: t.id, status: t.status, title: t.title });
      }
    }

    // ② 查当日输出目录内已有成片文件夹与配置名
    const projDir = this._projectDir ? this._projectDir(proj) : path.join(this.root || '', proj);
    const dayDir = path.join(projDir, todayMonth, todayMmdd);
    try {
      if (fs.existsSync(dayDir) && fs.statSync(dayDir).isDirectory()) {
        for (const ent of fs.readdirSync(dayDir, { withFileTypes: true })) {
          const nm = String(ent.name || '');
          if (ent.isDirectory()) {
            const m = /^\d{4}-\d{1,2}时\d{1,2}分-(.+)-成片(?:-\d+)?$/.exec(nm);
            if (m && m[1]) {
              existingLower.add(m[1].toLowerCase());
              if (m[1].toLowerCase() === nameLower) existingDirs.push(nm);
            }
          } else if (ent.isFile() && /\.txt$/i.test(nm) && !LOG_NAME_RE.test(nm)) {
            existingLower.add(nm.replace(/\.txt$/i, '').toLowerCase());
          }
        }
      }
    } catch (e) {}

    const reasons = [];
    if (existingTasks.length) reasons.push('今日已有 ' + existingTasks.length + ' 条同名批量任务');
    if (existingDirs.length) reasons.push('今日目录已有 ' + existingDirs.length + ' 个同名成片文件夹');
    const suggestedName = this._suggestNextConfigName(name, existingLower);
    return {
      ok: true,
      conflict: reasons.length > 0,
      reasons,
      existingTasks,
      existingDirs,
      suggestedName,
    };
  }

  runBatch(filePath, count, group) {
    const envG = this._envGuard('run_batch');
    if (envG) return envG;
    if (!this.shouldUseNodeEngine('batch')) return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验程序文件' };
    const notSet = this._settingsError('batch');
    if (notSet.length) return { ok: false, error: '批量拼接参数未设置：' + notSet.join('、') + '，请到 设置-批量拼接 中配置后再启动' };
    const b = this.config.batch || {};
    const env = Object.assign({ REPLICA_TXT: path.resolve(filePath) }, this._cacheEnvBase());
    Object.assign(env, {
      BATCH_MAX_DURATION: String(b.max_duration),
      BATCH_MAX_RETRY: String(b.max_retry),
      BATCH_SPEED_LIMIT: String(b.speed_limit),
      BATCH_TXT_PREFIX: (Array.isArray(b.txt_prefix) ? b.txt_prefix : String(b.txt_prefix == null ? '' : b.txt_prefix)).map(String).filter((x) => String(x).trim() !== '').join(';'),
      BATCH_PRODUCER: String(b.producer).trim(),
      BATCH_SUFFIX_MARK: String(b.suffix_mark == null ? '' : b.suffix_mark).trim(),
    });
    const countStr = String(count).trim();
    if (/^\d+$/.test(countStr) && parseInt(countStr, 10) > 0) env.BATCH_COUNT = countStr;
    const groupStr = String(group).trim();
    env.BATCH_GROUP = /^\d+$/.test(groupStr) && parseInt(groupStr, 10) > 0 ? groupStr : '0';
    // 任务提交时刻：排队跨天运行时，成片命名/日志/输出目录按提交日期而非运行日期
    env.BATCH_SUBMIT_TS = String(Date.now());
    env.REPLICA_NO_WAIT = '1';
    const task = this._enqueueTask(this._createTask('batch', this._taskTitle(filePath), env, filePath));
    // 排队即预填预计成片数/分组数（配置底部输入），运行后由输出解析覆写 total
    const preTotal = parseInt(String(count), 10) || 0;
    const preGroup = parseInt(String(group), 10) || 0;
    if (preTotal > 0) task.progress.total = preTotal;
    if (preGroup > 0) task.progress.groupCount = preGroup;
    return { ok: true, taskId: task.id };
  }

  runReplica(logPath, mode = 1, entryVideo, opts) {
    const envG = this._envGuard('run_replica');
    if (envG) return envG;
    if (!this.shouldUseNodeEngine('replica')) return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验程序文件' };
    const notSet = this._settingsError('replica');
    if (notSet.length) return { ok: false, error: '视频复刻参数未设置：' + notSet.join('、') + '，请到 设置-视频复刻 中配置后再启动' };
    const r = this.config.replica || {};
    // 全局参数（成片时长上限 / 加速阈值 / 每档轮数）与批量拼接共用同一套 —— 复刻不单独设置
    const b = this.config.batch || {};
    const o = opts || {};
    const num = (v, dft) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : dft; };
    const boolOn = (v, dft) => (v === undefined || v === null) ? (dft !== false) : (v === true);
    const env = Object.assign({
      REPLICA_TXT: path.resolve(logPath),
      REPLICA_MODE: String(mode) === '2' ? '2' : '1',
      REPLICA_NO_WAIT: '1',
      // 全局参数（与批量拼接共用同一套，复刻不单独设置）：成片时长上限 / 加速阈值 / 每档轮数
      BATCH_MAX_DURATION: String(b.max_duration),
      BATCH_SPEED_LIMIT: String(b.speed_limit),
      BATCH_MAX_RETRY: String(b.max_retry),
      // 重复度区间：本次任务弹窗传入优先，未传则用设置里的默认值与默认启用状态（下限=至少替换到的占比；上限=尽量避免超过，超过会被平台判为全新视频）
      REPLICA_DEDUP_RATIO: String(num(o.dedupRatio, r.dedup_ratio)),
      REPLICA_DEDUP_MIN: String(num(o.dedupRatio, r.dedup_ratio)),
      REPLICA_DEDUP_MAX: String(num(o.dedupRatioMax, r.dedup_ratio_max)),
      REPLICA_DEDUP_MIN_ON: boolOn(o.dedupRatioOn, r.dedup_ratio_on) ? '1' : '0',
      REPLICA_DEDUP_MAX_ON: boolOn(o.dedupRatioMaxOn, r.dedup_ratio_max_on) ? '1' : '0',
    }, this._cacheEnvBase());
    // 任务提交时刻：排队跨天运行时，复刻命名/日志/输出目录按提交日期而非运行日期
    env.REPLICA_SUBMIT_TS = String(Date.now());
    // 仅复刻日志中的单个指定成片（右侧「复刻」按钮/批量选择传入成片名）
    if (entryVideo) env.REPLICA_ONLY_NAME = String(entryVideo).trim();
    const modeLabel = String(mode) === '2' ? '去重' : '原片';
    const task = this._enqueueTask(this._createTask('replica', this._replicaTaskTitle(logPath, modeLabel), env, logPath));
    return { ok: true, taskId: task.id };
  }

  // 多选批量复刻合单：同日志或跨日志多条勾选统一合并为 1 条复刻任务卡片执行
  runReplicaBatch(items, mode = 1, opts) {
    const envG = this._envGuard('run_replica');
    if (envG) return envG;
    if (!this.shouldUseNodeEngine('replica')) return { ok: false, error: '程序文件不完整（缺少运行组件），请重新安装或校验程序文件' };
    const notSet = this._settingsError('replica');
    if (notSet.length) return { ok: false, error: '视频复刻参数未设置：' + notSet.join('、') + '，请到 设置-视频复刻 中配置后再启动' };
    const rawList = Array.isArray(items) ? items : [];
    const normalized = [];
    const seen = new Set();
    for (const it of rawList) {
      if (!it || typeof it !== 'object') continue;
      const lp = String(it.logPath || it.path || '').trim();
      if (!lp) continue;
      const abs = path.resolve(lp);
      const vn = String(it.videoName || it.video || '').trim();
      const key = abs.toLowerCase() + '\n' + vn.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { logPath: abs, videoName: vn };
      if (it.outputDir) entry.outputDir = path.resolve(String(it.outputDir));
      normalized.push(entry);
    }
    if (!normalized.length) return { ok: false, error: '未选择任何需要复刻的成片' };

    const r = this.config.replica || {};
    const b = this.config.batch || {};
    const o = opts || {};
    const num = (v, dft) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : dft; };
    const boolOn = (v, dft) => (v === undefined || v === null) ? (dft !== false) : (v === true);
    const modeStr = String(mode) === '2' ? '2' : '1';
    const modeLabel = modeStr === '2' ? '去重' : '原片';
    const uniqueLogs = Array.from(new Set(normalized.map((x) => x.logPath.toLowerCase())));

    const env = Object.assign({
      REPLICA_TXT: normalized[0].logPath,
      REPLICA_MODE: modeStr,
      REPLICA_NO_WAIT: '1',
      BATCH_MAX_DURATION: String(b.max_duration),
      BATCH_SPEED_LIMIT: String(b.speed_limit),
      BATCH_MAX_RETRY: String(b.max_retry),
      REPLICA_DEDUP_RATIO: String(num(o.dedupRatio, r.dedup_ratio)),
      REPLICA_DEDUP_MIN: String(num(o.dedupRatio, r.dedup_ratio)),
      REPLICA_DEDUP_MAX: String(num(o.dedupRatioMax, r.dedup_ratio_max)),
      REPLICA_DEDUP_MIN_ON: boolOn(o.dedupRatioOn, r.dedup_ratio_on) ? '1' : '0',
      REPLICA_DEDUP_MAX_ON: boolOn(o.dedupRatioMaxOn, r.dedup_ratio_max_on) ? '1' : '0',
      REPLICA_SUBMIT_TS: String(Date.now()),
    }, this._cacheEnvBase());

    let title = '';
    const sameLogWithNames = uniqueLogs.length === 1 && normalized.every((x) => !!x.videoName);
    if (sameLogWithNames) {
      env.REPLICA_ONLY_NAMES = normalized.map((x) => x.videoName).join(';');
      const baseTitle = this._replicaTaskTitle(normalized[0].logPath, modeLabel);
      title = normalized.length > 1 ? (baseTitle + '（' + normalized.length + '片）') : baseTitle;
      const task = this._createTask('replica', title, env, normalized[0].logPath);
      task.progress.total = normalized.length;
      this._enqueueTask(task);
      return { ok: true, taskId: task.id, count: normalized.length };
    }

    // 跨多份日志合单：写入任务专属 REPLICA_BATCH_SPEC 任务单，由单次引擎启动统一调度执行
    title = '批量复刻 · ' + normalized.length + ' 个成片（' + uniqueLogs.length + ' 份日志）/' + modeLabel;
    const task = this._createTask('replica', title, env, normalized[0].logPath);
    const specPath = this._replicaSpecPath(task.id);
    try {
      if (specPath) {
        fs.mkdirSync(path.dirname(specPath), { recursive: true });
        fs.writeFileSync(specPath, JSON.stringify({ items: normalized }, null, 2), 'utf8');
        task.env.REPLICA_BATCH_SPEC = specPath;
      } else {
        task.env.REPLICA_BATCH_SPEC = JSON.stringify({ items: normalized });
      }
    } catch (e) {
      task.env.REPLICA_BATCH_SPEC = JSON.stringify({ items: normalized });
    }
    task.progress.total = normalized.length;
    this._enqueueTask(task);
    return { ok: true, taskId: task.id, count: normalized.length, logs: uniqueLogs.length };
  }

  // 断点续跑：失败/中断/停止的复刻任务，仅续跑失败/未完成的成片，不删除已成功产物。
  // 从 failedVideos 或日志中提取失败成片名，构造 REPLICA_ONLY_NAMES 新任务。
  async continueReplica(id, opts) {
    const envG = this._envGuard('continue_task');
    if (envG) return envG;
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    const softPaused = t._softPaused === true && t.status === 'paused';
    if (!softPaused && t.status !== 'error' && t.status !== 'interrupted' && t.status !== 'stopped') {
      return { ok: false, error: '仅失败/中断/停止的任务可继续制作' };
    }
    // 续跑入口（replica / batch 共用；mask 走 continueMask）：
    // batch 的成片名含日期前缀、输出目录含提交时刻，故续跑必须复用原环境变量（尤其 BATCH_SUBMIT_TS），
    // 否则续跑产物会落到新日期目录、名字前缀也变，无法与首次归为同一批
    if (t.type !== 'replica' && t.type !== 'batch') return { ok: false, error: '仅复刻/批量任务支持继续制作' };
    // 收集失败成片名：优先 failedVideos（运行时逐条记录），回退日志行解析
    const failNames = new Set();
    if (Array.isArray(t.failedVideos)) {
      for (const f of t.failedVideos) {
        const nm = (f && f.name) ? String(f.name).trim() : '';
        if (!nm) continue;
        // 「第N个」是「命名前失败」的【序号占位】（由失败成片序号协议行写入 failedVideos），
        // 不是真实成片名 —— 必须归入 failedIndices 走序号补做，**绝不能进「按成片名解析序号」通道**：
        // 否则引擎会拿「第4个;第6个;…」去反解序号、必然失败（且提示自相矛盾）。
        const pm = /^第(\d+)个$/.exec(nm);
        if (pm) {
          const n = parseInt(pm[1], 10);
          if (Number.isInteger(n) && n > 0) {
            t.failedIndices = t.failedIndices || [];
            if (t.failedIndices.indexOf(n) < 0) t.failedIndices.push(n);
          }
          continue;
        }
        failNames.add(nm);
      }
    }
    if (!failNames.size) {
      for (const ln of (t.log || [])) {
        const m = /❌ 失败成片：([^|]+)/.exec(String(ln));
        if (m) failNames.add(String(m[1]).trim());
      }
    }
    // 如果没有失败记录，但已完成条目 < 总数，则尝试从 marker 推断未完成的条目
    if (!failNames.size) {
      const marker = this._loadMarker(t);
      const doneVideos = (marker && Array.isArray(marker.videos) ? marker.videos : []);
      if (doneVideos.length) {
        // 路由 A0（跨日志复刻合单）：读取 REPLICA_BATCH_SPEC，扣除已产出的成片即为待续项
        const srcEnv = t.env || {};
        if (t.type === 'replica' && srcEnv.REPLICA_BATCH_SPEC) {
          try {
            const rawSpec = String(srcEnv.REPLICA_BATCH_SPEC).trim();
            const specObj = fs.existsSync(rawSpec) ? JSON.parse(fs.readFileSync(rawSpec, 'utf8')) : JSON.parse(rawSpec);
            if (specObj && Array.isArray(specObj.items)) {
              const stripDonePrefix = (fn) => path.basename(String(fn || '')).replace(/^\d{6}改\d*-/, '').toLowerCase();
              const doneNorm = new Set(doneVideos.map((v) => stripDonePrefix(v)));
              for (const it of specObj.items) {
                const vn = String((it && it.videoName) || '').trim();
                if (!vn) continue;
                const key = stripDonePrefix(vn);
                const keyMp4 = key.endsWith('.mp4') ? key : (key + '.mp4');
                if (!doneNorm.has(key) && !doneNorm.has(keyMp4)) failNames.add(vn);
              }
            }
          } catch (e) {}
        }
        // 路由 A1（同日志多选复刻）：若原任务限定了 REPLICA_ONLY_NAMES，仅从限定清单扣除已完成项
        if (!failNames.size && t.type === 'replica' && srcEnv.REPLICA_ONLY_NAMES) {
          const stripDonePrefix = (fn) => path.basename(String(fn || '')).replace(/^\d{6}改\d*-/, '').toLowerCase();
          const doneNorm = new Set(doneVideos.map((v) => stripDonePrefix(v)));
          for (const rawNm of String(srcEnv.REPLICA_ONLY_NAMES).split(';').map((s) => s.trim()).filter(Boolean)) {
            const key = stripDonePrefix(rawNm);
            const keyMp4 = key.endsWith('.mp4') ? key : (key + '.mp4');
            if (!doneNorm.has(key) && !doneNorm.has(keyMp4)) failNames.add(rawNm);
          }
        }
        // 路由 A（复刻）：源 TXT 本身就是成片名清单，减去已完成的即为未完成项
        const srcPath = srcEnv.REPLICA_TXT ? String(srcEnv.REPLICA_TXT).trim() : '';
        if (!failNames.size && srcPath && fs.existsSync(srcPath)) {
          try {
            const srcLines = fs.readFileSync(srcPath, 'utf-8').split('\n').filter((l) => (l || '').trim());
            const doneBases = new Set(doneVideos.map((v) => path.basename(v)));
            for (const line of srcLines) {
              const ln = line.trim();
              if (ln.endsWith('.mp4') && !ln.includes('\\') && !ln.includes('/') && !doneBases.has(ln)) failNames.add(ln);
            }
          } catch (e) {}
        }
        // 路由 B（批量）：源 TXT 是素材配置而非成片名清单，路由 A 必然一无所获。
        // 按「应有 total 片 − 已产出序号」反推缺失序号，再用已产出成片名作模板构造名字 ——
        // 引擎只从名字里反解序号（parseOnlyNameIndex），不比对完整名，故模板 + 目标序号即足够。
        if (!failNames.size && t.type === 'batch') {
          const plannedTotal = (t.progress && t.progress.total) || 0;
          // 序号反解与名字构造须与引擎的 parseOnlyNameIndex 同口径：末段 = 可选后缀标识
          // （不含短横与数字）+ 序号 + 可选组后缀。既兼容「配置了后缀标识」的名字
          // （...-A2A.mp4），也兼容漏掉分隔符产出的名字（...-resume2A.mp4）。
          const idxOf = (n) => { const m = /-([^-\d]*)(\d+)([A-Z]?)\.mp4$/i.exec(String(n)); return m ? parseInt(m[2], 10) : 0; };
          const doneIdx = new Set();
          for (const v of doneVideos) { const i = idxOf(path.basename(String(v))); if (i > 0) doneIdx.add(i); }
          // 成片目录里实际存在的文件也算已完成（标记可能未含最后一刻的产出）
          const markerOutDir = marker && marker.batchOutDir ? String(marker.batchOutDir) : '';
          if (markerOutDir && fs.existsSync(markerOutDir)) {
            try { for (const f of fs.readdirSync(markerOutDir)) { const i = idxOf(f); if (i > 0) doneIdx.add(i); } } catch (e) {}
          }
          if (plannedTotal > 0 && doneIdx.size > 0) {
            const sample = path.basename(String(doneVideos[0]));
            // 捕获组顺序：$1 后缀标识 / $2 原序号 / $3 组后缀 —— 替换串只能用 $1 与 $3，用 $2 会把「原序号」当成组后缀拼进去（...-21.mp4）
            const mkName = (i) => sample.replace(/-([^-\d]*)(\d+)([A-Z]?)\.mp4$/i, '-$1' + i + '$3.mp4');
            for (let i = 1; i <= plannedTotal; i++) if (!doneIdx.has(i)) failNames.add(mkName(i));
          }
        }
      }
    }
    // ③ 兜底：从**磁盘实际产物**反推待补序号。
    //   中断/停止的任务本来就没有失败记录；失败序号也可能因引擎异常未落盘
    //   （引擎在 thrStep 作用域崩溃 → failIndex 未执行 → 任务标为 error、失败记录为空 → 续跑只能整批重做）。
    //   ⚠ 此处不得引用 `src`：它在本函数后面才声明（TDZ），会抛 "Cannot access 'src' before initialization"。
    if (!failNames.size && t.type === 'batch') {
    // 产物校验排进空闲队列后台跑
      this._enqueueOutputPrune(t);
      const missing = this._batchMissingIndices(t, '');
      if (missing.length) {
        t.failedIndices = missing.slice();                        // 走序号补做（最精确）
        for (const n of missing) failNames.add('第' + n + '个');   // 兼容既有"按名收集"通道
        try {
          this._lg('RUN', 'resume.infer',
            '续跑范围由磁盘产物反推 · 待补 ' + missing.length + ' 片 · ' + missing.slice(0, 12).join(',')
            + (missing.length > 12 ? '…' : ''),
            { id: t.id, total: Number((t.env || {}).BATCH_COUNT) || 0, missing: missing.slice(0, 40) });
        } catch (e) {}
      }
    }
    if (!failNames.size) {
      this._lg('RUN', 'resume.fail',
        '续跑中止 · 既无失败记录也无从标记反推 · ' + t.type + ' · ' + String(t.title || '').slice(0, 50),
        { id: t.id, failedVideos: (t.failedVideos || []).length, logLines: (t.log || []).length });
      return { ok: false, error: '没有发现需要续跑的成片，请检查任务日志' };
    }
    const namesArr = [...failNames].filter(Boolean);
    // 构造续跑环境：复用原任务环境变量，仅追加过滤变量
    const env = Object.assign({}, t.env || {});
    let src = env.REPLICA_TXT ? String(env.REPLICA_TXT) : '';
    if (!src) return { ok: false, error: '原任务缺少 TXT 配置，无法继续制作' };
    // ⚠ 演练模式（opts.dryRun）：只算出「会补做哪些」，**不删原任务、不建任务、不入队**。
    //   验证/诊断脚本一律用它 —— 本方法默认行为会真正启动引擎与 ffmpeg
    //   （只读核对必须走 dryRun）。
    if (opts && opts.dryRun) {
      const idxDry = Array.isArray(t.failedIndices) ? t.failedIndices.filter((n) => Number.isInteger(n) && n > 0) : [];
      const missDry = (!failNames.size && t.type === 'batch') ? this._batchMissingIndices(t, '') : [];
      const willDo = (t.type === 'batch' && (idxDry.length || missDry.length))
        ? (idxDry.length ? idxDry : missDry)
        : null;
      return {
        ok: true, dryRun: true, type: t.type,
        count: willDo ? willDo.length : [...failNames].filter(Boolean).length,
        indices: willDo || undefined,
        names: [...failNames].filter(Boolean).slice(0, 40),
        env: this._envBrief(env),
      };
    }
    // 续跑沿用原任务 id / 输出目录 / 快照 / 日志
    this._markRunStop(t);
    const task = t;
    const batchTotal0 = Number((env || {}).BATCH_COUNT) || Number((t.progress || {}).batchTotal) || 0;
    if (t.type === 'batch') {
      // 配置 TXT 在首次运行时已被移入成片目录作为正本（引擎与 PS1 同语义），续跑必须按成片目录重定位，否则旧路径已失效 → 引擎报「配置文件不可用（可能已被移动、重命名或删除）」
      const relocated = this._locateBatchConfig(src, t);
      if (relocated) { src = relocated; env.REPLICA_TXT = relocated; }
      // batch：只重做失败成片对应的「序号」，其余逻辑（命名/分组）仍按原始 BATCH_COUNT/BATCH_GROUP 计算；
      // 提交时刻刻意不刷新 → 成片命名前缀、输出目录、拼接日志均与首次一致（续跑即补做同一批的缺片）。
      // 显式指定原输出目录
      try {
        const realDir = (this._batchTaskOutDetail(t, true) || {}).outDir || '';
        if (realDir && fs.existsSync(realDir)) env.BATCH_OUT_DIR = realDir;
      } catch (e) {}
      // 命名前的失败只能按序号补做：优先用 failedIndices（BATCH_ONLY_INDEX），没有序号时才退回按成片名过滤（BATCH_ONLY_NAMES）。
      const idxArr = Array.isArray(t.failedIndices) ? t.failedIndices.filter((n) => Number.isInteger(n) && n > 0) : [];
      if (idxArr.length) {
        env.BATCH_ONLY_INDEX = idxArr.join(';');
        delete env.BATCH_ONLY_NAMES;
      } else {
        env.BATCH_ONLY_NAMES = namesArr.join(';');
      }
    } else {
      if (env.REPLICA_BATCH_SPEC) {
        // 跨日志合单续跑：按待补成片名过滤原任务单，只重做未成功子项
        try {
          let specObj = null;
          const rawSpec = String(env.REPLICA_BATCH_SPEC).trim();
          if (fs.existsSync(rawSpec)) specObj = JSON.parse(fs.readFileSync(rawSpec, 'utf8'));
          else specObj = JSON.parse(rawSpec);
          if (specObj && Array.isArray(specObj.items)) {
            const wantSet = new Set(namesArr.map((s) => path.basename(String(s)).toLowerCase()));
            const wantStem = new Set(namesArr.map((s) => path.basename(String(s), path.extname(String(s))).toLowerCase()));
            const filtered = specObj.items.filter((it) => {
              const vn = path.basename(String((it && it.videoName) || '')).toLowerCase();
              const vs = vn.replace(/\.[^.]+$/, '');
              return wantSet.has(vn) || wantStem.has(vs);
            });
            if (filtered.length) {
              const nextSpecPath = this._replicaSpecPath(t.id);
              if (nextSpecPath) {
                fs.mkdirSync(path.dirname(nextSpecPath), { recursive: true });
                fs.writeFileSync(nextSpecPath, JSON.stringify({ items: filtered }, null, 2), 'utf8');
                env.REPLICA_BATCH_SPEC = nextSpecPath;
              } else {
                env.REPLICA_BATCH_SPEC = JSON.stringify({ items: filtered });
              }
            }
          }
        } catch (e) { /* 过滤失败则回退 REPLICA_ONLY_NAMES */ }
      }
      env.REPLICA_ONLY_NAMES = namesArr.join(';');
      // 续写进原目录，不刷新提交时刻
      try {
        const realOut = String(t.outDir || '').trim();
        if (realOut && fs.existsSync(realOut)) env.REPLICA_OUTPUT_DIR = realOut;
      } catch (e) {}
    }
    // 本次补做数量与本批口径（前端用 batchBase / resumeIndices 展示「已有 X 片 · 本次补 Y 片」）
    const onlyCnt = (t.type === 'batch' && env.BATCH_ONLY_INDEX)
      ? String(env.BATCH_ONLY_INDEX).split(';').filter(Boolean).length
      : namesArr.length;
    const batchBase = t.type === 'batch' ? Math.max(0, batchTotal0 - onlyCnt) : 0;
    t.env = env;
    t.srcPath = src || t.srcPath;
    t.status = 'queued';
    t.paused = false;
    t.endedAt = null;
    t.failReason = '';
    t.failedVideos = [];
    t.progress = Object.assign({}, t.progress, {
      current: batchBase || (t.progress || {}).current || 0,
      total: batchTotal0 || onlyCnt,
      batchTotal: batchTotal0 || 0,
      batchBase: batchBase,
    });
    delete t.progress.resumeIndices;   // 序号清单只进后端日志，不进任务日志/持久化
    this._enqueueTask(task);
    this._lg('RUN', 'resume.create',
      '继续制作 · ' + t.type + ' · 补做 ' + onlyCnt + ' 片 · 沿用原任务与目录'
      + (t.type === 'batch' ? ' · 命名与输出目录同首次' : ''),
      { id: t.id,
        onlyVar: t.type === 'batch' ? (env.BATCH_ONLY_INDEX ? 'BATCH_ONLY_INDEX' : 'BATCH_ONLY_NAMES') : 'REPLICA_ONLY_NAMES',
        only: namesArr.slice(0, 40),
        env: this._envBrief(env) });
    const realCount = onlyCnt;
    return { ok: true, taskId: task.id, count: realCount };
  }

  // 批量任务续跑的配置重定位。
  // 背景：配置正本在首次运行时被移入成片目录归档（引擎与 PS1 同语义），续跑沿用旧路径必然失效。
  // 关键约束：成片名里含「配置所在目录名」，若直接改用归档路径，续跑产物名会多出一段目录名；
  //   故必须先复制回原路径再以原路径运行（复制幂等，引擎读到后会再次移回原位置）。
  _batchMissingIndices(t, src) {
    try {
      const total = Number((t.env || {}).BATCH_COUNT) || 0;
      if (!total) return [];
      const detail = this._batchTaskOutDetail(t, true);
      const dir = (detail && detail.outDir) || path.dirname(String(src || ''));
      if (!dir) return [];
      let names = [];
      // 目录不存在 ⇒ 一个成片都没产出。此时**不该走续跑**（没有可"续"的东西，
      // 整批重做才是对的），所以这里返回空数组让续跑自然中止 ——
      // 界面据此只显示「重新开始」，不显示「继续制作」。
      try { names = fs.readdirSync(dir); } catch (e) { return []; }
      const done = new Set();
      for (const f of names) {
        // 临时产物不算完成（引擎先写 `*.mp4.tmp`、成功后原子改名，见 batch/index.js）：否则编码中途留下的半截文件会被当成"已完成"，该序号被永久跳过。
        if (/\.tmp\.mp4$|\.mp4\.tmp$/i.test(f) || /\.bak$/i.test(f)) continue;
        if (!VIDEO_EXTS.has(path.extname(f).toLowerCase())) continue;
        const m = /-([^-\d]*)(\d+)([A-Z]?)$/.exec(path.basename(f, path.extname(f)));
        if (m) { const n = parseInt(m[2], 10); if (n > 0) done.add(n); }
      }
      // 目录里一个**正式产物**都没有（首次运行 / 损坏产物刚被清理掉）→ 整批都要做。
      // ⚠ 这里必须返回全集而不是空数组：否则「清理损坏产物之后反推为空」会让续跑彻底没有目标
      //   （清了 3 个损坏文件后反推变成空，比不清理还糟）。
      if (!done.size) {
        const all = [];
        for (let i = 1; i <= total; i++) all.push(i);
        return all;
      }
      const missing = [];
      for (let i = 1; i <= total; i++) if (!done.has(i)) missing.push(i);
      return missing;
    } catch (e) { return []; }
  }

  // 续跑前的产物校验与清理（清理可能存在的失败成片，如编码到一半损坏的）：
  // 反推「还缺哪些序号」看的是文件在不在，而**半截文件也在** —— 不清理会把损坏成片当成已完成、永久跳过该序号。
  // ⚠ 只在能明确判定损坏时才动文件：`*.mp4.tmp` 直接删；ffprobe 明确报损坏 → 改名留证；超时/启动失败/权限错误 → 一律不动。
  // ⚠ opts.dryRun：只报告会怎么处理，绝不改文件（验证/诊断脚本一律用它）。

  // 这批成片是否已经齐了（按目录里实际存在的序号去重计数，只认序号不认分组后缀）
  _outputsComplete(task) {
    try {
      const detail = this._batchTaskOutDetail(task, true);
      const dir = detail && detail.outDir;
      if (!dir || !fs.existsSync(dir)) return false;
      const total = Number((task.env || {}).BATCH_COUNT) || 0;
      if (total <= 0) return false;
      const seen = new Set();
      for (const f of fs.readdirSync(dir)) {
        const m = /-(\d+)[A-Z]?\.[A-Za-z0-9]+$/i.exec(f);
        if (!m) continue;
        const i = parseInt(m[1], 10);
        if (i >= 1 && i <= total) seen.add(i);
      }
      return seen.size >= total;
    } catch (e) { return false; }
  }

  // 续跑前产物体检入空闲队列
  _enqueueOutputPrune(t) {
    const id = t && t.id;
    if (!id) return;
    try {
      this._verifyEnqueue('prune', id, async () => {
        const cur = this.tasks.get(id);
        if (!cur) return;
        const out = await this._pruneBrokenOutputs(cur, {});
        if (!out.broken.length) return;
        // 序号明细只进后端日志
        try {
          this._lg('DEL', 'resume.prune.async',
            '续跑后台校验 · 损坏成片 ' + out.broken.length + ' 个已移出（回收站可还原）· 下次「继续制作」自动补做',
            { id: id, broken: out.broken.slice(0, 20).map((b) => b.name), checked: out.checked, skipped: out.skipped });
        } catch (e) {}
      });
    } catch (e) {}
  }

  async _pruneBrokenOutputs(task, opts) {
    const dryRun = !!(opts && opts.dryRun);
    const out = { dir: '', checked: 0, broken: [], temps: [], skipped: 0 };
    try {
      const detail = this._batchTaskOutDetail(task, true);
      const dir = detail && detail.outDir;
      if (!dir) return out;
      out.dir = dir;
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { return out; }
      // ① 临时/残缺命名：引擎的临时产物（`*.mp4.tmp`）**直接删除**（无保留价值）；其它可疑残留改名留证
      const tempRe = /(\.tmp\.mp4$|\.tmp$|\.part$|\.ytdl$|\.temp$|^\d+-temp|temp-\d+)/i;
      for (const f of names) {
        if (!tempRe.test(f)) continue;
        const p = path.join(dir, f);
        // 仅引擎临时产物可永久删除：现行 `<随机>.tmp`（纯字母数字单段，tempNameFor 生成）
        // + 历史形态 `*.tmp.mp4` / `*.mp4.tmp`；其它 .tmp（含点/横杠等非引擎命名）保守走改名留证
        const tmpPath = (/(\.tmp\.mp4$|\.mp4\.tmp$)/i.test(f) || /^[0-9a-z]{6,}\.tmp$/i.test(f)) ? p : '';
        try {
          if (tmpPath) {
            if (dryRun) out.temps.push(f + '(演练：将删除)');
            else { fs.unlinkSync(tmpPath); out.temps.push(f + '(已删)'); }
          } else { fs.renameSync(p, p + '.broken-' + Date.now() + '.bak'); out.temps.push(f); }
        } catch (e) {}
      }
      // ② ffprobe 逐个校验（能读出正时长才算可播放）
      const bin = this._resolveFfmpegBin();
      const ffprobe = bin && bin.ffprobePath;
      const vids = names.filter((f) => !/\.tmp\.mp4$|\.mp4\.tmp$/i.test(f) && !/\.bak$/i.test(f) && VIDEO_EXTS.has(path.extname(f).toLowerCase()));
      if (!ffprobe || !vids.length) { out.checked = 0; return out; }
      // 按修改时间倒序取最近若干个校验
      // 逐个校验整目录会让「继续制作」在几百个成片时卡上几十秒。
      const ranked = vids.map((f) => {
        let m = 0;
        try { m = fs.statSync(path.join(dir, f)).mtimeMs; } catch (e) {}
        return { f, m };
      }).sort((a, b) => b.m - a.m);
      const targets = ranked.slice(0, PRUNE_PROBE_LIMIT).map((x) => x.f);
      out.skipped = Math.max(0, vids.length - targets.length);
      const probeOne = (file) => new Promise((resolve) => {
        try {
          require('child_process').execFile(ffprobe,
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(dir, file)],
            { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
              const dur = parseFloat(String(stdout || '').trim());
              if (!err && isFinite(dur) && dur > 0) return resolve({ state: 'ok' });
              // 只有 ffprobe **确实跑起来并明确报错**时 stderr 才可信；超时/启动失败一律不下结论
              const msg = String(stderr || (err && err.message) || '');
              const conclusive = /moov atom not found|Invalid data found|could not find codec parameters/i.test(msg);
              resolve({ state: conclusive ? 'broken' : 'unknown', msg: msg.slice(0, 200) });
            });
        } catch (e) { resolve({ state: 'unknown', msg: String((e && e.message) || e) }); }
      });
      // ffprobe 并发数
      const probed = [];
      for (let i = 0; i < targets.length; i += 4) {
        const batch = targets.slice(i, i + 4);
        const rs = await Promise.all(batch.map((f) => probeOne(f)));
        for (let k = 0; k < batch.length; k++) probed.push({ f: batch[k], r: rs[k] });
      }
      for (const { f, r } of probed) {
        out.checked++;
        const fsp = fs.promises;
        const p = path.join(dir, f);
        let size = 0;
        try { size = (await fsp.stat(p)).size; } catch (e) { continue; }
        if (r.state === 'ok') continue;
        if (r.state === 'unknown') { out.skipped++; continue; }   // 无法判定 → 绝不替用户下结论
        // 明确损坏：移出成片目录（该序号回到未完成）。走集中式 soft 级，失败自动落数据目录暂存区。
        let recycled = false;
        if (dryRun) {
          out.broken.push({ name: f, size, recycled: false, dryRun: true });
        } else {
          try { recycled = !!this._recycleFile(p, '续跑前校验判定损坏成片：' + f); } catch (e) { recycled = false; }
          out.broken.push({ name: f, size, recycled });
        }
        // 让路：逐个校验本身就慢，期间把事件循环交还出去
        await new Promise((r2) => setImmediate(r2));
      }
      if (out.broken.length || out.temps.length || out.skipped) {
        try {
          this._lg('DEL', 'resume.prune',
            '续跑前产物校验 · 损坏 ' + out.broken.length + ' 个（已移出成片目录·回收站可还原）/ 临时 ' + out.temps.length + ' 个（已删）'
            + ' / 无法判定 ' + out.skipped + ' 个（未改动）· 共校验 ' + out.checked,
            { dir, broken: out.broken.slice(0, 10), temps: out.temps.slice(0, 10), skipped: out.skipped, checked: out.checked });
        } catch (e) {}
      }
    } catch (e) {}
    return out;
  }

  _locateBatchConfig(oldPath, t) {
    const cur = String(oldPath || '');
    if (!cur) return '';
    const probe = Object.assign({}, t, { env: Object.assign({}, (t && t.env) || {}, { REPLICA_TXT: cur }) });
    return this._ensureTaskTxt(probe);
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
