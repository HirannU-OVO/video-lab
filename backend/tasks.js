// Video Lab 后端领域模块：不可变任务快照、任务队列、持久化、产物清理与引擎 JSON-Lines 调度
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
  // ── 不可变任务快照 ──
  // 入队时将配置固化为任务专属不可变快照，引擎直接读取快照执行；用户工作区原位 TXT 保持只读，不覆写也不搬走。
  _txtSnapPath(taskId) {
    return this.storageDir ? path.join(this.storageDir, 'txt-snap', String(taskId) + '.txt') : '';
  }
  _replicaSpecPath(taskId) {
    return this.storageDir ? path.join(this.storageDir, 'txt-snap', String(taskId) + '.replica.json') : '';
  }
  /**
   * 删掉某个任务的提交快照（含跨日志复刻任务单）。
   * 统一出口：任务记录消失后由 persistTasks / clearTask 统一回收。
   */
  _dropTxtSnap(taskId) {
    try { fs.unlinkSync(this._txtSnapPath(taskId)); } catch (e) { /* 无快照或已清都无妨 */ }
    try { this._hardDelete(this._replicaSpecPath(taskId)); } catch (e) { /* 无任务单或已清都无妨 */ }
  }
  _snapshotTaskTxt(task) {
    try {
      const src = String((task && task.env && task.env.REPLICA_TXT) || '').trim();
      const dst = this._txtSnapPath(task && task.id);
      if (!src || !dst || !fs.existsSync(src) || !fs.statSync(src).isFile()) return;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } catch (e) { /* 快照失败不阻断入队 */ }
  }
  _restoreTaskTxt(task) {
    // 不可变快照由引擎经 BATCH_CONFIG_SNAP 直接读取，不写回覆盖工作区原位文件
    return;
  }

  // 只读解析任务可用配置路径：优先原位路径，缺失时返回任务不可变快照路径，不写回覆盖工作区文件。
  _ensureTaskTxt(task, opts) {
    const src = String((task && task.env && task.env.REPLICA_TXT) || '').trim();
    const snap = task && task.id ? this._txtSnapPath(task.id) : '';
    const hasSnap = !!(snap && fs.existsSync(snap));
    let alive = false;
    try { alive = !!(src && fs.existsSync(src) && fs.statSync(src).size > 0); } catch (e) { alive = false; }
    if (alive) return src;
    if (hasSnap) return snap;
    return '';
  }

  _createTask(type, title, env, srcPath) {
    const id = 'task_' + (++this.taskSeq) + '_' + Date.now().toString(36);
    const task = {
      id, type, title, env: Object.assign({}, env),
      pid: null, status: 'queued', lockState: 'unknown', progress: { current: 0, total: 0 },
      failReason: '', log: [],
      createdAt: Date.now(), startedAt: null, endedAt: null, _stopRequested: false,
      accumMs: 0, runStartAt: 0,   // 实际耗时：累计制（见 taskElapsed）
      planPos: 0,
      outDir: this._taskOutDir(type, srcPath, env),
      groupDate: this._taskGroupDate(type, env, Date.now()), // 业务归属日 MMDD：凌晨0-4点完成/提交归前一天（仅前端排序使用，不展示）
    };
    this.tasks.set(id, task);
    this._snapshotTaskTxt(task);
    // 任务参数快照 → 既有 app-<date>.log（**不另开文件种类**）：.log 族按 app/engine 划分职责，不按任务另开一类。
    try {
      if (env && typeof env === 'object' && !env.TOOL_SPEC) {
        this._lg('RUN', 'task.spec', '任务参数快照 · ' + title, { spec: this._taskSpecTextEnv(task, title, env) });
      }
    } catch (e4) { /* 快照失败不影响任务 */ }
    this._emitTasks();
    return task;
  }

  // 任务成片文件夹：批量任务按提交时刻+配置名精确推算（与脚本实际输出目录一致）；
  // 其余类型取源 TXT 所在目录下以「成片」结尾的子目录。
  // 找不到即返回空串：绝不回退成源目录 —— 源目录放着原始日志与素材，一旦被当成成片目录用于打开/删除会误伤业务文件。
  _taskOutDir(type, srcPath, env) {
    // 视频处理工具没有「成片目录」概念 —— 必须显式返回空串。否则会落到下面的「找以成片结尾的子目录」分支，把源目录旁的成片目录当成工具任务的产物目录，而那正是后续删除类操作的目标。
    if (type === 'tool') return '';
    if (type === 'mask') {
      const out = String((env && env.MASK_OUTPUT_DIR) || '').trim();
      return out ? path.resolve(out) : '';
    }
    if (type === 'batch') {
      const detail = this._batchTaskOutDetail({ env: env || {}, createdAt: Date.now() });
      if (detail && detail.outDir) return detail.outDir;
      return '';
    }
    const d = path.dirname(path.resolve(srcPath));
    try {
      for (const e of fs.readdirSync(d)) {
        if (String(e).endsWith('成片')) {
          const f = path.join(d, e);
          if (fs.statSync(f).isDirectory()) return f;
        }
      }
    } catch (e2) {}
    return '';
  }

  // 业务归属日（MMDD）：按任务提交/创建时刻，凌晨 0-4 点归入前一天（跨日任务视同昨天产出）。
  // 批量/遮罩任务优先取提交时刻（*_SUBMIT_TS），缺失时用创建时刻兜底；仅用于前端排序，不展示。
  _taskGroupDate(type, env, createdAt) {
    if (type !== 'batch' && type !== 'mask') return '';
    const ts = Number(env && env.MASK_SUBMIT_TS) || Number(env && env.BATCH_SUBMIT_TS) || Number(env && env.REPLICA_SUBMIT_TS) || Number(createdAt) || Date.now();
    const d = new Date(ts);
    if (d.getHours() < 4) d.setDate(d.getDate() - 1);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return p(d.getMonth() + 1) + p(d.getDate());
  }

  // 计时段开始：首次开始时记 startedAt（后续继续不再改），并起一个运行段
  _markRunStart(t) {
    if (!t) return;
    const now = Date.now();
    if (!t.startedAt) t.startedAt = now;
    if (!t.runStartAt) t.runStartAt = now;
    t.endedAt = null;
  }

// 计时段结束：把这一段并入累计值
  _markRunStop(t) {
    if (!t || !t.runStartAt) return;
    t.accumMs = (Number(t.accumMs) || 0) + (Date.now() - Number(t.runStartAt));
    t.runStartAt = 0;
  }

  // 排队执行：无运行任务则立即启动，否则进入队列（软件安排制作顺序）
  _enqueueTask(task) {
    // 分配计划序号（新建任务/恢复任务都经由此处或 resumeTask 分配）
    if (!task.planPos) task.planPos = ++this._planSeq;
    if (!this._runningTaskId) {
      this._runningTaskId = task.id;
      task.status = 'running';
      this._markRunStart(task);
      this._taskLog(task, '[开始运行]');
      this._emitTasks();
      this._spawnEngine(task.type, task.env, task);
    } else {
      task.status = 'queued';
      this._markRunStop(task);   // 排队等待不算运行耗时
      this._taskLog(task, '[已加入执行队列，等待前序任务完成]');
      this._taskQueue.push(task.id);
      this._emitTasks();
    }
    return task;
  }

  // 当前任务结束（正常/失败/停止）后启动队列中的下一个任务
  _startNextQueued() {
    while (this._taskQueue.length) {
      const id = this._taskQueue.shift();
      const t = this.tasks.get(id);
      if (!t || t.status === 'stopped' || t._cancelled) continue;
      // 兜底：批量任务复跑时锁定首次成片目录。任何「重开/队列轮转」路径若漏带 BATCH_OUT_DIR，
      // 引擎会因原目录已存在而顺延建「-成片-2」，空目录又令序号幂等失效 → 整批重做。
      if (t.type === 'batch' && t.outDir && fs.existsSync(t.outDir) && !t.env.BATCH_OUT_DIR) {
        t.env = Object.assign({}, t.env, { BATCH_OUT_DIR: t.outDir });
      }
      this._runningTaskId = id;
      t.status = 'running';
      this._markRunStart(t);
      this._taskLog(t, '[前序任务完成，开始运行本任务]');
      this._emitTasks();
      this._spawnEngine(t.type, t.env, t);
      return;
    }
  }

  // 置顶排队任务：让它成为下一个执行的任务（软件安排顺序）
  pinTask(id) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status !== 'queued') return { ok: false, error: '仅排队中的任务可置顶' };
    const i = this._taskQueue.indexOf(id);
    if (i > 0) { this._taskQueue.splice(i, 1); this._taskQueue.unshift(id); }
    // 重算队列计划序号，使显示顺序与执行顺序一致
    this._taskQueue.forEach((qid, k) => { this.tasks.get(qid).planPos = k + 1; });
    this._taskLog(t, '[已置顶，成为下一个执行的任务]');
    this._emitTasks();
    return { ok: true };
  }

  // 手动重排待运行顺序（拖拽排序）：ids 为「排队+暂停」任务的完整混合序列（不含运行中/已结束）
  //   按 ids 顺序重建执行队列并重算所有待运行任务的计划序号；暂停任务的冻结顺位（resumeIdx）同步刷新
  reorderTasks(ids) {
    if (!Array.isArray(ids)) return { ok: false, error: '参数无效' };
    const waiting = [];
    this.tasks.forEach((t, id) => {
      if (t.status === 'queued' || t.status === 'paused') waiting.push(id);
    });
    const cur = new Set(waiting);
    const given = new Set(ids.filter((id) => cur.has(id)));
    if (cur.size !== given.size || ids.length !== waiting.length) return { ok: false, error: '排序参数与待运行任务不一致' };
    for (const id of ids) if (!cur.has(id)) return { ok: false, error: '排序参数包含不可排序的任务' };
    const queue = [];
    let ord = 0;
    for (const id of ids) {
      const t = this.tasks.get(id);
      t.planPos = ++ord;
      // 暂停任务：前方待运行任务数 = 它在 ids 序列中的位置，作为新的冻结顺位
      if (t.status === 'paused') t.resumeIdx = ord - 1;
      else if (t.status === 'queued') queue.push(id);
    }
    this._taskQueue = queue;
    this._emitTasks();
    return { ok: true };
  }

  // 从任务日志中提取人类可读的失败原因（不展示代码/堆栈）
  _deriveFailReason(task) {
    const lines = task.log || [];
    // 环境是否仍可用：决定「无合格视频」到底是环境问题还是素材问题 —— ⚠ 探测失败与「确实不合规」共用同一句引擎日志，不加区分会把人引向分辨率/时长排查。
    const envBad = !this.quickEnvCheck().ok;
    const rules = [
      [/连续\s*\d+\s*次重试无法找到满足时长的组合/, '多次尝试仍无法找到符合时长要求的视频组合'],
      [/部分输入文件不存在/, '部分输入视频文件不存在'],
      [/无有效视频片段/, '没有可用于拼接的有效视频片段'],
      [/一次性编码失败/, '视频编码失败（请检查源视频与 ffmpeg）'],
      [/无法自动修复/, '存在缺失的视频片段且无法自动修复'],
      [/检测到\s*\d+\s*个片段不存在/, '存在缺失的视频片段'],
      // ⚠ 两个分支都要留：新文案（里没有可用素材）+ 旧文案（过滤后无任何合规视频）——历史任务的日志里写的是旧句，去掉旧分支会让「重开旧任务」的原因归类失效。
      [/路径\s*.+?\s*(过滤后无任何合规视频|里没有可用素材)/, envBad ? 'FFmpeg / FFprobe 不可用' : '没有可用素材（只认竖版 1080×1920 且有时长的视频）'],
      [/以下路径无法通过索引自动修复/, '存在无法解析的视频路径，请检查 TXT 配置'],
      [/水印必须是有效PNG文件/, '水印文件无效（必须为 PNG 图片）'],
      [/无有效视频文件夹/, '没有可用的视频文件夹'],
      [/不是TXT格式/, '指定的文件不是 TXT 格式'],
      [/检测到重复成片名/, '存在重复的成片名'],
      [/全局异常/, '运行过程中出现异常'],
      [/(脚本|任务)完成（有错误）/, '运行出错'],
      [/ffmpeg|ffprobe/, 'FFmpeg 组件不可用'],
    ];
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      for (const [re, msg] of rules) {
        if (re.test(line)) return msg;
      }
    }
    return '运行失败';
  }

  // 任务的成片是否还在磁盘上：仅对「已产出过」的已结束任务判定。
  // 用途是列表提示（成片消失时标题置灰），任务行本身始终保留；
  // 从未产出的任务（未开始即失败等）不参与判定，避免把正常状态显示为异常。
  _taskOutputProbes(t) {
    if (!t) return null;
    const st = String(t.status || '');
    if (st !== 'done' && st !== 'stopped' && st !== 'error' && st !== 'interrupted') return null;
    // 产出证据：标记清单 / 日志中的「成片完成」/ 批量任务的真实输出目录记录
    const marker = this._loadMarker(t);
    const marked = (marker && Array.isArray(marker.videos)) ? marker.videos.filter(Boolean) : [];
    const logged = [];
    for (const ln of (t.log || [])) {
      const m = /✅ 成片完成：(.+)$/.exec(ln);
      if (m) logged.push(String(m[1]).trim());
    }
    const outDirAuth = this._taskOutDirFromLog(t);
    const hadOutput = marked.length > 0 || logged.length > 0 || (t.type === 'batch' && !!outDirAuth);
    if (!hadOutput) return null;
    return { files: marked.concat(logged).filter(Boolean), dir: outDirAuth || t.outDir || '' };
  }
  _taskHasOutput(t) {
    if (!t) return true;
    // 纯内存判定（零 IO）：结论来自 verify_cache（启动只读库）+ 空闲队列的后台校验。
    // 无结论 / 已过期 → 乐观返回 true，该任务已在队列里（见 _prewarmHasOutputAsync），
    // 校验完成后写回库并增量刷新界面（自愈）。**任何情况下都不做同步磁盘探测**（同步 stat/readdir 是冷启动冻结的源头）。
    const memo = this._hasOutputMemo && this._hasOutputMemo.get(t.id);
    const ttl = (memo && memo.ttl) || HAS_OUTPUT_PERSIST_TTL_MS;
    if (memo && (Date.now() - memo.at) < ttl) return memo.v;
    return true;
  }

  snapshotTasks() {
    const list = [];
    this.tasks.forEach((t) => {
      // 首次进入运行态时打点（惰性：覆盖直接启动/队列轮到/恢复启动所有路径）
      if (t.status === 'running' && !t.startedAt) t.startedAt = Date.now();
      list.push({
        id: t.id, type: t.type, title: t.title, pid: t.pid,
        status: t.status, lockState: t.lockState, paused: !!t.paused,
        progress: t.progress || { current: 0, total: 0 }, failReason: t.failReason || '',
        createdAt: t.createdAt, startedAt: t.startedAt || null, endedAt: t.endedAt, outDir: t.outDir || '',
        groupDate: typeof t.groupDate === 'string' ? t.groupDate : '', // 业务归属日（前端排序用，不展示）
        softPaused: t._softPaused === true,   // 软暂停待续任务（继续时按类型补缺片/接续）
        // 任务总用时（秒）：首次开始至今的墙钟时间；已结束任务取结束时间
        elapsedSec: taskElapsed(t),
        // 计划序号：排队任务=队列第几位；暂停任务=冻结的显示顺位；显示与恢复插队都以此为准
        pos: t.planPos || 0,
        resumeIdx: typeof t.resumeIdx === 'number' ? t.resumeIdx : null,
        queueTotal: this._taskQueue.length,
        // 成片是否仍在磁盘（仅产出过的已结束任务会为 false）：前端据此提示，不影响任务行本身
        hasOutput: this._taskHasOutput(t),
        log: t.log.slice(-500),
      });
    });
    // 展示排序：运行中 → 待运行区 → 已结束（按创建时间）。
    // 待运行区显示顺序：按「恢复所有暂停任务后的最终队列顺序」呈现 ——
    // 排队任务保持执行队列次序，暂停任务按冻结顺位（resumeIdx）插入到对应位置，与「暂停时几号、继续后几号」一致。
    const ordered = [];
    this._taskQueue.forEach((qid) => { if (this.tasks.get(qid)) ordered.push(qid); });
    list.filter((t) => t.status === 'paused')
      .sort((x, y) => (x.resumeIdx ?? 1e9) - (y.resumeIdx ?? 1e9))
      .forEach((p) => { ordered.splice(Math.min(p.resumeIdx ?? ordered.length, ordered.length), 0, p.id); });
    const orderIdx = new Map();
    ordered.forEach((id, k) => orderIdx.set(id, k));
    list.sort((a, b) => {
      const rank = (s) => (s === 'running' ? 0 : s === 'queued' || s === 'paused' ? 1 : 2);
      const ra = rank(a.status), rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      if (ra === 1) {
        const ia = orderIdx.has(a.id) ? orderIdx.get(a.id) : 1e9;
        const ib = orderIdx.has(b.id) ? orderIdx.get(b.id) : 1e9;
        if (ia !== ib) return ia - ib;
        return a.createdAt - b.createdAt;
      }
      return a.createdAt - b.createdAt;
    });
    // 待运行区显示序号：仅排队任务连续编号（暂停任务显示圆点、不占号，不影响队伍正常序号展示）
    let waitN = 0;
    for (const it of list) {
      if (it.status === 'queued') { waitN++; it.displayPos = waitN; }
    }
    return list;
  }

  // 查询单个任务状态详情
  getTask(taskId) {
    if (!taskId) return { ok: false, error: '缺少 taskId' };
    const list = this.snapshotTasks();
    const task = list.find((t) => t.id === String(taskId));
    if (!task) return { ok: false, error: '未找到任务: ' + taskId };
    return { ok: true, task };
  }

  _emitTasks() {
  if (this.onTasksChanged) this.onTasksChanged(this.snapshotTasks());
  this._schedulePersist();
  }

  // ── 任务列表持久化（tasks + task_logs 分表 + cache_kv.plan_seq）──
  // 状态变化节流落盘，回收/正常退出时保证落盘；重启后保留任务直到手动清空。
  // 日志按行独立存储：状态变更只重写任务主体，日志仅在追加时写新增行（日志是任务数据里体积最大的部分）。
  _schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => { this._persistTimer = null; this.persistTasks(); }, 200);
  }
  persistTasks() {
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null; }
    if (!this._useDbCache()) return; // 纯内存态：任务列表本次会话不落盘
    const store = this._cacheStore;
    try {
      store.transaction(() => {
        // 列表中已不存在的任务：连同其日志行与提交快照一并删除
        // ⚠ 快照必须跟着任务走：它只在任务启动前用于还原配置，任务没了就永远用不上；
        //   而删任务的路径不止一条（单条清除 / 重新开始 / 续跑 / 批量清除），在这里统一回收最不容易漏。
        const keep = new Set(this.tasks.keys());
        for (const id of store.listTaskIds()) {
          if (keep.has(id)) continue;
          store.removeTask(id);
          this._dropTxtSnap(id);
        }
        for (const t of this.tasks.values()) {
          const body = {
            id: t.id, type: t.type, title: t.title, env: t.env || {},
            status: t.status, lockState: t.lockState, progress: t.progress || { current: 0, total: 0 },
            failReason: t.failReason || '', paused: !!t.paused,
            createdAt: t.createdAt, startedAt: t.startedAt || null, endedAt: t.endedAt, planPos: t.planPos || 0,
            // 实际运行耗时累计（毫秒）：与 runStartAt 配对构成耗时，续跑/重启都靠它接续
            accumMs: Number(t.accumMs) || 0,
            resumeIdx: typeof t.resumeIdx === 'number' ? t.resumeIdx : null,
            outDir: t.outDir || '', _stopRequested: !!t._stopRequested,
      // 软暂停标记落盘
      _softPaused: t._softPaused === true,
            groupDate: typeof t.groupDate === 'string' ? t.groupDate : '',
            failedVideos: Array.isArray(t.failedVideos) ? t.failedVideos.slice(-100) : [],
            // 失败成片【序号】：续跑按序号补做的唯一依据，**必须随任务落盘** ——
            // 否则实例重启后续跑会退化成「按成片名解析」，而 failedVideos 里的「第N个」是占位名，必然解析失败。
            failedIndices: Array.isArray(t.failedIndices)
              ? t.failedIndices.filter((n) => Number.isInteger(n) && n > 0).slice(-500) : [],
          };
          // 增量落盘：payload 序列化串与日志长度都没变就跳过，避免 200ms 周期空写整张 tasks 表
          const payload = JSON.stringify(body);
          const all = t.log || [];
          const saved = typeof t._savedLogLen === 'number' ? t._savedLogLen : 0;
          const payloadChanged = t._savedPayloadSig !== payload;
          if (!payloadChanged && all.length === saved) continue;
          if (payloadChanged) {
            store.upsertTask({
              id: t.id, seq: parseInt(String(t.id).replace(/\D/g, ''), 10) || 0,
              type: t.type || '', status: t.status || '', title: t.title || '',
              createdAt: t.createdAt || 0, updatedAt: t.endedAt || t.startedAt || t.createdAt || Date.now(),
              payload,
            });
            t._savedPayloadSig = payload;
          }
          // 日志：保留末尾 500 行。新增且未溢出窗口时只追加新行；否则整体重写。
          if (all.length !== saved) {
            if (all.length > saved && all.length <= 500) store.appendTaskLog(t.id, saved, all.slice(saved));
            else store.setTaskLog(t.id, all.slice(-500));
            t._savedLogLen = all.length;
          }
        }
        const planSeq = String(this._planSeq);
        if (this._savedPlanSeq !== planSeq) {
          store.setKv('plan_seq', planSeq);
          this._savedPlanSeq = planSeq;
        }
      });
    } catch (e) {
      // 不静默吞错：任务列表写坏会导致整批任务记录丢失，必须能从日志定位
      console.error('[tasks] 任务列表落盘失败（本次变更已丢弃，下次状态变化会重试）：' + ((e && e.message) || e));
    }
  }
  // 启动时恢复上次会话的任务列表（退出前已做 running→interrupted、queued→paused 转换）
  restoreTasks() {
    // 待异步校验输出目录的批量任务（见 _verifyBatchOutDirs）：声明在 try 外，保证同步段即使异常，已收集的目录校验仍会继续（校验本身失败也被吞掉，不影响任务恢复）
    const pendingOut = [];
    try {
      if (!this._useDbCache()) return;
      const store = this._cacheStore;
      const _t0 = Date.now();
      const rows = store.listTasks();
      const _t1 = Date.now();
      for (const row of rows) {
        let t = null;
        try { t = JSON.parse(row.payload); } catch (e) { continue; }
        if (!t || typeof t.id !== 'string') continue;
        if (this.tasks.has(t.id)) continue;
        if (t.status !== 'paused' && t.status !== 'done' && t.status !== 'stopped' && t.status !== 'error' && t.status !== 'interrupted'
          && t.status !== 'queued' && t.status !== 'running') continue;
        t.log = store.getTaskLog(t.id);
        const restored = Object.assign({}, t, { env: t.env || {}, pid: null, progress: t.progress || { current: 0, total: 0 }, log: Array.isArray(t.log) ? t.log : [], failedVideos: Array.isArray(t.failedVideos) ? t.failedVideos : [],
          failedIndices: Array.isArray(t.failedIndices) ? t.failedIndices.filter((n) => Number.isInteger(n) && n > 0) : [] });
          // 旧格式任务的耗时折算进 accumMs
        if (!restored.accumMs && Number(restored.startedAt)) {
          const st = Number(restored.startedAt);
          const endRef = Number(restored.endedAt) || Date.now();
          restored.accumMs = Math.max(0, endRef - st - (Number(restored.totalPausedMs) || 0));
        }
        // 强杀/异常退出恢复兜底：非终态任务转为可继续状态，避免任务从列表凭空消失（正常退出走 shutdownTasks 已完成转换，此处仅兜底）
        if (restored.status === 'queued') {
          restored.status = 'paused'; restored.paused = true;
          this._taskLog(restored, '[上次异常退出，排队任务已转为暂停]', { dedupe: true });
        } else if (restored.status === 'running') {
          restored.status = 'interrupted'; restored.paused = false;
          restored.runStartAt = 0;   // 引擎进程已随上次退出消失，这段不再计入
          restored.endedAt = restored.endedAt || Date.now();
          this._taskLog(restored, '[上次异常退出，任务已中断，可继续制作]', { dedupe: true });
        } else if (restored.status === 'paused' && restored._softPaused) {
          // 软暂停任务：转中断后走「继续制作」自动接续
          restored.status = 'interrupted'; restored.paused = false;
          restored.runStartAt = 0;
          restored.endedAt = restored.endedAt || Date.now();
          const softSid = restored.id;
          // 延后到启动关键路径结束
          setTimeout(() => {
            if (!this.tasks.has(softSid)) return;
            Promise.resolve(this.continueReplica(softSid, { auto: true })).then((r) => {
              if (r && r.ok) return;
              const cur = this.tasks.get(softSid);
              if (!cur) return;
              // 成片已齐（无缺失可补）时补判完成
              if (r && /没有发现需要续跑的成片/.test(String(r.error || '')) && this._outputsComplete(cur)) {
                cur.status = 'done';
                cur.endedAt = cur.endedAt || Date.now();
                this._markRunStop(cur);
                this._taskLog(cur, '[自动恢复] 成片已齐，标记为已完成', { dedupe: true });
                try { this._emitTasks(); } catch (e) {}
                return;
              }
              this._taskLog(cur, '[自动恢复] 未继续：' + String((r && r.error) || '未知原因'), { dedupe: true });
            }).catch((e) => {
              try { this._lg('RUN', 'task.autoResume.fail', '软暂停任务自动恢复失败：' + String((e && e.message) || e), { id: softSid }); } catch (e2) {}
            });
          }, 2500);
          this._taskLog(restored, '[上次退出时处于软暂停，将自动继续制作]', { dedupe: true });
        } else if (restored.status === 'paused' && restored.startedAt) {
          // 跑过任务的暂停：引擎已随退出消失，按中断处理
          restored.status = 'interrupted'; restored.paused = false;
          restored.runStartAt = 0;
          restored.endedAt = restored.endedAt || Date.now();
          delete restored._softPaused;
          this._taskLog(restored, '[上次异常退出，暂停中的任务已转为中断，可继续制作]', { dedupe: true });
        }
        // 批量任务缺归属日时按提交/创建时刻补算（凌晨0-4点归前一天）
        if (restored.type === 'batch' && typeof restored.groupDate !== 'string') restored.groupDate = this._taskGroupDate(restored.type, restored.env, restored.createdAt);
        // 批量任务的成片文件夹：记录指向有效目录（含人工迁移/手工修正后）则保留；
        // 失效时仅按本任务提交时刻+配置名确定性推算规范路径，绝不跨日搜索猜替代品（见 _verifyBatchOutDirs）。
        // ⚠ 校验必须**异步**：此处位于启动关键路径，同步 existsSync 会逐任务冷访问磁盘，机械盘上会冻住主进程。
        if (restored.type === 'batch') pendingOut.push(restored);
        restored._savedLogLen = restored.log.length; // 已与库一致，避免下次持久化重复重写
        this.tasks.set(restored.id, restored);
        // 历史脏 ID 的数字部分可能极大（科学计数法形态）：超出安全整数一律不采纳，否则 taskSeq 永远停在 e 记法大数上，新 ID 的数字部分 ++ 无效且只能靠时间戳后缀保唯一
        const n = parseInt(String(t.id).replace(/\D/g, ''), 10);
        if (Number.isSafeInteger(n) && n > this.taskSeq) this.taskSeq = n;
      }
      const _t2 = Date.now();
      const planSeq = parseInt(store.getKv('plan_seq') || '0', 10) || 0;
      if (planSeq > this._planSeq) this._planSeq = planSeq;
      // 任务快照 emit：_taskHasOutput 为纯内存判定（零 IO，见该方法注释），可安全立即 emit
      if (this.tasks.size) this._emitTasks();
      this._gcOrphanMarkers(); // 任务恢复完成后回收孤儿标记（任务不存在的残留）
      // 启动结束后推一次队列
      setTimeout(() => {
        try {
          if (!this._runningTaskId && this._taskQueue && this._taskQueue.length) this._startNextQueued();
        } catch (e) {}
      }, 2000);
      const _t3 = Date.now();
      // 分段留痕：冷启动卡顿定位依据（读库 / 主循环 / GC 三段，另记待异步校验的输出目录数）
      this._lg('SYS', 'task.restore',
        '任务恢复完成（同步段 ' + (_t3 - _t0) + 'ms · 读库 ' + (_t1 - _t0) + ' / 主循环 ' + (_t2 - _t1) + ' / GC ' + (_t3 - _t2) + ' · 任务 ' + rows.length + ' 条 · 待异步校验输出目录 ' + pendingOut.length + ' 条）',
        { dbMs: _t1 - _t0, loopMs: _t2 - _t1, gcMs: _t3 - _t2, tasks: rows.length, pendingOut: pendingOut.length });
    } catch (e) {}
    // 输出目录校验：**一律入队**（异步、串行、节流）—— 不在启动窗口内打素材盘 IO，由空闲队列的启动保护期与让路机制决定何时真正执行（比"启动期判断"更准确）。
    if (pendingOut.length) {
      this._verifyEnqueue('outdirverify', this.root, () => this._verifyBatchOutDirs(pendingOut));
    }
    // 启动只读库：把已持久化的成片存在性结论载入内存（一次查询、零文件 IO），
    // 其余待校验项**只入队**（空闲队列串行执行，见 _prewarmHasOutputAsync / _idleKick）
    try { this._loadHasOutputFromStore(); } catch (e) {}
    try { this._prewarmHasOutputAsync(); } catch (e) {}
    // 维护性任务统一入队（启动期不做任何同步扫盘）：过期锁清理等
    try { this._verifyEnqueue('cleanlocks', this.root, () => this._cleanupStaleLocks()); } catch (e) {}
    // 自动兜底（与上面同款：只入队，启动期不扫盘）：覆盖 preview\ 残留与超 30 天快照，跨「当前 + 历史」数据根。
    try { this._verifyEnqueue('legacysweep', this.root, () => this._sweepLegacyAuto().catch(() => {})); } catch (e) {}
    // 日志级别持久化恢复（否则级别只在本会话生效，重启回 info）：入空闲队列而不是启动路径 —— 读它需要同步打开 settings.db，那正是启动期硬约束禁止的。
    try { this._idleEnqueue('loglevel:' + this.root, () => this._restoreLogLevel()); } catch (e) {}
  }

  // 配置保持原位只读、任务执行读取不可变快照，启动期无需向工作区回写配置
  _healTaskTxt() {
    return 0;
  }
  // 启动后异步预热「成片是否仍在磁盘」判定所需的目录/文件元数据。
  _idleEnqueue(key, run) {
    if (!key || typeof run !== 'function') return false;
    if (!this._idleJobs) this._idleJobs = [];
    if (this._idleJobs.some((j) => j.key === key)) return false;   // 去重：同一项不重复排队
    this._idleJobs.push({ key, run });
    this._idleKick();
    return true;
  }

  // ── 统一空闲校验 worker（冷启动相关的 IO 一律走这里）──
  // 所有后台校验（索引重扫 / 复刻清单 / GC / 成片存在性 / 输出目录 / 锁清理）统一从本入口入队：
  // 埋点统一（每次一条 `verify.<kind>`：耗时 / 让路 / 成败）、让路统一（job 内 `ctx.shouldYield()` 自行分片）、命名统一。
  _verifyEnqueue(kind, scope, run) {
    const k = String(kind || 'verify');
    const key = k + ':' + String(scope == null ? '' : scope);
    return this._idleEnqueue(key, async () => {
      const t0 = Date.now();
      let yields = 0;
      const ctx = {
        kind: k,
        shouldYield: () => { const y = this._shouldYieldToForeground(); if (y) yields++; return y; },
      };
      let ok = true;
      let err = '';
      try { await run(ctx); } catch (e) { ok = false; err = String((e && e.message) || e); }
      // 逐条记「后台校验 · kind · Nms」无诊断价值（核验结论见各自业务日志），
      // 仅失败或让路过才留痕：让路说明前台有活动，可能与卡顿相关。
      if (!ok || yields) {
        try {
          this._lg('SYS', 'verify.' + k,
            '后台校验 · ' + k + ' · ' + (Date.now() - t0) + 'ms'
            + (yields ? ' · 让路 ' + yields + ' 次' : '') + (ok ? '' : ' · 失败'),
            { kind: k, ms: Date.now() - t0, yields, ok, error: err || undefined });
        } catch (e) {}
      }
    });
  }

  /** 前台是否应当被让路：有任务在跑/排队，或最近刚有前台活动（读/点/任务操作）。
   *  注意它是"查询"而非"中断" —— 由各 job 自己在安全点调用并分片让出。 */
  _shouldYieldToForeground() {
    try {
      if (this.hasRunningTask && this.hasRunningTask()) return true;
      if (this.hasQueuedTask && this.hasQueuedTask()) return true;
      const fg = this._lastForegroundAt || 0;
      return !!(fg && (Date.now() - fg) < IDLE_FOREGROUND_HOLD_MS);
    } catch (e) { return false; }
  }

  _idleKick() {
    if (this._idleRunning) {
      // 看门狗：超时后放弃当前 job
      const startedAt = this._idleJobStartedAt || 0;
      if (startedAt && (Date.now() - startedAt) < IDLE_JOB_TIMEOUT_MS) return;
      this._idleRunning = false;
      this._idleJobStartedAt = 0;
      this._idleStats.timeout = (this._idleStats.timeout || 0) + 1;
    }
    if (!this._idleJobs || !this._idleJobs.length) return;
    // 启动保护期：到点前不消费（首屏渲染期间绝不与前台争 IO）
    const waitBoot = Math.max(0, (this._idleStartAt || 0) - Date.now());
    if (waitBoot > 0) { setTimeout(() => this._idleKick(), Math.min(waitBoot, 5000)); return; }
    this._idleRunning = true;
    const step = async () => {
      if (!this._idleJobs.length) { this._idleRunning = false; this._idleJobStartedAt = 0; return; }
      // 正在出片时让路，仅排队时照常消费
      let running = false;
      let queued = false;
      try { running = this.hasRunningTask(); queued = this.hasQueuedTask(); } catch (e) { running = false; }
      // 前台刚有活动（渲染/读取）也让路 —— 照预检测的「行内优先、后台让路」
      const fgRecent = this._lastForegroundAt && (Date.now() - this._lastForegroundAt) < IDLE_FOREGROUND_HOLD_MS;
      if (running || fgRecent) { this._idleRunning = false; this._idleJobStartedAt = 0; setTimeout(() => this._idleKick(), 5000); return; }
      if (queued) this._idleDelayMs = Math.max(this._idleDelayMs, 500);   // 有排队任务：放慢但不停止
      const job = this._idleJobs.shift();
      const t0 = Date.now();
      this._idleJobStartedAt = t0;
      try { await job.run(); } catch (e) {}
      this._idleJobStartedAt = 0;
      const dt = Date.now() - t0;
      this._idleStats.done++;
      this._idleStats.maxMs = Math.max(this._idleStats.maxMs, dt);
      // ★ 自适应节流：这就是"后台检测"的核心 —— 用实际耗时决定节奏，不需要事先知道盘冷不冷
      if (dt > 150) { this._idleDelayMs = Math.min(2000, this._idleDelayMs * 2); this._idleStats.slow++; }
      else if (dt < 20) { this._idleDelayMs = Math.max(10, Math.round(this._idleDelayMs / 2)); this._idleStats.fast++; }
      setTimeout(step, this._idleDelayMs);
    };
    setTimeout(step, this._idleDelayMs);
  }

  // 队列状态（埋点/排查用）
  idleQueueState() {
    return {
      pending: (this._idleJobs || []).length, running: !!this._idleRunning,
      delayMs: this._idleDelayMs, done: this._idleStats.done,
      slow: this._idleStats.slow, fast: this._idleStats.fast, maxMs: this._idleStats.maxMs,
    };
  }

  // 把队列跑空，注意要同时等 `_idleRunning` 结束：job 是**出队后才执行**的，只看队列长度会提前返回。
  async drainIdleQueue(timeoutMs) {
    const deadline = Date.now() + (Number(timeoutMs) || 30000);
    while (((this._idleJobs && this._idleJobs.length) || this._idleRunning) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.idleQueueState();
  }

  // ── 成片存在性：结论持久化 + 懒校验────────────────
  // 用一次查询换掉「每次启动核验 262 项目录」：启动只读 verify_cache（零文件 IO），有新鲜结论直接用；
  // 校验只对「无结论 / 过期」的任务做并写回库；产物变动时按 key 精确失效，不定期全量重算。
  _hasOutputKey(id) { return 'hasoutput:' + String(id || ''); }

  _loadHasOutputFromStore() {
    const store = this._useDbCache() ? this._cacheStore : null;
    if (!store || typeof store.verifyGetMany !== 'function') return 0;
    let map;
    try { map = store.verifyGetMany('hasoutput:'); } catch (e) { return 0; }
    let n = 0;
    for (const [k, v] of map) {
      const id = k.slice('hasoutput:'.length);
      if (!id) continue;
      this._hasOutputMemo.set(id, { v: v.result === '1', at: v.verifiedAt, ttl: v.ttlMs || HAS_OUTPUT_PERSIST_TTL_MS });
      n++;
    }
    return n;
  }

  _putHasOutput(t, ok) {
    if (!t || !t.id) return;
    const at = Date.now();
    this._hasOutputMemo.set(t.id, { v: !!ok, at, ttl: HAS_OUTPUT_PERSIST_TTL_MS });
    const store = this._useDbCache() ? this._cacheStore : null;
    if (store && typeof store.verifyPut === 'function') {
      try { store.verifyPut(this._hasOutputKey(t.id), '', ok ? '1' : '0', HAS_OUTPUT_PERSIST_TTL_MS, at); } catch (e) {}
    }
  }

  // 产物变动 → 精确失效该任务的结论（下次启动或下次空闲校验时才重新探测）
  _invalidateHasOutput(id) {
    if (!id) return;
    if (this._hasOutputMemo) this._hasOutputMemo.delete(id);
    const store = this._useDbCache() ? this._cacheStore : null;
    if (store && typeof store.verifyInvalidate === 'function') {
      try { store.verifyInvalidate(this._hasOutputKey(id)); } catch (e) {}
    }
  }

  _prewarmHasOutputAsync() {
    // 启动期**只入队**，不发起任何批量文件 IO（不分冷热）——建议的「后台检测 + 自愈」：启动只读 SQLite；校验交给空闲队列（串行 + 自适应节流 + 有任务时让路）。
    const now = Date.now();
    const pending = [];
    this.tasks.forEach((t) => {
      // 库里已有新鲜结论 → 连队都不排（这是「启动只读 SQLite」的核心收益）
      const memo = this._hasOutputMemo && this._hasOutputMemo.get(t.id);
      const ttl = (memo && memo.ttl) || HAS_OUTPUT_PERSIST_TTL_MS;
      if (memo && (now - memo.at) < ttl) return;
      const p = this._taskOutputProbes(t);
      if (!p) return;
      pending.push({ t, p });
    });
    if (!pending.length) return;
    // 一条 job 串行处理全部待校验任务
    this._verifyEnqueue('hasoutput', this.root, async (ctx) => {
      for (const it of pending) {
        try { if (ctx.shouldYield()) await new Promise((r) => setImmediate(r)); } catch (e) {}
        try { await this._probeTaskOutput(it.t, it.p); } catch (e) {}
      }
    });
    try {
      if (this._lg) this._lg('SYS', 'task.restore.hasoutput',
        '成片存在性核验已排入空闲队列（' + pending.length + ' 条 · 单条聚合 job · 有任务运行时自动让路）',
        { queued: pending.length, pending: (this._idleJobs || []).length });
    } catch (e) {}
  }

  // 单个任务的成片存在性校验（在空闲队列里执行）：**先目录后文件、命中即停**，
  // 结果写回 verify_cache；结论变化时**增量刷新界面**（自愈 —— 不必重启就能看到标记被纠正）。
  async _probeTaskOutput(t, p) {
    const fsp = fs.promises;
    let ok = false;
    const dir = p.dir;
    if (dir) {
      try {
        const st = await fsp.stat(dir);
        if (st.isDirectory()) {
          const names = await fsp.readdir(dir);
          if (names.some((f) => path.extname(f).toLowerCase() === '.mp4')) ok = true;
        }
      } catch (e) { /* 目录不可用：继续看文件清单 */ }
    }
    if (!ok) {
      const FILES_CHUNK = 4;   // 小批并发即可；队列本身已是串行单发 + 间隔，不会再打满磁盘
      for (let i = 0; i < p.files.length && !ok; i += FILES_CHUNK) {
        const slice = p.files.slice(i, i + FILES_CHUNK);
        const hits = await Promise.all(slice.map((f) => fsp.access(f).then(() => true, () => false)));
        if (hits.some(Boolean)) ok = true;
      }
    }
    const prev = this._hasOutputMemo && this._hasOutputMemo.get(t.id);
    this._putHasOutput(t, ok);
    if (!prev || prev.v !== ok) { try { this._emitTasks(); } catch (e) {} }
    return ok;
  }
  // 批量任务输出目录的异步校验（restoreTasks 的延后部分）。
  // 语义：记录指向有效目录则保留；失效时仅按「提交时刻 + 配置名」
  // 确定性推算规范输出路径（脚本本就会创建的目录），绝不跨日/跨盘搜索猜替代品。
  _verifyBatchOutDirs(tasks) {
    const fsp = fs.promises;
    const _t = Date.now();
    let changed = 0;
    return Promise.all(tasks.map((t) => {
      const od = t.outDir;
      const check = od ? fsp.access(od).then(() => true, () => false) : Promise.resolve(false);
      return check.then((live) => {
        if (live) return;
        const detail = t.status === 'done' ? this._batchTaskOutDetail(t, false) : null;
        if (detail && detail.outDir && detail.outDir !== od) { t.outDir = detail.outDir; changed++; }
      }).catch(() => {});
    })).then(() => {
      this._lg('SYS', 'task.restore.outdir',
        '任务输出目录异步校验完成（' + (Date.now() - _t) + 'ms · 校验 ' + tasks.length + ' 条 · 修正 ' + changed + ' 条）',
        { checked: tasks.length, changed: changed });
      if (changed) this._emitTasks();
    }).catch(() => {});
  }
  // 退出前收尾：运行中→已中断，排队→暂停（后由 persistTasks 落盘）
  shutdownTasks() {
    const now = Date.now();
    let changed = false;
    for (const t of this.tasks.values()) {
      if (t.status === 'running') {
        t.status = 'interrupted'; t.paused = false; t.endedAt = now;
        this._markRunStop(t);
        this._taskLog(t, '[应用退出，任务已中断]'); changed = true;
      } else if (t.status === 'queued') {
        t.status = 'paused'; t.paused = true; t.pausedAt = Date.now();
        this._taskLog(t, '[应用退出，排队任务转为暂停]'); changed = true;
      }
    }
    this._taskQueue = [];
    this._runningTaskId = null;
    if (changed) this._emitTasks();
    this.persistTasks();
    return { ok: true };
  }
  hasRunningTask() {
    for (const t of this.tasks.values()) if (t.status === 'running') return true;
    return false;
  }
  hasQueuedTask() {
    for (const t of this.tasks.values()) if (t.status === 'queued') return true;
    return false;
  }
  getPendingTasks() {
    return [...this.tasks.values()]
      .filter((t) => t.status === 'running' || t.status === 'queued' || (t.status === 'paused' && (t.softPaused || t._softPaused)))
      .map((t) => ({ id: t.id, status: t.status, softPaused: !!(t.softPaused || t._softPaused), title: t.title }));
  }
  call(cmd, ...args) {
    if (cmd === 'pause') return this.pauseTask(...args);
    if (cmd === 'resume') return this.continueReplica(...args);
    if (cmd === 'requeue') return this.resumeTask(...args);
    if (cmd === 'continue_replica') return this.continueReplica(...args);
    if (cmd === 'resume_task') return this.resumeTask(...args);
    if (typeof this[cmd] === 'function') return this[cmd](...args);
    return { ok: false, error: 'unknown cmd ' + cmd };
  }
  // 已结束任务单行删除（运行/排队/暂停中的任务不可删；连带删除任务标记文件）
  clearTask(id) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status === 'running' || t.status === 'queued' || t.status === 'paused') return { ok: false, error: '进行中的任务不能删除' };
    this.tasks.delete(id);
    this._removeMarker(t);
    // 任务记录消失 ⇒ 提交快照即成孤儿（它只在任务启动前用于还原配置，任务没了就永远用不上）。不删的话它会一直留在 txt-snap/ 里，只有「数据目录清理」手动点一次才可能被收走。
    this._dropTxtSnap(t.id);
    this._emitTasks();
    return { ok: true };
  }
  // 全部继续：所有暂停任务按冻结顺位依次排入执行队列，无运行任务则立即启动
  async resumeAllTasks() {
    const paused = [...this.tasks.values()].filter((t) => t.status === 'paused')
      .sort((a, b) => (a.resumeIdx ?? 1e9) - (b.resumeIdx ?? 1e9));
    if (!paused.length) return { ok: false, error: '没有暂停的任务' };
    const requeued = [];
    for (const t of paused) {
      // 软暂停/已产出过成片的批量、复刻任务必须走「继续制作」断点续传：
      // 纯排队恢复会沿用原 env（无 BATCH_OUT_DIR / BATCH_ONLY_INDEX），引擎因原成片目录已存在而顺延建「-成片-2」，
      // 空目录令序号幂等失效 → 整批重做。此处与单任务 resumeTask 保持同一分流口径。
      if ((t.type === 'batch' || t.type === 'replica')
          && (t._softPaused || t._softPause || this._hasResumeOutput(t))) {
        try { await this.continueReplica(t.id, { fromResumeAll: true }); } catch (e) {}
        continue;
      }
      // 继续只是重新入队，此刻还没跑起来：保留计时冻结，由真正开始运行（_startNextQueued）时并入总暂停时长
      t.status = 'queued'; t.paused = false; delete t.resumeIdx;
      this._taskQueue.push(t.id);
      requeued.push(t.id);
      this._taskLog(t, '[全部继续]');
    }
    this._taskQueue.forEach((qid, k) => { this.tasks.get(qid).planPos = k + 1; });
    if (!this._runningTaskId && requeued.length) this._startNextQueued();
    else this._emitTasks();
    return { ok: true, count: paused.length };
  }
  // 全部暂停：所有排队任务移出执行队列并冻结顺位
  pauseAllTasks() {
    const queued = [...this.tasks.values()].filter((t) => t.status === 'queued')
      .sort((a, b) => (a.planPos || 1e9) - (b.planPos || 1e9));
    if (!queued.length) return { ok: false, error: '没有排队中的任务' };
    for (const t of queued) {
      const i = this._taskQueue.indexOf(t.id);
      if (i >= 0) this._taskQueue.splice(i, 1);
      t.status = 'paused'; t.paused = true; t.pausedAt = Date.now();
      const waiting = [...this.tasks.values()].filter((x) => x.status === 'queued' || x.status === 'paused')
        .sort((a, b) => (a.planPos || 1e9) - (b.planPos || 1e9));
      t.resumeIdx = Math.max(0, waiting.indexOf(t));
      this._taskLog(t, '[全部暂停]');
    }
    this._emitTasks();
    return { ok: true, count: queued.length };
  }

  // 停止任务：排队/暂停中的任务直接取消（移出执行队列）；运行中的任务终止进程树
  stopTask(id) {
    const { spawn } = require('child_process');
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status === 'queued' || t.status === 'paused') {
      const i = this._taskQueue.indexOf(id);
      if (i >= 0) this._taskQueue.splice(i, 1);
      t.status = 'stopped';
      t.paused = false;
      t.planPos = 0;
      this._markRunStop(t);
      t.endedAt = Date.now();
      this._taskLog(t, '[已取消任务，不再执行]');
      this._emitTasks();
      return { ok: true };
    }
    if (t.status !== 'running') return { ok: false, error: '任务已结束' };
    if (!t.pid) return { ok: false, error: '任务进程尚未就绪' };
    t._stopRequested = true;
    this._taskLog(t, '[已请求停止任务，正在终止进程…]');
    this._emitTasks();
    try {
      // 异步 spawn：不阻塞主事件循环等 taskkill 返回；进程树终止由后续 child 'exit' 事件走任务收尾
      const child = spawn('taskkill', ['/PID', String(t.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => {});
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e) }; }
  }

  // 重开失败/中断/停止的任务：完整复用原任务环境变量（含提交时刻，成片命名/日志/输出目录与首次开始完全一致）重新制作；重开前删除该任务上次遗留的成片与日志产物。
  rerunTask(id) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    // 工具任务必须走 rerunToolTask（重新执行、不删文件）：
    // 本方法会「删除上次失败残留的产物」，而工具任务的产物正是被覆盖的源视频，
    // 且它没有任务标记可依（会回退到「日志解析 + 目录推算」，推算出的产物很可能就是源目录里的视频）
    if (t.type === 'tool') return this.rerunToolTask(id);
    if (t.status !== 'error' && t.status !== 'interrupted' && t.status !== 'stopped') return { ok: false, error: '仅失败/中断/停止的任务可重新开始' };
    // 优先使用任务标记：其中保存了完整 env 与逐个成片的产出清单（精确还原、不依赖日志窗口）
    const marker = this._loadMarker(t);
    const env = Object.assign({}, (marker && marker.env) || t.env || {});
    // 遮罩任务 env 为 MASK_* 系列；批量/复刻为 REPLICA_TXT + 其它变量
    const isMask = t.type === 'mask';
    let src = isMask
      ? (env.MASK_RAW_DIRS ? String(env.MASK_RAW_DIRS).split(';')[0] : '')
      : (env.REPLICA_TXT ? String(env.REPLICA_TXT) : '');
    if (!src) {
      this._removeMarker(t);
      return { ok: false, error: isMask ? '原任务缺少遮罩配置，无法重新开始' : '原任务缺少 TXT 配置，无法重新开始' };
    }
    // 重新开始前把配置放回原位
    if (!isMask) {
      const fixed = this._ensureTaskTxt(Object.assign({}, t, { env }));
      if (fixed) { src = fixed; env.REPLICA_TXT = fixed; }
    }
    // 删除上次失败残留的成片与日志：有标记按标记精确清单，无标记回退日志解析+目录推算
    this._lg('DEL', 'task.rerun',
      '重新开始 · 将删除上次产物并从第 1 片重做 · ' + t.type + ' · ' + String(t.title || '').slice(0, 50),
      { id: t.id, hasMarker: !!marker,
        markerVideos: (marker && Array.isArray(marker.videos) ? marker.videos.slice(0, 30) : []),
        env: this._envBrief(env) });
    if (marker) this._removeMarkerArtifacts(marker);
    else this._removeTaskArtifacts(t);
    this._removeMarker(t);
    this.tasks.delete(id);
    const task = this._createTask(t.type, t.title || this._taskTitle(src), env, src);
    // 保留预填的进度结构（如批量任务的预计成片数/分组数），其余进度归零
    task.progress = { current: 0, total: 0 };
    if (t.progress && t.progress.groupCount > 0) task.progress.groupCount = t.progress.groupCount;
    if (t.progress && t.progress.total > 0) task.progress.total = t.progress.total;
    this._enqueueTask(task);
    return { ok: true, taskId: task.id };
  }

  // ── 任务标记（task_marks 表）：含完整 env 与逐成片产出清单，不在用户成片文件夹留下文件。
  // 任务正常完成时保留（供「清除成片/日志」精确删除）；失败/中断/停止时同样保留，作为未完成的标志且供重开精确还原。
  _loadMarker(task) {
    if (!task || !this._useDbCache()) return null;
    try {
      const raw = this._cacheStore.getMark(task.id);
      if (!raw) return null;
      const d = JSON.parse(raw);
      return d && typeof d === 'object' ? d : null;
    } catch (e2) { return null; }
  }
  _saveMarker(task, data) {
    if (!task || !this._useDbCache()) return;
    try { this._cacheStore.setMark(task.id, JSON.stringify(data), data && data.createdAt); } catch (e2) {}
  }
  // 删除任务标记（cache.db 的 task_marks 记录）。标记是「产物归属」的判定依据 ——
  // 一旦删除，任务身份/环境快照就再无别处留存，故默认留痕；批量场景传 silent 由调用方汇总。
  _removeMarker(task, opts) {
    if (!task || !this._useDbCache()) return;
    let removed = false;
    try { removed = this._cacheStore.removeMark(task.id) !== false; } catch (e2) {}
    if (removed && !(opts && opts.silent)) {
      this._lg('DEL', 'task.marker.remove',
        '删除任务标记 · ' + String(task.type || '') + ' · ' + String(task.title || '').slice(0, 40),
        { id: task.id, env: this._envBrief(task.env) });
    }
  }
  // 孤儿任务标记回收：标记对应的任务已不存在于列表（清除/历史遗留）时删除；仍存在的任务（含 done 历史，供「清除成片/日志」精确删除）标记保留。
  _gcOrphanMarkers() {
    if (!this._useDbCache()) return;
    try {
      const known = new Set(this.tasks.keys());
      let removed = 0;
      for (const id of this._cacheStore.listMarkIds()) {
        if (known.has(id)) continue;
        if (this._cacheStore.removeMark(id)) removed++;
      }
      if (removed) console.log('[cache] 已回收孤儿任务标记 ' + removed + ' 个');
    } catch (e) {}
  }
  // 任务真正开始执行时初始化标记（含 env 快照，重开可完整还原环境）
  _touchMarker(task) {
    this._saveMarker(task, {
      taskId: task.id, type: task.type, title: task.title || '',
      env: Object.assign({}, task.env || {}), createdAt: task.createdAt || Date.now(),
      videos: [], batchOutDir: '',
    });
  }
  // 追加产物记录：成片完成路径 / batch 专属输出目录（标记不存在时先创建）
  _appendMarkerOut(task, key, value) {
    if (!value) return;
    let data = this._loadMarker(task);
    if (!data) { this._touchMarker(task); data = this._loadMarker(task); }
    if (!data) return;
    if (key === 'videos') {
      if (!Array.isArray(data.videos)) data.videos = [];
      if (data.videos.indexOf(value) < 0) data.videos.push(value);
    } else if (key === 'batchOutDir') {
      data.batchOutDir = value;
    }
    this._saveMarker(task, data);
  }

  // ── 成片目录收尾（共用，唯一入口）────────────────────────────
  // 处理任务中断留下的配置正本、0 字节日志与 `<随机>.tmp` 半截产物。
  // 正本只在目录里没有任何成片时回迁；目标 = 父目录，已有同名配置则跳过。
  _rescueConfigFromOutDir(outDir, opts) {
    const out = { restored: [], skipped: [] };
    const abs = String(outDir || '').trim();
    if (!abs) return out;
    // 只处理成片目录：别处的 .txt 不是"被移入的正本"，动了就是误伤
    if (!/成片$/i.test(path.basename(abs))) return out;
    let names = [];
    try { if (!fs.statSync(abs).isDirectory()) return out; names = fs.readdirSync(abs); } catch (e) { return out; }
    // 目录里已有成片 → 不回迁（正本留在成片夹）；仅整目录进回收站时显式允许连视频一起回迁
    if (!(opts && opts.allowWithVideos) && names.some((f) => VIDEO_EXTS.has(path.extname(f).toLowerCase()))) return out;
    const parent = path.dirname(path.resolve(abs));
    for (const f of names) {
      if (!/\.txt$/i.test(f)) continue;
      if (LOG_NAME_RE.test(f)) continue;      // 拼接日志/复刻日志：不是配置
      if (BACKUP_NAME_RE.test(f)) continue;   // 复刻侧的「配置备份-」是**副本**（源还在），不回迁
      const src = path.join(abs, f);
      try { if (!fs.statSync(src).isFile()) continue; } catch (e) { continue; }
      const dest = path.join(parent, f);
      if (fs.existsSync(dest)) { out.skipped.push(f); continue; }
      try {
        fs.renameSync(src, dest);
        out.restored.push(f);
        // 并入新路径
        try { this._upsertTxtTreeEntry(dest); } catch (e2) {}
      } catch (e) { /* 占用/权限：留原地，不阻断 */ }
    }
    return out;
  }

  // 清扫成片目录里**确定无价值**的残渣：0 字节拼接日志 + 引擎临时产物。
  // 保守边界（宁可留，不可误删）：日志只删 0 字节（有内容的日志是复刻配对与事后复盘的唯一凭据）；
  // 临时产物只认 `^[0-9a-z]{6,}\.tmp$` 严格形态（与续跑清理同一判定）；目录只在不剩任何文件时收回。
  // 两者都是程序自产、可再生、0 信息量 → hard 级直接删，不占用回收站。
  async _sweepOutDirResidue(outDir) {
    const out = { logs: [], temps: [], dirRemoved: false };
    const abs = String(outDir || '').trim();
    if (!abs) return out;
    let names = [];
    try { if (!fs.statSync(abs).isDirectory()) return out; names = fs.readdirSync(abs); } catch (e) { return out; }
    for (const f of names) {
      const fp = path.join(abs, f);
      let st = null; try { st = fs.statSync(fp); } catch (e) { continue; }
      if (!st.isFile()) continue;
      if (LOG_NAME_RE.test(f) && st.size === 0) {
        if (this._hardDelete(fp)) out.logs.push(f);
        continue;
      }
      if (/^[0-9a-z]{6,}\.tmp$/i.test(f)) {
        if (this._hardDelete(fp)) out.temps.push(f);
      }
    }
    // 目录已空（连日志/临时产物都没了）→ 收回空壳，不留「成片文件夹空壳」；父目录若也因此变空，逐级向上收（到项目根为界）——任一层非空即停
    try {
      if (fs.readdirSync(abs).length === 0) {
        fs.rmdirSync(abs);
        out.dirRemoved = true;
        let cur = path.dirname(abs);
        const stopAt = path.resolve(this.root || process.cwd());
        while (cur.length > stopAt.length && cur !== stopAt) {
          let entries = [];
          try { entries = fs.readdirSync(cur); } catch (e) { break; }
          if (entries.length) break;
          try { fs.rmdirSync(cur); } catch (e) { break; }
          cur = path.dirname(cur);
        }
      }
    } catch (e) {}
    return out;
  }

  // 任务终态收尾（stopped / error / interrupted）：回迁正本 + 清扫残渣，一次做完并留痕。
  // 只在**没能正常出片收尾**的终态调用：done 不动（正本留在成片目录是正常形态），
  // paused 不动（软暂停后用户会「继续任务」，此时搬走正本反而添乱）。
  async _settleTaskLeftovers(task, status) {
    try {
      if (!task) return;
      if (status !== 'stopped' && status !== 'error' && status !== 'interrupted') return;
      const dir = String(task.outDir || (task.env && task.env.REPLICA_OUTPUT_DIR) || '').trim();
      if (!dir) return;
      const rescued = this._rescueConfigFromOutDir(dir);
      // mask / replica 的锁写在**成片输出目录**里（不是 <数据根>\.locks\）——
      // 被 taskkill 硬杀后它们不在 _cleanupStaleLocks 的扫描范围内，正好在这里顺手收掉。
      const locks = this._cleanupLocksIn(dir);
      const swept = await this._sweepOutDirResidue(dir);
      if (rescued.restored.length || rescued.skipped.length || swept.logs.length || swept.temps.length || swept.dirRemoved || locks) {
        this._lg('DEL', 'task.settle',
          '任务未正常结束的收尾 · ' + status + ' · ' + String(task.title || '').slice(0, 40)
          + ' · 配置正本回迁 ' + rescued.restored.length + ' 个'
          + (rescued.skipped.length ? '（' + rescued.skipped.length + ' 个因原位置已有同名而保留）' : '')
          + ' · 清空日志 ' + swept.logs.length + ' 个 · 清临时产物 ' + swept.temps.length + ' 个'
          + (locks ? ' · 清过期锁 ' + locks + ' 个' : '')
          + (swept.dirRemoved ? ' · 空目录已收回' : ''),
          { id: task.id, outDir: dir,
            restored: rescued.restored, skipped: rescued.skipped, logs: swept.logs, temps: swept.temps, locks });
      }
    } catch (e) { /* 收尾失败绝不阻断任务结束流程 */ }
  }

  // 清除任务**记录之前**的"孤儿残渣"收尾：只对**没有任何正式成片**的成片目录动手。
  // 任务记录一旦删除，其输出目录就再也无法被「清除任务产物」定位（那条路径按当前任务列表遍历）——
  // 目录里的半截 `.tmp`、0 字节日志与配置正本会变成永久垃圾。保守边界：目录里只要有一个 mp4 就完全不动。
  async _settleOrphanOutDir(task) {
    try {
      const dir = String((task && task.outDir) || '').trim();
      if (!dir || !/成片$/i.test(path.basename(dir))) return false;
      let names = [];
      try {
        if (!fs.statSync(dir).isDirectory()) return false;
        names = fs.readdirSync(dir);
      } catch (e) { return false; }
      if (names.some((f) => path.extname(f).toLowerCase() === '.mp4')) return false;
      const rescued = this._rescueConfigFromOutDir(dir);
      const swept = await this._sweepOutDirResidue(dir);
      if (rescued.restored.length || rescued.skipped.length || swept.logs.length || swept.temps.length || swept.dirRemoved) {
        this._lg('DEL', 'task.orphanClean',
          '清除任务记录前收走遗留残渣 · ' + String(task.title || '').slice(0, 40)
          + ' · 配置正本回迁 ' + rescued.restored.length + ' 个'
          + (rescued.skipped.length ? '（' + rescued.skipped.length + ' 个因原位置已有同名而保留）' : '')
          + ' · 空日志 ' + swept.logs.length + ' 个 · 临时产物 ' + swept.temps.length + ' 个'
          + (swept.dirRemoved ? ' · 空目录已收回' : ''),
          { id: task.id, outDir: dir, restored: rescued.restored, skipped: rescued.skipped, logs: swept.logs, temps: swept.temps });
        return true;
      }
    } catch (e) { /* 收尾失败不阻断清除流程 */ }
    return false;
  }

  // 按任务标记精确删除失败任务遗留产物：
  // 1) 标记中逐成片记录的输出文件（复刻/批量共用）；
  // 2) batch 专属输出目录内的成片 mp4 与拼接日志（与重制结果同名冲突）；
  _removeMarkerArtifacts(marker) {
    // 先留痕再删：产物一旦删除，这里是唯一还能还原「删了什么、多大、原修改时间」的地方
    const targets = (marker.videos || []).slice();
    if (marker.type === 'batch' && marker.batchOutDir) {
      try {
        if (fs.existsSync(marker.batchOutDir)) {
          for (const f of fs.readdirSync(marker.batchOutDir)) {
            if (path.extname(f).toLowerCase() === '.mp4' || /拼接日志/.test(f)) targets.push(path.join(marker.batchOutDir, f));
          }
        }
      } catch (e2) {}
    }
    const info = this._describeForLog(targets);
    this._lg('DEL', 'task.artifacts.remove',
      '清除任务产物 · ' + String(marker.type || '') + ' · ' + info.count + ' 个文件 · 共 ' + this._humanSize(info.bytes),
      Object.assign({ outDir: marker.batchOutDir || '' }, info));

    // 一律移入回收站（可还原），不做永久删除
    const rm = (p) => { try { if (p && fs.existsSync(p)) this._recycleFile(p, '清除任务产物'); } catch (e2) {} };
    for (const v of (marker.videos || [])) rm(v);
    if (marker.type === 'batch' && marker.batchOutDir) {
      // 正本回迁收敛到共用函数：不依赖 marker.env.REPLICA_TXT（任务标记缺失的孤儿目录也能救回），
      // 按「成片目录里的 .txt 即被移入的正本」判定，父目录有同名则跳过。
      this._rescueConfigFromOutDir(marker.batchOutDir);
      try {
        if (fs.existsSync(marker.batchOutDir) && fs.statSync(marker.batchOutDir).isDirectory()) {
          for (const f of fs.readdirSync(marker.batchOutDir)) {
            const fp = path.join(marker.batchOutDir, f);
            if (fs.existsSync(fp) && fs.statSync(fp).isFile() && (path.extname(f).toLowerCase() === '.mp4' || LOG_NAME_RE.test(f))) rm(fp);
          }
        }
      } catch (e2) {}
    }
  }

  // 从任务日志行中解析该任务产出的成片路径（清除/续跑对账用，与标记互为补充）
  collectDoneFromLog(task) {
    const out = [];
    for (const line of ((task && task.log) || [])) {
      const m = /✅ 成片完成：(.+)$/.exec(String(line));
      if (m) out.push(String(m[1]).trim());
    }
    return out;
  }

  // 从复刻日志文件中移除指定成片的日志块（按成片文件路径的 basename 精确匹配），复刻日志格式：各成片块以「成片文件名.mp4」单行开头，块间以「=×46」分隔，以 EOF 结尾
  _removeLogEntries(videoPaths) {
    if (!Array.isArray(videoPaths) || !videoPaths.length) return;
    // 按目录分组成片路径：日志文件与成片同目录（脚本把日志写在复刻输出目录）
    const byDir = new Map();
    for (const v of videoPaths) {
      let p = v;
      try { p = path.resolve(String(v)); } catch (e) { continue; }
      const dir = path.dirname(p);
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push(path.basename(p));
    }
    for (const [dir, bases] of byDir) {
      try {
        const files = fs.readdirSync(dir);
        const logFile = files.find((f) => /^\d{4}-(原片复刻|去重复刻)日志\.txt$/.test(f));
        if (!logFile) continue;
        const logPath = path.join(dir, logFile);
        const lines = fs.readFileSync(logPath, 'utf-8').split('\n');
        // 收集所有块起点：以成片文件名（不含路径分隔符、.mp4 结尾）开始的行
        const starts = [];
        for (let i = 0; i < lines.length; i++) {
          const ln = (lines[i] || '').trimEnd();
          if (ln.endsWith('.mp4') && !ln.includes('\\') && !ln.includes('/')) starts.push(i);
        }
        // 确定要删除的块起点
        const delSet = new Set(bases);
        const delStarts = new Set();
        for (const si of starts) {
          if (delSet.has((lines[si] || '').trimEnd())) delStarts.add(si);
        }
        if (!delStarts.size) continue;
        // 标记删除行：被删块内容（起点到下一块起点/EOF）+ 每块紧邻前方的分隔线
        const delIdx = new Set();
        for (let k = 0; k < starts.length; k++) {
          const si = starts[k];
          if (!delStarts.has(si)) continue;
          const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
          for (let i = si; i < end; i++) delIdx.add(i);
          let p = si - 1;
          while (p >= 0 && !(lines[p] || '').trim()) p--;
          if (p >= 0 && /^=+$/.test((lines[p] || '').trimEnd())) delIdx.add(p);
        }
        const out = [];
        for (let i = 0; i < lines.length; i++) if (!delIdx.has(i)) out.push(lines[i]);
        while (out.length && !(out[out.length - 1] || '').trim()) out.pop();
        this._writeBackOrDropLog(logPath, out);
      } catch (e) {}
    }
  }

  // 「日志删空才删文件」的统一出口：删掉指定块之后，只剩分隔线/空行即视为空壳，
  // hard 级直接删（内容已无任何信息，留个空 txt 进回收站纯属噪音）；否则原子写回。
  // batch / replica / mask 三处日志清理都走这里，避免各写一遍判断。
  _writeBackOrDropLog(logPath, outLines) {
    const hasContent = outLines.some((l) => (l || '').trim() && !/^=+$/.test((l || '').trim()));
    if (!hasContent) { this._hardDelete(logPath); return true; }
    try { fs.writeFileSync(logPath, outLines.join('\n'), 'utf-8'); } catch (e) { return false; }
    return false;
  }

  // 遮罩任务清除：从项目「遮罩日志」目录（MASK_LOG_DIR）的 *.txt 中移除目标成片的条目块。
  // 遮罩日志块结构与复刻日志一致：成片名（.mp4）行开头，块含使用片段列表/原片/遮罩/@out/分隔线
  _removeMaskLogBlocks(task, videoPaths) {
    const logDir = String((task && task.env && task.env.MASK_LOG_DIR) || '').trim();
    if (!logDir || !fs.existsSync(logDir) || !fs.statSync(logDir).isDirectory()) return;
    if (!Array.isArray(videoPaths) || !videoPaths.length) return;
    const bases = new Set();
    for (const v of videoPaths) {
      try { const b = path.basename(String(v)); if (b) bases.add(b); } catch (e) {}
    }
    if (!bases.size) return;
    let files = [];
    try {
      files = fs.readdirSync(logDir).filter((f) => /遮罩日志\.txt$/.test(String(f)) && fs.statSync(path.join(logDir, f)).isFile());
    } catch (e) { return; }
    for (const f of files) {
      const lp = path.join(logDir, f);
      try {
        const lines = fs.readFileSync(lp, 'utf-8').split('\n');
        const starts = [];
        for (let i = 0; i < lines.length; i++) {
          const ln = (lines[i] || '').trimEnd();
          if (ln.endsWith('.mp4') && !ln.includes('\\') && !ln.includes('/')) starts.push(i);
        }
        const delStarts = new Set();
        for (const si of starts) if (bases.has((lines[si] || '').trimEnd())) delStarts.add(si);
        if (!delStarts.size) continue;
        const delIdx = new Set();
        for (let k = 0; k < starts.length; k++) {
          const si = starts[k];
          if (!delStarts.has(si)) continue;
          const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
          for (let i = si; i < end; i++) delIdx.add(i);
          let p = si - 1;
          while (p >= 0 && !(lines[p] || '').trim()) p--;
          if (p >= 0 && /^=+$/.test((lines[p] || '').trimEnd())) delIdx.add(p);
        }
        const out = [];
        for (let i = 0; i < lines.length; i++) if (!delIdx.has(i)) out.push(lines[i]);
        while (out.length && !(out[out.length - 1] || '').trim()) out.pop();
        this._writeBackOrDropLog(lp, out);
      } catch (e) {}
    }
  }

  // 删除失败任务在磁盘上遗留的产物（无任务标记时的清理）：
  // 1) 任务日志中「✅ 成片完成：」明确列出的成片文件 —— 精确清单，始终执行；
  // 2) 批量输出目录内的残留 mp4 与拼接日志 —— 仅当目录内确有日志列出的成片文件（确属本任务）时执行；推算目录会撞车，无证据不动。
  _removeTaskArtifacts(task) {
    // 产物即将被移除 → 让成片存在性结论立即失效（内存 + verify_cache；否则界面仍按旧结论显示）
    this._invalidateHasOutput(task && task.id);
    // 快照不在此删除，随任务记录回收
    // 一律移入回收站（可还原），不做永久删除
    const rm = (p) => { try { if (p && fs.existsSync(p)) this._recycleFile(p, '清除任务产物'); } catch (e2) {} };
    // 1) 日志中列出的成片
    const listed = [];
    for (const line of (task.log || [])) {
      const m = /✅ 成片完成：(.+)$/.exec(line);
      if (m) { const p = String(m[1]).trim(); if (p) { listed.push(p); rm(p); } }
    }
    // 2) batch 专属输出目录：先确认归属，再做残留清理与配置 TXT 归位
    if (task.type === 'batch') {
      const detail = this._batchTaskOutDetail(task);
      if (detail && detail.outDir) {
        const dir = path.resolve(detail.outDir);
        const belongs = listed.some((p) => path.dirname(path.resolve(p)) === dir);
        if (belongs) {
          const src = (task.env && task.env.REPLICA_TXT) ? String(task.env.REPLICA_TXT) : '';
          if (src && !fs.existsSync(src)) {
            const dest = path.join(dir, path.basename(src));
            try { if (fs.existsSync(dest) && fs.statSync(dest).isFile()) fs.renameSync(dest, src); } catch (e2) {}
          }
          try {
            if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
              for (const f of fs.readdirSync(dir)) {
                const fp = path.join(dir, f);
                if (fs.existsSync(fp) && fs.statSync(fp).isFile() && (path.extname(f).toLowerCase() === '.mp4' || /拼接日志/.test(f))) rm(fp);
              }
            }
          } catch (e2) {}
        }
      }
    }
  }

  // 任务在磁盘上的真实输出目录：取日志中脚本明确创建的目录（权威记录）。推算目录（提交时刻+配置名）在同日同名任务之间会撞车，不能作为删除依据。
  _taskOutDirFromLog(task) {
    for (const ln of (task.log || [])) {
      const m = /✅ 创建输出目录：(.+)$/.exec(ln);
      if (m) {
        const d = String(m[1]).trim();
        if (d) return d;
      }
    }
    return '';
  }

  // batch 专属输出目录推算：目录名规则 MMdd-HH时mm分-配置名-成片（与 旧版脚本 一致）
  _batchTaskOutDetail(task, allowFallback) {
    const src = (task.env && task.env.REPLICA_TXT) ? String(task.env.REPLICA_TXT) : '';
    if (!src) return null;
    // 任务实际用过的目录最准：引擎上报的 outDir / marker 记录。
    // 提交时刻推算仅作兜底
    const recorded = String((task && task.outDir) || '').trim();
    if (recorded && fs.existsSync(recorded)) return { outDir: recorded };
    try {
      const mk = this._loadMarker(task);
      const mkDir = mk && String(mk.batchOutDir || '').trim();
      if (mkDir && fs.existsSync(mkDir)) return { outDir: mkDir };
    } catch (e) {}
    const submit = Number(task.env && task.env.BATCH_SUBMIT_TS) || Number(task.env && task.env.REPLICA_SUBMIT_TS) || task.createdAt || Date.now();
    const d = new Date(submit);
    const p = (n) => (n < 10 ? '0' : '') + n;
    const mmdd = p(d.getMonth() + 1) + p(d.getDate());
    const hhmm = p(d.getHours()) + '时' + p(d.getMinutes()) + '分';
    // 基目录：与脚本一致，从路径最外层起取首个「N月」/「4位数字」段之前的路径
    const abs = path.resolve(src);
    const parts = path.dirname(abs).split(path.sep).filter((s) => s && s !== '.');
    let baseIdx = -1;
    for (let i = 0; i < parts.length; i++) {
      if (/^\d+月$/.test(parts[i]) || /^\d{4}$/.test(parts[i])) { baseIdx = i; break; }
    }
    const baseDir = baseIdx >= 0 ? (parts.slice(0, baseIdx).join(path.sep) || path.parse(abs).root) : path.dirname(abs);
    const outputRoot = (task.env && task.env.BATCH_OUTPUT_ROOT && String(task.env.BATCH_OUTPUT_ROOT).trim())
      || path.join(baseDir, (d.getMonth() + 1) + '月', mmdd);
    const txtName = (task.env && task.env.BATCH_CONFIG_NAME && String(task.env.BATCH_CONFIG_NAME).trim())
      || path.basename(abs).replace(/\.txt$/i, '');
    const planned = path.join(outputRoot, mmdd + '-' + hhmm + '-' + txtName + '-成片');
    if (fs.existsSync(planned)) return { outDir: planned };
    // 规划目录不存在：可能是"凌晨内容归入前一天"被人工迁移（如 0831 凌晨任务移至 0830）。
    // 回退查找当天与前一天「8月」目录下实际存在的同名成片目录（HH时mm分-配置名-成片）
    if (allowFallback) {
      const yday = new Date(d); yday.setDate(d.getDate() - 1);
      const ymdd = p(yday.getMonth() + 1) + p(yday.getDate());
      const monthDir = path.join(baseDir, (d.getMonth() + 1) + '月');
      const key = hhmm + '-' + txtName + '-成片';
      for (const day of [mmdd, ymdd]) {
        const dd = path.join(monthDir, day);
        try {
          if (!fs.existsSync(dd) || !fs.statSync(dd).isDirectory()) continue;
          for (const e of fs.readdirSync(dd)) {
            if (!String(e).endsWith('成片') || !e.startsWith(day + '-')) continue;
            if (!e.includes(key)) continue;
            const f = path.join(dd, e);
            if (fs.existsSync(f) && fs.statSync(f).isDirectory()) return { outDir: f };
          }
        } catch (e2) {}
      }
    }
    return { outDir: planned };
  }

  clearFinishedTasks(statuses) {
    // 仅清理指定的已结束状态任务（缺省：完成/停止/失败）；运行中、排队中、暂停中的任务保留
    const allow = new Set(Array.isArray(statuses) && statuses.length ? statuses : ['done', 'stopped', 'error']);
    const removed = [];
    for (const [id, t] of this.tasks) {
      if (allow.has(t.status)) { this.tasks.delete(id); this._removeMarker(t, { silent: true }); removed.push(t); }
    }
    if (removed.length) {
      this._lg('DEL', 'task.marker.remove.batch',
        '批量清除任务标记 · ' + removed.length + ' 个 · 状态 ' + [...allow].join('/'),
        { ids: removed.slice(0, 50).map((t) => t.id) });
    }
    this._emitTasks();
    return { ok: true };
  }

  // 清除已完成/已停止任务：支持按日期分组 / 指定任务列表 / 三种作用域（仅列表 / 列表+mp4 / 全部清除）。
  // 先删任务列表（连带删除任务标记文件）；文件删除均移动至系统回收站。
  async clearDoneTasks(opts) {
    const { day, scope, statuses, ids } = opts || {};
    const allow = new Set(Array.isArray(statuses) && statuses.length ? statuses : ['done']);
    const dayOf = (ts) => {
      if (!ts) return '';
      const d = new Date(ts);
      const p = (n) => (n < 10 ? '0' : '') + n;
      return String(d.getFullYear()).slice(2) + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate());
    };
    // 指定任务列表时精确按 id 清除（单任务条），否则按状态+日期筛选
    const inIds = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    const targets = [...this.tasks.values()].filter((t) => (inIds ? inIds.has(t.id) : (allow.has(t.status) && (!day || dayOf(t.endedAt) === day))));
    // 先缓存每个任务的标记（文件删除用精确产物清单，删除前读取；任务记录清掉后再删标记文件）
    const marked = targets.map((t) => ({ t, marker: this._loadMarker(t) }));
    // 清除动作留痕：范围 + 任务清单。任务记录与标记随后都会消失，这里是唯一的凭据。
    if (marked.length) {
      this._lg('DEL', 'task.clearDone',
        '清除已完成任务 · ' + marked.length + ' 个 · 范围 ' + String(scope || 'list') + (day ? ' · 日期 ' + day : ''),
        { scope: scope || 'list', day: day || '',
          tasks: marked.slice(0, 50).map(({ t }) => ({
            id: t.id, type: t.type, title: String(t.title || '').slice(0, 40),
            outDir: t.outDir || '', clips: (t.progress && t.progress.current) || 0,
          })) });
    }
    // 先清任务列表（连带任务标记）
    for (const { t } of marked) { this.tasks.delete(t.id); this._invalidateHasOutput(t.id); this._removeMarker(t, { silent: true }); }
    const errors = [];
    if (scope && scope !== 'list') {
      // 用户主动清除已完成任务：成片属用户资产 → soft 级（走集中式原语，降级自动落数据目录）
      const trash = async (p) => { this._recycleFile(p, '清除已完成任务产物'); };
      for (const { t, marker } of marked) {
        // ★ 记录马上被删除 → 顺手收走"只剩残渣"的输出目录（回迁配置正本 + 清 0 字节日志与半截
        //   临时产物，目录清空后自动收回）。不做这一步，这些残渣会随记录一起失去归属、永久留存。
        //   ⚠ 范围「仅列表」（scope==='list'）不会走到这里 —— 那个语义就是只清列表、不动磁盘。
        await this._settleOrphanOutDir(t);
        // 该任务精确产出的成片清单：优先任务标记（复刻/遮罩逐条记录 `✅ 成片完成：<路径>`），
        // 缺失时回退任务日志行解析。⚠ **batch 的完成行不带路径**（只报时长/加速倍率，见
        // engines/base/logger.js 的 clipDoneBatch）→ 批量任务的清单恒为空，必须走下方时间窗兜底。
        const exactVideos = (marker && Array.isArray(marker.videos) ? marker.videos.slice() : [])
          .concat(this.collectDoneFromLog(t));
        const titleBrief = String(t.title || '').slice(0, 40);
        if (t.type === 'batch') {
          // 目录归属（**只用权威来源，不做推算**）：任务标记记录的真实输出目录（引擎
          // 「✅ 创建输出目录：」行写入的 batchOutDir）→ 任务日志中的同一行 → 任务对象上的 outDir。
          // ⚠ 绝不可用「按提交时间推算目录名」（_batchTaskOutDetail）作为删除依据：同分钟同配置的多个任务会推出同一目录，据删会误伤他人产物。
          const cand = (marker && marker.batchOutDir ? path.resolve(String(marker.batchOutDir)) : '')
            || this._taskOutDirFromLog(t)
            || (t.outDir ? path.resolve(t.outDir) : '');
          if (!cand) {
            errors.push(`未找到「${titleBrief}」的输出目录记录，未删除任何产物`);
            continue;
          }
          const abs = cand;
          let isDir = false;
          try { isDir = fs.existsSync(abs) && fs.statSync(abs).isDirectory(); } catch (e2) { isDir = false; }
          // 目录不存在 = 已无产物（先前已清理 / 用户手动删除）→ 无需报错，视为已达成
          if (!isDir) continue;
          // 目录内产物归属判定（**保守优先：确认不了就不动**）。三类内容各有归属依据：
          //  · mp4（正式产物）：优先任务标记的精确清单；缺失时（batch 常态）以**任务运行时间窗**界定 ——
          //    引擎先写临时名、编码成功才原子改名，故正式名成片的 mtime 必然落在 [startedAt, endedAt] 内。
          let names = [];
          try { names = fs.readdirSync(abs); }
          catch (e) { errors.push('读取成片目录失败：' + abs); continue; }
          const mp4s = names.filter((f) => path.extname(f).toLowerCase() === '.mp4');
          const logFiles = names.filter((f) => LOG_NAME_RE.test(f));
          const tempFiles = names.filter((f) => /^[0-9a-z]{6,}\.tmp$/i.test(f));
          const winFrom = Number(t.startedAt || 0);
          const winTo = Number(t.endedAt || 0);
          const inWindow = (fp) => {
            if (!(winFrom > 0 && winTo > 0)) return false;
            try { const m = fs.statSync(fp).mtimeMs; return m >= winFrom - 2000 && m <= winTo + 2000; }
            catch (e) { return false; }
          };
          const owned = new Set(exactVideos.filter(Boolean).map((p) => path.resolve(p)));
          if (owned.size === 0 && mp4s.length) {
            for (const f of mp4s) {
              const fp = path.join(abs, f);
              if (inWindow(fp)) owned.add(path.resolve(fp));
            }
          }
          // 归属确认不了就不动，但必须把原因说清楚（不得静默跳过）
          if (owned.size === 0 && mp4s.length) {
            const why = (winFrom > 0 && winTo > 0)
              ? `目录内 ${mp4s.length} 个成片均不在该任务运行时间窗内`
              : '该任务缺少运行时间记录';
            errors.push(`未能确认「${titleBrief}」的产物归属（${why}），已保留未删除`);
            continue;
          }
          // 残渣 = 时间窗内的临时产物（半成品）。日志天然归本任务，不参与时间窗筛选。
          const ownedTemps = tempFiles.filter((f) => inWindow(path.join(abs, f)));
          // 目录里有没有"既不认识、也不属于本任务"的文件？有 → 不判独占，绝不整目录删。待回迁的正本 txt 不算未知（它只是还没搬回去），会在下面被回迁。
          const unknown = names.filter((f) => {
            if (mp4s.indexOf(f) >= 0) return false;
            if (LOG_NAME_RE.test(f)) return false;
            if (tempFiles.indexOf(f) >= 0) return false;
            if (f === '.vl-slots.json' || f === '.vl-slots.json.tmp') return false;
            if (/\.txt$/i.test(f) && !BACKUP_NAME_RE.test(f)) return false;
            try { return fs.statSync(path.join(abs, f)).isFile(); } catch (e) { return true; }
          });
          // 独占 = 目录内一切都能确认属于本任务：mp4 全在清单内 + 临时产物全在时间窗内 + 没有未知文件。
          // ★ **不要求目录里有 mp4**：紧急停止/失败的任务目录常只有 `.tmp` + 0 字节日志 + 被移入的正本。
          const exclusive = (mp4s.length + tempFiles.length + logFiles.length) > 0
            && mp4s.every((f) => owned.has(path.resolve(path.join(abs, f))))
            && ownedTemps.length === tempFiles.length
            && unknown.length === 0;
          // 范围「仅视频」时清理对象也只有正式产物（语义即"只清成片文件"，不碰日志与正本）
          const trashOwned = async () => {
            for (const f of mp4s) {
              const fp = path.join(abs, f);
              if (!owned.has(path.resolve(fp))) continue;
              try { await trash(fp); }
              catch (e) { errors.push('清除成片失败：' + fp); }
            }
          };
          // 删除前留痕：产物进回收站后，「删了什么、多大、原修改时间」就只剩这一行了
          const toRemove = (scope === 'all' && path.basename(abs).endsWith('成片') && exclusive)
            ? [abs]
            : mp4s.map((f) => path.join(abs, f)).filter((fp) => owned.has(path.resolve(fp)));
          if (toRemove.length) {
            const info = this._describeForLog(toRemove);
            this._lg('DEL', 'task.artifacts.clear',
              '清除任务产物 · ' + t.type + ' · ' + info.count + ' 个 · 共 ' + this._humanSize(info.bytes)
              + ' · 范围 ' + String(scope),
              Object.assign({ id: t.id, title: String(t.title || '').slice(0, 40) }, info));
          }
          if (scope === 'video') {
            await trashOwned();
          } else if (scope === 'all') {
            if (path.basename(abs).endsWith('成片') && exclusive) {
              // ★ 整目录进回收站之前，先把配置正本**移回原处**（成片目录的父目录）：正本是用户原件的唯一一份，跟着目录进回收站会让配置凭空消失（源位置已空）。
              //   此时目录里还有正式成片 → 必须 allowWithVideos=true，否则「已有视频不回迁」的保护会让救正本恒失效。
              const rescued = this._rescueConfigFromOutDir(abs, { allowWithVideos: true });
              if (rescued.restored.length) {
                this._lg('CFG', 'task.artifacts.clear.restore',
                  '清除成片目录前，配置正本已移回原处 · ' + rescued.restored.join('、')
                  + (rescued.skipped.length ? '（另有 ' + rescued.skipped.length + ' 个因原位置已有同名而保留在目录内）' : ''),
                  { id: t.id, outDir: abs, restored: rescued.restored, skipped: rescued.skipped });
              }
              try { await trash(abs); }
              catch (e) { errors.push('清除成片文件夹失败：' + abs); continue; }
              const parent = path.dirname(abs);
              if (parent && parent !== abs) {
                try { if (fs.readdirSync(parent).length === 0) await trash(parent); }
                catch (e) { errors.push('清除空上级文件夹失败：' + parent); }
              }
            } else {
              await trashOwned();
            }
          }
          continue;
        }
        // 复刻等非批量任务：只精确删除该任务自己的成片与日志块——outDir 可能指向源日志目录（复刻历史日志时产物在提交日目录），按目录整删会误伤原始日志旁的产物
        if (!exactVideos.length) continue;
        const rootRes = path.resolve(this.root || process.cwd());
        const uniq = [...new Set(exactVideos)];
        // 删除前留痕（同上）
        {
          const info = this._describeForLog(uniq);
          this._lg('DEL', 'task.artifacts.clear',
            '清除任务产物 · ' + t.type + ' · ' + info.count + ' 个 · 共 ' + this._humanSize(info.bytes)
            + ' · 范围 ' + String(scope),
            Object.assign({ id: t.id, title: String(t.title || '').slice(0, 40) }, info));
        }
        for (const p of uniq) {
          try { if (p && fs.existsSync(p)) await trash(p); }
          catch (e) { errors.push('清除成片失败：' + p); }
          // 成片删除后，所在输出目录若已空则逐级向上清理（到工作根为界）——不留「复刻成片文件夹空壳」；任一目录非空即停止（重建/并行任务产物、日志文件等都会让它保留）
          if (p) {
            let cur = path.dirname(path.resolve(p));
            while (cur.length > rootRes.length && cur !== rootRes) {
              let entries = [];
              try { entries = fs.readdirSync(cur); } catch (e) { break; }
              if (entries.length) break;
              try { fs.rmdirSync(cur); } catch (e) { break; }
              cur = path.dirname(cur);
            }
          }
        }
        if (scope === 'all' || scope === 'video') {
          this._removeLogEntries(uniq);
          this._removeMaskLogBlocks(t, uniq); // 遮罩任务：从项目遮罩日志中移除该批成片的条目块
        }
      }
    }
    // 产物被删/配置正本被回迁后，列表与复刻清单都可能变
    this._projectsCache = null;
    this._replicaLogCache = null;
    this._notifyTreeChanged();
    this._emitTasks();
    return { ok: true, removed: targets.length, errors };
  }

  // 已完成批量任务重分组：修复分组数错误 / 忘记分组。规则与 旧版脚本 完全一致——
  // 按日志记录顺序（即生成顺序）1..N 均匀分成 n 组（前 remainder 组各多 1 个），组后缀依次大写字母 A/B/C…；
  // 已有旧分组后缀（末尾单个大写字母）会先剥除再补新后缀；同时把拼接日志中每个成片名行同步改为新名。
  regroupTask(id, groupCount) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status !== 'done') return { ok: false, error: '仅已完成的任务可重分组' };
    if (t.type !== 'batch') return { ok: false, error: '仅批量拼接任务支持重分组' };
    const n = parseInt(String(groupCount), 10);
    if (!(n > 0)) return { ok: false, error: '分组数必须是大于 0 的正整数' };
    // 输出目录：优先任务日志中记录的「创建输出目录」（脚本实际输出目录），回退任务 outDir
    let outDir = '';
    for (const ln of (t.log || [])) {
      const m = /✅ 创建输出目录：(.+)$/.exec(ln);
      if (m) { outDir = String(m[1]).trim(); break; }
    }
    if (!outDir || !fs.existsSync(outDir)) outDir = t.outDir || '';
    try {
      if (!outDir || !fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) return { ok: false, error: '找不到成片输出目录' };
    } catch (e) { return { ok: false, error: '找不到成片输出目录' }; }
    // 本批次专属的拼接日志（文件名含时间戳+配置名），同目录可能同时存在其他批次日志
    let logPath = '';
    try {
      for (const f of fs.readdirSync(outDir)) {
        if (/拼接日志\.txt$/i.test(f) && fs.statSync(path.join(outDir, f)).isFile()) { logPath = path.join(outDir, f); break; }
      }
    } catch (e) {}
    if (!logPath) return { ok: false, error: '输出目录中未找到拼接日志文件' };
    // 按生成顺序解析成片名（批量日志每块首行 = 成片文件名，与 _parseLog 同规则）
    let entries = [];
    try { entries = this._parseLog(logPath).map((en) => String(en.video || '').trim()).filter(Boolean); }
    catch (e) { return { ok: false, error: '拼接日志解析失败' }; }
    const total = entries.length;
    if (!total) return { ok: false, error: '日志中没有成片记录' };
    // 分组后缀计算：与脚本一致
    const groupSize = Math.floor(total / n);
    const remainder = total % n;
    const letterFor = (idx) => {
      if (n <= 1) return '';
      let start = 1;
      for (let g = 0; g < n; g++) {
        const size = groupSize + (g < remainder ? 1 : 0);
        if (idx >= start && idx < start + size) return String.fromCharCode(65 + g);
        start += size;
      }
      return '';
    };
    const renamed = [];   // [旧名, 新名]
    const errors = [];
    for (let i = 0; i < total; i++) {
      const oldName = entries[i];
      const src = path.join(outDir, oldName);
      try {
        if (!fs.existsSync(src)) { errors.push('缺失文件：' + oldName); continue; }
        const ext = path.extname(oldName);
        let base = path.basename(oldName, ext);
        base = base.replace(/[A-Z]$/, ''); // 剥除旧分组后缀
        const newName = base + letterFor(i + 1) + ext;
        if (newName === oldName) continue;
        const dst = path.join(outDir, newName);
        if (fs.existsSync(dst)) { errors.push('目标重名已跳过：' + newName); continue; }
        fs.renameSync(src, dst);
        renamed.push([oldName, newName]);
      } catch (e) { errors.push('重命名失败：' + oldName + '（' + e.message + '）'); }
    }
    // 同步改写拼接日志中的成片名行（严格匹配旧名，避免误伤片段/水印行）
    if (renamed.length) {
      const map = new Map(renamed);
      try {
        const text = fs.readFileSync(logPath, 'utf-8');
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const lines = text.split(/\r?\n/);
        let ch = false;
        for (let i = 0; i < lines.length; i++) {
          const s = lines[i].trim();
          if (map.has(s)) { lines[i] = map.get(s); ch = true; }
        }
        if (ch) fs.writeFileSync(logPath, lines.join(eol), 'utf-8');
      } catch (e) { errors.push('日志同步失败：' + e.message); }
      // 成片索引：只作废这个输出目录的条目（改名后需重新解析），其余目录不动
      try {
        if (outDir) this._clipIndex.delete(path.resolve(outDir));
        this._clipIndexDirty = true;
      } catch (e) {}
    }
    if (renamed.length) {
    // 同步刷新任务记录的分组数，任务列表卡片随之更新（分组数=输入值；1 表示取消分组置 0 不显示）
    t.progress = Object.assign({}, t.progress || {}, { groupCount: n > 1 ? n : 0 });
    this.persistTasks();
    this._emitTasks();
    }
    if (renamed.length) this._markConfigModified();
    return { ok: true, total, regrouped: renamed.length, errors };
  }

  // 实际备份根目录：与「备份落盘 / 过期清理 / 目录迁移」使用的一致（自定义目录时备份落在其下的「Video Lab 备份」层，未设置时用数据目录下的 backup）
  getBackupRoot() {
    const c = String(this.config.backup_dir || '').trim();
    return c ? path.join(c, 'Video Lab 备份') : path.join(this.storageDir || process.cwd(), 'backup');
  }

  // 更新日志（CHANGELOG.md 位于应用目录内，随 app.asar 打包）
  getChangelog() {
    try {
      const p = path.join(APP_ROOT, 'CHANGELOG.md');
      return { ok: true, content: fs.readFileSync(p, 'utf8') };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /**
   * 关于页 · 运行环境与组件信息（版本号 / 来源 / 目录 / 校验结果），
   * 同时给出「复制信息」所需的原始字段。
   */
  async getAboutInfo() {
    const readVer = (bin) => new Promise((resolve) => {
      try {
        const { execFile } = require('child_process');
        execFile(bin, ['-version'], { windowsHide: true, timeout: 8000 }, (e, so) => {
          const m = String(so || '').match(/version\s+([\w.\-]+)/i);
          resolve(m ? m[1] : '');
        });
      } catch (e) { resolve(''); }
    });
    const bin = this._resolveFfmpegBin();
    const out = {
      ok: true,
      app: { version: '', storageDir: String(this.storageDir || ''), enginesDir: String(this.enginesDirFixed || this.enginesDir || '') },
      runtime: {
        platform: process.platform + '-' + process.arch,
        electron: (process.versions && process.versions.electron) || '',
        chrome: (process.versions && process.versions.chrome) || '',
        node: (process.versions && process.versions.node) || '',
      },
      component: {
        dir: String(bin.cfgDir || ''),
        ffmpeg: String(bin.ffmpegPath || ''),
        ffprobe: String(bin.ffprobePath || ''),
        version: '', source: '', downloadedAt: '',   // 来自 _meta.json（自动下载时写入）
        ffmpegVersion: '', ffprobeVersion: '',       // 来自实际可执行文件（更可信）
      },
      env: { missing: [], missingEncoders: [], probeFailed: false, probeReason: '' },
    };
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
      out.app.version = String(pj.version || '');
    } catch (e) {}
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(String(bin.cfgDir || ''), '_meta.json'), 'utf8'));
      out.component.version = String(meta.version || '');
      out.component.source = String(meta.source || '');
      out.component.downloadedAt = String(meta.downloadedAt || '');
    } catch (e) {}
    if (out.component.ffmpeg) out.component.ffmpegVersion = await readVer(out.component.ffmpeg);
    if (out.component.ffprobe) out.component.ffprobeVersion = await readVer(out.component.ffprobe);
    try {
      const e = await this.checkEnvAsync();
      out.env.missing = (e.missing || []).slice(0, 12);
      out.env.missingEncoders = (e.missingEncoders || []).slice(0, 8);
      out.env.probeFailed = !!e.probeFailed;
      out.env.probeReason = String(e.probeReason || '');
    } catch (e) {}
    return out;
  }

  // 关于页（README.md 位于应用目录内，随 app.asar 打包）
  getReadme() {
    try {
      const p = path.join(APP_ROOT, 'README.md');
      return { ok: true, content: fs.readFileSync(p, 'utf8') };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  // 暂停：排队中的任务移出执行队列并冻结当前显示顺位；**运行中的任务 = 软暂停**——
  // 不打断当前成片，当前成片完成后终止引擎（本片已完整落盘），恢复顺位提到 1 号，
  // 下一个任务先跑，剩余部分靠「继续任务」断点续传
  pauseTask(id) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status === 'running') {
      // 视频处理任务按文件粒度重跑语义不匹配，暂不支持软暂停
      if (t.type === 'tool') return { ok: false, error: '视频处理任务不支持暂停，请使用「停止」后重新提交' };
      t._softPause = true;
      // 通过 stdin JSON-Lines 控制通道通知引擎在当前成片完整落盘后优雅退出
      try {
        if (t._child && t._child.stdin && !t._child.stdin.destroyed && t._child.stdin.writable) {
          t._child.stdin.write(JSON.stringify({ cmd: 'soft_pause' }) + '\n');
        }
      } catch (e) { /* 管道不可写时由后续事件兜底 */ }
      this._lg('RUN', 'task.softPause',
        '软暂停 · 当前成片完成后生效 · ' + t.type + ' · ' + String(t.title || '').slice(0, 50),
        { id: t.id });
      this._taskLog(t, '[软暂停] 当前成片完成后安全暂停，让下一个任务先执行；剩余部分可「继续任务」续跑]');
      this._emitTasks();
      return { ok: true, soft: true, message: '将在当前成片完成后暂停' };
    }
    if (t.status !== 'queued') {
      return { ok: false, error: '任务已结束' };
    }
    const i = this._taskQueue.indexOf(id);
    t.status = 'paused';
    t.paused = true;
    if (i >= 0) this._taskQueue.splice(i, 1);
    // 冻结显示顺位：记录该任务在当前「待运行显示序列」（排队+暂停按计划序号排序）中的位置，即它前方还有几个待运行任务。继续时据此插队，保证「暂停时几号，继续后还是几号」。
    const waiting = [];
    this.tasks.forEach((t2) => { if (t2.status === 'queued' || t2.status === 'paused') waiting.push(t2); });
    waiting.sort((x, y) => (x.planPos || 1e9) - (y.planPos || 1e9));
    t.resumeIdx = Math.max(0, waiting.indexOf(t));
    this._taskLog(t, '[已暂停，移出执行队列；点击继续将保持当前顺位插回]');
    this._emitTasks();
    return { ok: true };
  }

  // 继续：暂停的任务按冻结的显示顺位插回执行队列；无运行任务时立即启动
  // 成片目录里是否已有正式产物
  _hasResumeOutput(t) {
    try {
      const detail = this._batchTaskOutDetail(t, true);
      const dir = detail && detail.outDir;
      if (!dir || !fs.existsSync(dir)) return false;
      return fs.readdirSync(dir).some((f) => VIDEO_EXTS.has(path.extname(f).toLowerCase()));
    } catch (e) { return false; }
  }

  async resumeTask(id, opts) {
    const t = this.tasks.get(id);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.status !== 'paused') return { ok: false, error: '任务未处于暂停状态' };
    if (t._resuming) return { ok: false, error: '正在恢复中，请勿重复点击' };
    // 已产出过成片的批量/复刻任务走「继续制作」，其余按顺位插回队列
    if ((t.type === 'batch' || t.type === 'replica') && (t._softPaused || this._hasResumeOutput(t))) {
      t._resuming = true;
      try { return await this.continueReplica(id, opts); }
      finally { t._resuming = false; }
    }
    t._resuming = true;
    try {
      return this._resumeRequeue(t);
    } finally {
      t._resuming = false;
    }
  }

  // 「继续」的第二条路径：纯排队恢复（尚未产出过成片），按暂停时的顺位插回队列
  _resumeRequeue(t) {
    delete t._softPause;
    delete t._softPaused;
    // 按暂停时的显示顺位插队（0-based）：前方任务数 + 1 位置；队列已不足（前方任务陆续完成后缩短）时排在队尾，即成为下一个执行任务
    const idx = typeof t.resumeIdx === 'number' ? t.resumeIdx : Math.max(0, (t.planPos || 1) - 1);
    const pos = Math.min(idx, this._taskQueue.length);
    t.status = 'queued';
    t.paused = false;
    this._taskQueue.splice(pos, 0, t.id);
    // 重算队列计划序号，使显示顺序与插队位置一致（继续后刷新队伍序号）
    this._taskQueue.forEach((qid, k) => { this.tasks.get(qid).planPos = k + 1; });
    delete t.resumeIdx;
    this._taskLog(t, '[已恢复，插入队列第 ' + (pos + 1) + ' 位]');
    if (!this._runningTaskId) this._startNextQueued();
    else this._emitTasks();
    return { ok: true };
  }

  // Node 引擎子进程：以内置 Node（ELECTRON_RUN_AS_NODE）运行引擎，
  // 通过 stdin 接收控制指令（如 soft_pause），通过 stdout 输出文本日志与 @@VLEVT@@ 结构化事件。
  _spawnNodeEngineChild(task, env) {
    const { spawn } = require('child_process');
    const lockDir = path.join(String(this.storageDir || process.cwd()), '.locks');
    return spawn(process.execPath, [this._engineRunnerPath(), '--module', task.type], {
      env: Object.assign({}, process.env, this._ffmpegBinEnv(), env, { ELECTRON_RUN_AS_NODE: '1', VL_PROTOCOL: 'jsonl', VL_LOCK_DIR: lockDir }),
      cwd: this.enginesDir,
      windowsHide: true,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  _spawnEngine(type, env, task) {
    // 以内置 Node 引擎执行任务；采用不可变快照读取与 JSON-Lines 结构化协议。
    const childEnv = Object.assign({}, env);
    childEnv.VL_CACHE_DB = this.cacheDbPath || '';
    childEnv.VL_PROTOCOL = 'jsonl';
    childEnv.VL_LOCK_DIR = path.join(String(this.storageDir || process.cwd()), '.locks');
    // taskId 贯穿：引擎侧诊断事件（@@VLDIAG@@）携带同一 id，跨进程可串链
    childEnv.VL_TASK_ID = task ? String(task.id || '') : '';
    if (task && task.type === 'batch') {
      const snapPath = this._txtSnapPath(task.id);
      if (snapPath && fs.existsSync(snapPath) && !childEnv.BATCH_CONFIG_SNAP) {
        childEnv.BATCH_CONFIG_SNAP = snapPath;
      }
    }
    return new Promise((resolve) => {
      const child = this._spawnNodeEngineChild(task, childEnv);
      if (child.stdin) child.stdin.on('error', () => {});
      if (task) {
        task.pid = child.pid;
        task._child = child;
        this._lg('RUN', 'task.start',
          '任务开始 · ' + task.type + ' · ' + String(task.title || '').slice(0, 60) + ' · pid=' + child.pid,
          { id: task.id, type: task.type, pid: child.pid, env: this._envBrief(task.env) });
        this._engineMark(task.id, '任务开始 ' + task.type + ' · ' + String(task.title || '').slice(0, 60));
        this._emitTasks();
        // 任务真正开始：创建任务标记（含 env 快照，供失败重开精确还原）
        this._touchMarker(task);
        const decodeLine = (buf) => {
          try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
          catch (e) { try { return new TextDecoder('gbk').decode(buf); } catch (e2) { return buf.toString('latin1'); } }
        };
        const handleEngineEvent = (ev) => {
          if (!ev || typeof ev !== 'object') return;
          const kind = String(ev.ev || '');
          if (kind === 'usage_delta') {
            if (ev.counts && typeof ev.counts === 'object' && this._useDbCache()) {
              try {
                this._cacheStore.transaction(() => {
                  for (const p of Object.keys(ev.counts)) {
                    const inc = Number(ev.counts[p]) || 0;
                    if (inc > 0) this._cacheStore.addVideoUsage(p, inc);
                  }
                });
              } catch (e) { /* 计数入库失败不影响任务 */ }
            }
            return;
          }
          if (kind === 'probe_delta') {
            if (ev.rows && typeof ev.rows === 'object' && this._useDbCache()) {
              try { this._cacheStore.applyVideoDelta(ev.rows, null); } catch (e) { /* 探测缓存入库失败不影响任务 */ }
            }
            return;
          }
          if (kind === 'archive_ready') {
            try {
              if (ev.path) this._upsertTxtTreeEntry(String(ev.path));
              this._projectsCache = null;
              this._replicaLogCache = null;
              this._notifyTreeChanged();
            } catch (e) {}
            return;
          }
          if (kind === 'out_dir' && ev.path) {
            const p = String(ev.path).trim();
            if (p) {
              task.outDir = p;
              this._appendMarkerOut(task, 'batchOutDir', p);
            }
            return;
          }
          if (kind === 'soft_paused') {
            if (!task._softPaused) {
              task._softPaused = true;
              task.resumeIdx = 1;
              this._markRunStop(task);
              try { if (task.progress) task.progress.liveLine = null; } catch (e3) {}
              this._lg('RUN', 'task.softPause.fire',
                '软暂停生效 · 引擎已完成当前成片并优雅退出',
                { id: task.id, module: ev.module || task.type, completed: ev.completed || ev.outIndex || 0 });
              this._emitTasks();
            }
            return;
          }
        };
        const pushLine = (buf) => {
          const s = decodeLine(buf).replace(/\r$/, '').trim();
          if (!s) return;
          // 引擎原始行全量落 engine-<date>.log（stdout/stderr 同路；必须在 status 检查之前 ——
          // 任务终态后的收尾/崩溃行也要留档（app 与 engine 双份并存））
          this._engineLine(task.id, s);
          // ★ 引擎结构化事件通道（@@VLEVT@@）：由主进程统一入库与驱动状态机，不进用户任务日志
          if (s.indexOf('@@VLEVT@@') === 0) {
            try { handleEngineEvent(JSON.parse(s.slice(9))); } catch (e) { /* 事件解析失败不影响任务 */ }
            return;
          }
          // ★ 引擎诊断通道（过程信息）：不进任务窗口日志（用户视图保持简洁），
          //   只收集到任务对象；任务失败时随 task.diag 落运行日志（保留 30 天）。
          //   这样「结论给用户、过程给排查」各得其所。
          if (s.indexOf('@@VLDIAG@@') === 0) {
            try {
              const arr = JSON.parse(s.slice(10));
              if (Array.isArray(arr)) task._diag = (task._diag || []).concat(arr).slice(-4000);
            } catch (e) { /* 诊断解析失败不影响任务 */ }
            return;
          }
          if (task.status !== 'running') return;
          // 配置归档副本落盘后只做轻量局部通知，不再全库失效重建
          if (s.indexOf('配置归档副本就位：') === 0 || s.indexOf('配置正本就位：') === 0) {
            this._projectsCache = null;
            this._replicaLogCache = null;
            this._notifyTreeChanged();
            return;
          }
          // 单成片实时进度：目标时长（分母）+ ffmpeg time（分子）。必须放在进度行拦截前，否则 ffmpeg 进度行被折叠后 clip/clipTarget 不会更新（进度条失效）
          const durM = s.match(/(?:成片预计时长|当前文件时长):\s*([\d.]+)\s*秒/);
          if (durM) {
            const d = parseFloat(durM[1]);
            if (d > 0) { task._clipDur = d; task.progress.clipTarget = d; task.progress.clip = 0; }
          }
          const outM = s.match(/out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/)
            || s.match(/\btime=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (outM) {
            task.progress.clip = parseInt(outM[1], 10) * 3600 + parseInt(outM[2], 10) * 60 + parseFloat(outM[3]);
          }
          const usM = s.match(/out_time_us=(\d+)/);
          if (usM) task.progress.clip = parseInt(usM[1], 10) / 1e6;
          // ffmpeg 进度行（frame=/fps=/q=/size=/time=/bitrate=/dup=/drop=/speed=/elapsed=）：
          // 不进日志栈，折叠为单行实时进度（结构化字段，前端按规则直译成中文）；
          // 记录该成片当前最新帧进度，成片完成时固化进日志
          if (/^\s*(frame\s*=|fps\s*=|q\s*=|size\s*=|time\s*=|bitrate\s*=|dup\s*=|drop\s*=|speed\s*=|elapsed\s*=)/.test(s)) {
            const kv = {};
            for (const mm of s.matchAll(/(frame|fps|q|size|time|bitrate|dup|drop|speed|elapsed)\s*=\s*([^\s]+)/g)) kv[mm[1]] = mm[2];
            task.progress.liveLine = kv;
            task._lastFrameLine = kv;
            this._emitTasks();
            return;
          }
          this._taskLog(task, s);
          // 进度解析：匹配 "共 N 个" 与 "生成第 X / Y 个成片" / "复刻第 X / Y 个成片" /
          // 视频处理工具的 "处理第 X / Y 个视频"（同一套进度字段，措辞按模块区分）
          // 续跑批次的进度按本批口径换算
          const isResumeBatch = Number(task.progress && task.progress.batchTotal) > 0;
          const batchBaseN = Number(task.progress && task.progress.batchBase) || 0;
          const totalMatch = s.match(/共\s*(\d+)\s*个/);
          if (totalMatch) {
            const n = parseInt(totalMatch[1], 10);
            if (n > 0 && !isResumeBatch) task.progress.total = n;
          }
          const curMatch = s.match(/(?:生成|复刻)第\s*(\d+)\s*\/\s*(\d+)\s*个成片/)
            || s.match(/处理第\s*(\d+)\s*\/\s*(\d+)\s*个视频/);
          if (curMatch) {
            const c = parseInt(curMatch[1], 10), t = parseInt(curMatch[2], 10);
            if (isResumeBatch) {
              task.progress.current = batchBaseN + c;
              task.progress.total = task.progress.batchTotal;
            } else {
              if (t > 0) task.progress.total = t;
              task.progress.current = c;
            }
            // 新成片开始：重置单成片进度与帧进度记录
            task._clipDur = 0;
            task.progress.clip = 0;
            task.progress.clipTarget = 0;
            task._lastFrameLine = null;
          }
          if (/成片完成/.test(s) && task._clipDur > 0) task.progress.clip = task._clipDur;
          // 成片完成：把该成片最后一行帧进度固化进日志（每个成片保留最终进度）
          if (/成片完成/.test(s) && task._lastFrameLine) {
            const finalLine = zhLiveLine(task._lastFrameLine);
            if (finalLine) this._taskLog(task, finalLine);
            task._lastFrameLine = null;
            task.progress.liveLine = null; // 清除实时行，避免与固化行重复显示
          }
          // 新旧文案都要认：历史任务的日志里写的是旧句（「互斥锁」），去掉旧分支会让「重开旧任务」的状态显示失效。引擎现行文案见 engines/base/logger.js 的三行协议。
          if (/等待前面的任务完成|等待获取互斥锁/.test(s)) task.lockState = 'waiting';
          else if (/开始处理本任务|已获取互斥锁/.test(s)) task.lockState = 'locked';
          else if (/本任务处理结束|互斥锁已释放|任务完成/.test(s)) { task.lockState = 'released'; task.progress.liveLine = null; }
          // 引擎宣布本批完成
          if (/任务全部完成|全部成片已生成|已全部生成/.test(s)) task._allDone = true;
          // 产物记录进任务标记：成片完成路径 / batch 专属输出目录（重开时据此精确删除）
          const outpM = s.match(/✅ 成片完成：(.+)$/);
          if (outpM) {
            const outp = String(outpM[1]).trim();
            this._appendMarkerOut(task, 'videos', outp);
            this._lg('RUN', 'clip.done',
              '成片产出 · ' + String(task.title || '').slice(0, 40) + ' · ' + path.basename(outp),
              { task: task.id, path: outp });
          }
          const outdM = s.match(/✅ 创建输出目录：(.+)$/);
          if (outdM) this._appendMarkerOut(task, 'batchOutDir', String(outdM[1]).trim());
          // 软暂停兜底：引擎在 jsonl 模式下通过 stdin 收到 soft_pause 并自行完成收尾后发 soft_paused 退出；
          // 此处仅在未走 jsonl 通道时保底触发
          if (task._softPause && !task._softPaused && childEnv.VL_PROTOCOL !== 'jsonl' && /成片完成/.test(s)) {
            task._softPaused = true;
            task.resumeIdx = 1;
            this._markRunStop(task);
            try { if (task.progress) task.progress.liveLine = null; } catch (e3) {}
            try { if (child.pid) process.kill(child.pid); } catch (e2) {}
            this._lg('RUN', 'task.softPause.fire',
              '软暂停生效 · 当前成片已完成，终止引擎让位下一个任务',
              { id: task.id });
          }
          // 用户指引：引擎错误块里的「如何解决 / 问题归属」—— 供任务窗口直接展示（前端保持简洁，但要让用户知道怎么修、以及是不是程序的问题）
          const howM = s.match(/^如何解决[:：]\s*(.+)$/);
          if (howM) task.solution = howM[1].trim().slice(0, 300);
          const whoM = s.match(/^(?:问题归属|问题类型)[:：]\s*(.+)$/);
          if (whoM) task.blame = whoM[1].trim().slice(0, 120);

          // 失败成片【序号】（命名前失败，如批量组合凑不出时长）：记入 failedIndices 供续跑按序号补做，
          // 同时以「第 N 个」形式进 failedVideos，让任务窗口能显示失败项
          const failIdxM = s.match(/❌ 失败成片序号：(\d+)(?:\|(.*))?$/);
          if (failIdxM) {
            const idx = parseInt(failIdxM[1], 10);
            if (Number.isInteger(idx) && idx > 0) {
              task.failedIndices = task.failedIndices || [];
              if (task.failedIndices.indexOf(idx) < 0) task.failedIndices.push(idx);
              task.failedVideos = task.failedVideos || [];
              task.failedVideos.push({ name: '第' + idx + '个', reason: String(failIdxM[2] || '').trim() });
              task.failReason = '存在失败成片，可点击「继续制作」续跑';
            }
          }
          const failM = s.match(/❌ 失败成片：(.+)$/);
          if (failM) {
            const parts = String(failM[1]).split('|');
            task.failedVideos = task.failedVideos || [];
            task.failedVideos.push({ name: (parts[0] || '').trim(), reason: (parts.slice(1).join('|') || '').trim() });
            task.failReason = '存在失败成片，可点击「继续制作」续跑';
          }
          this._emitTasks();
        };
        const attach = (stream, ref) => stream.on('data', (chunk) => {
          ref.data = Buffer.concat([ref.data, chunk]);
          let idx;
          while ((idx = ref.data.indexOf(0x0a)) >= 0) { pushLine(ref.data.slice(0, idx)); ref.data = ref.data.slice(idx + 1); }
        });
        const out = { data: Buffer.alloc(0) }, err = { data: Buffer.alloc(0) };
        attach(child.stdout, out);
        attach(child.stderr, err);
        // ⚠ 回调必须是 async：下面 _settleTaskLeftovers 要走回收站（shell.trashItem 是异步 API），
        //   而收尾**必须在该回调内、且在缓存失效与前端广播之前完成**（见下方注释），
        //   所以只能在这里 await —— 挪到回调外做成"稍后处理"会让界面先渲染出"配置还锁在成片目录里"的中间态。
        child.on('close', async (code) => {
          delete task._child;
          if (out.data.length) pushLine(out.data);
          if (err.data.length) pushLine(err.data);
          this._markRunStop(task);   // 运行段定格为最终累计值
          // 续跑批次收尾时进度对齐到本批总量
          try {
            if (task.progress && Number(task.progress.batchTotal) > 0) {
              task.progress.current = task.progress.batchTotal;
              task.progress.total = task.progress.batchTotal;
            }
          } catch (e) {}
          task.endedAt = Date.now();
          this._engineMark(task.id, '任务结束 code=' + code);
          // 结算对账（复刻）：脚本内单条失败会 continue 并置 HasError → 退出码 1；
          // 若 exit 0 但存在失败记录（异常场景），也归为 error 并提示续跑，避免误判为全部成功。
          // 软暂停：当前成片已完成、引擎被主动终止 —— 状态归为 paused（非停止/失败），恢复顺位提到 1 号（resumeIdx=1）。
          let status = task._softPaused ? 'paused' : (task._stopRequested ? 'stopped' : (code === 0 ? 'done' : 'error'));
          // 软暂停收尾时若引擎已宣布完成，按 done 处理
          if (status === 'paused' && (task._allDone === true || this._outputsComplete(task))) {
            status = 'done';
            task._softPaused = false;
            delete task._allDone;
            this._taskLog(task, '[软暂停收尾] 本批成片已全部完成，按已完成处理');
          }
          if (status === 'paused') {
            task.endedAt = null;
            task.failReason = '';
            task.resumeIdx = 1;
            this._taskLog(task, '[软暂停生效] 当前成片已完成并保留，任务转入暂停队列第 1 位；点击「继续任务」接续]');
          }
          // 续跑补做成功：摘掉继承来的失败记录（引擎本次新报的失败保留）——那些记录的是上一次的缺口，本次已补回；留着会让任务被判成 error 并提示「继续制作」，把用户引向无意义的反复续跑
          if (code === 0 && task._inheritedFailVideos > 0) {
            task.failedVideos = (task.failedVideos || []).slice(task._inheritedFailVideos);
            task.failedIndices = (task.failedIndices || []).slice(task._inheritedFailIndices || 0);
            task._inheritedFailVideos = 0;
            task._inheritedFailIndices = 0;
            if (!task.failedVideos.length) task.failReason = '';
          }
          if (code === 0 && Array.isArray(task.failedVideos) && task.failedVideos.length && (task.type === 'replica' || task.type === 'mask' || task.type === 'batch')) {
            status = 'error';
            task.failReason = '存在失败成片，可点击「继续制作」续跑';
          }
          task.status = status;
          task.paused = false;
          // 提交快照随任务记录回收（见 persistTasks），不在此按终态删除
          // 终态进度补满（仅成功）：进度条在「clip / clipTarget」分支显示的是**最后一个成片的编码进度**，
          // 而编码收尾帧的 time 几乎必然略小于时长（通常停在 90% 左右）——任务已全部完成，
          // 这个半截进度只会让人误会"没做完"。error / stopped / paused 保留真实进度（供续跑判断）。
          if (status === 'done' && task.progress && task.progress.clipTarget > 0 && task.progress.clip < task.progress.clipTarget) {
            task.progress.clip = task.progress.clipTarget;
            task.progress.liveLine = null;
          }
          // ★ 未正常结束的任务先做收尾（回迁配置正本 + 清 0 字节日志与半截临时产物）——
          //   必须排在下面所有「缓存失效 / 前端广播」**之前**：收尾本身改变了磁盘结构，
          //   界面要按收尾后的真相重整，否则会先渲染出一个"配置还锁在成片目录里"的中间态。
          await this._settleTaskLeftovers(task, status);
          // 任务结束 → 仅做轻量局部失效与索引增量更新，不清空全量 scan_cache
          try { this._invalidateHasOutput(task.id); } catch (e) {}
          try {
            this._projectsCache = null;
            this._replicaLogCache = null;
            const doneOutDir = String(task.outDir || '').trim();
            if (doneOutDir) {
              this._clipIndex.delete(path.resolve(doneOutDir));
              this._clipIndexDirty = true;
              try {
                if (fs.existsSync(doneOutDir) && fs.statSync(doneOutDir).isDirectory()) {
                  for (const fn of fs.readdirSync(doneOutDir)) {
                    if (/\.txt$/i.test(fn) && !LOG_NAME_RE.test(fn) && !BACKUP_NAME_RE.test(fn)) {
                      this._upsertTxtTreeEntry(path.join(doneOutDir, fn));
                    }
                  }
                }
              } catch (e2) {}
            }
          } catch (e) {}
          this._notifyTreeChanged();
          if (task.status === 'error' && !task.failReason) task.failReason = this._deriveFailReason(task);
          this._lg('RUN', 'task.end',
            '任务结束 · ' + status + ' · ' + task.type + ' · 退出码 ' + code
            + ' · 成片 ' + ((task.progress && task.progress.current) || 0) + '/' + ((task.progress && task.progress.total) || 0)
            + ' · 失败记录 ' + ((task.failedVideos || []).length) + ' 条'
            + (task.failReason ? ' · ' + String(task.failReason).slice(0, 80) : ''),
            { id: task.id, status: status, code: code,
              failed: (task.failedVideos || []).slice(0, 20).map((f) => f && f.name) });
          // ★ 失败诊断留痕：引擎输出（task.log）与 stderr 尾部一并落盘 ——
          //   任务窗口的日志会随任务记录被清除，运行日志是事后唯一凭据。
          //   引擎自己会打印「错误信息 / 出错步骤 / 错误详情」块，这里原样带上，排查时只看 error-YYYY-MM-DD.log 即可定位。
          if (status === 'error') {
            try {
              const tailLog = (task.log || []).slice(-40);
              const stderrTail = String((err && err.data && err.data.length) ? err.data.toString('utf8') : '').slice(-1500);
              // 引擎报错块优先：先把「错误信息」那几行提到摘要里，肉眼扫读即可见
              // 摘要优先取「错误详情」（信息量最大：含具体路径/原因），其次「出错步骤」等，
              // 目标是扫一眼错误日志即可见失败原因，不必展开 JSON
              let why = '';
              for (const l of (task.log || [])) {
                const t = String(l || '').trim();
                if (/^错误详情[:：]/.test(t)) { why = t.slice(0, 200); break; }
              }
              if (!why) {
                for (const l of (task.log || [])) {
                  const t = String(l || '').trim();
                  if (/出错步骤[:：]|未找到|不存在|失败[:：]|ERROR|Error/.test(t) && !/^=+$/.test(t)) { why = t.slice(0, 200); break; }
                }
              }
              this._lg('RUN', 'task.error',
                '任务失败诊断 · ' + task.type + ' · 退出码 ' + code
                + (why ? ' · ' + why : (task.failReason ? ' · ' + String(task.failReason).slice(0, 160) : ' · 无引擎报错信息')),
                { id: task.id, title: task.title, code: code,
                  failReason: task.failReason, why: why,
                  solution: task.solution || '', blame: task.blame || '',
                  stderrTail: stderrTail, engineTail: tailLog,
                  env: this._envBrief(task.env) });
              // 过程诊断（引擎 diag 通道）：完整记录每次尝试/候选/排除/档位，单独一条落盘（量大，只在失败时写）—— 回答「怎么走到这个结论」
              if (Array.isArray(task._diag) && task._diag.length) {
                this._lg('DIAG', 'task.diag',
                  '任务过程诊断 · ' + task.type + ' · ' + task._diag.length + ' 条（每次尝试 / 候选 / 排除原因 / 参数档位）',
                  { id: task.id, events: task._diag });
              }
            } catch (e3) { /* 日志失败不影响主流程 */ }
          }
          // 任务标记统一保留：done 也保留供「清除成片/日志」精确删除（不误伤同目录其他任务的产物）
          this._emitTasks();
          // 运行任务结束：清空运行位并启动执行队列中的下一个任务（暂停/继续不影响插入后的推进）
          this._runningTaskId = null;
          this._startNextQueued();
          // ★ 系统通知：任务失败 → 走 2.5 秒合并窗口（批量全失败时不会连响十几次）；
          //   队列彻底空闲时再发一条**汇总**（成功/失败/暂停待续各有计数）并冲掉待发窗口。
          // 本轮成败计数：逐个任务结束时累加，发完汇总清零 —— 不靠时间窗口反推（中途又有新任务入队时会算错）。
          const rs = this._roundStat || (this._roundStat = { done: 0, error: 0 });
          if (status === 'done') rs.done++;
          else if (status === 'error') rs.error++;
          // 视频处理任务结束后按设置清理过期备份（仅开启时执行；异步，不阻塞主事件循环）
          if (task.type === 'tool') this._cleanupBackupsAsync();
          // ★ 结果快照（追加进既有 .log）：提交时那份只答「打算做什么」，
          //   这份答「实际发生了什么」—— 耗时 / 成败 / 失败原因 / 产出规模。
          //   两者合起来才是完整的一次任务记录；补充失败原因记录。
          try { this._lg('RUN', 'task.result', '任务结果快照 · ' + String(task.title || ''), { spec: this._taskResultText(task, status) }); } catch (e4) { /* 快照失败不影响主流程 */ }
          if (status === 'error') this._notifyFailSoon(task);
          // 队列已无待运行任务（queued 空）即视为「本轮跑完」——此时可能还有**暂停待续**的任务
          // （用户主动暂停 / 软暂停让位），这类不在执行队列里，需在通知里明确提醒，避免误以为全做完
          if (!this._runningTaskId && this._taskQueue.length === 0 && (status === 'done' || status === 'error')) {
            var pendingPaused = 0;
            this.tasks.forEach((t2) => { if (t2.status === 'paused') pendingPaused++; });
            // 先把 2.5 秒窗口里攒着的失败冲出来，再发汇总 —— 否则两条通知会前后脚到达
            this._noticeFlushFail();
            const lines = [];
            if (rs.done) lines.push('成功 ' + rs.done + ' 项');
            if (rs.error) lines.push('失败 ' + rs.error + ' 项');
            if (pendingPaused) lines.push('暂停待续 ' + pendingPaused + ' 项，点「继续任务」接着做');
            if (!lines.length) lines.push('队列已清空');
            this._roundStat = { done: 0, error: 0 };
            this._notify({
              title: rs.error ? '本轮完成（有失败）' : '本轮完成',
              lines: lines,
              attribution: this._noticeStamp(null),
              // 失败已经用 Critical 报过了，这里不叠加刺耳音；有暂停待续用柔和的 SMS 提醒
              sound: pendingPaused && !rs.error ? 'SMS' : 'Default',
              duration: 'short',
            });
          }
        });
        child.on('error', (err2) => {
          this._taskLog(task, '[启动失败] ' + String(err2));
          task.status = 'error';
          task.failReason = '程序运行组件启动失败，请重新安装或校验程序文件';
          this._markRunStop(task);
          task.endedAt = Date.now();
          this._lg('ERR', 'engine.spawn',
            '运行组件启动失败 · ' + task.type + ' · ' + String(task.title || '').slice(0, 40),
            { id: task.id, enginesDir: this.enginesDir, error: String(err2) });
          this._emitTasks();
        });
      }
      child.on('error', (err2) => {
        this._lg('ERR', 'engine.spawn', '引擎子进程异常 · ' + String(err2));
        resolve({ ok: false, error: String(err2) });
      });
      child.unref();
      resolve({ ok: true });
    });
  }

  // 任务显示标题：优先"项目名 / txt 文件名"（txt 去掉 .txt 后缀），取不到项目名则回退文件名
  _taskTitle(filePath) {
    const abs = path.resolve(filePath);
    const rel = path.relative(this.root, abs);
    const parts = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).filter(Boolean) : [];
    const base = path.basename(abs);
    const txtName = base.replace(/\.txt$/i, '') || base;
    if (parts.length > 0) return parts[0] + ' / ' + txtName;
    return txtName;
  }

  // 复刻任务简化标题：项目名/MMdd-名字/模式——
  // 将批量拼接日志名 MMdd-<HH时MM分>-<名字>-拼接日志 压缩为 MMdd-<名字>，
  // 模式（原片/去重）以斜杠后缀标识；非拼接日志命名形态则保留原文件名
  _replicaTaskTitle(logPath, modeLabel) {
    const abs = path.resolve(logPath);
    const rel = path.relative(this.root, abs);
    const parts = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).filter(Boolean) : [];
    let name = path.basename(abs).replace(/\.txt$/i, '');
    name = name.replace(/^(\d{4})-(\d{1,2}时\d{1,2}分)-(.*)$/, '$1-$3')
               .replace(/[-–—_]\s*拼接日志$/i, '');
    const project = parts.length > 0 ? parts[0] : '';
    return (project ? project + '/' : '') + name + (modeLabel ? '/' + modeLabel : '');
  }

  // 校验 批量/复刻 配置参数是否已设置：数字须>0，字符串须非空（txt_prefix 允许空）。返回缺失项标签，空数组=齐全
  // ⚠ 复刻**不校验** max_duration / speed_limit —— 这两项与批量拼接共用同一套（取值来源都是 config.batch，
  //    复刻配置里没有这两个字段）；若按复刻必填校验，前端一保存就会把空值写进 replica 并导致复刻任务启动被拒。
  _settingsError(group) {
    const cfg = this.config[group] || {};
    const nums = group === 'batch'
      ? [['max_duration', '最大时长(秒)'], ['max_retry', '重试次数'], ['speed_limit', '倍速阈值']]
      : [['dedup_ratio', '去重阈值']];
    const missing = [];
    for (const [k, label] of nums) if (!(parseFloat(cfg[k]) > 0)) missing.push(label);
    if (group === 'batch') {
      if (!String(cfg.producer || '').trim()) missing.push('创作者');
    }
    return missing;
  }

}

const descriptors = Object.getOwnPropertyDescriptors(DomainMethods.prototype);
delete descriptors.constructor;
module.exports = descriptors;
