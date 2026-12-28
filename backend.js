// -*- coding: utf-8 -*-
// Video Lab — 后端主入口壳（装配 8 个领域模块，对外保持 { Api, DEFAULT_CONFIG } 稳定契约）
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const {
  DEFAULT_CONFIG,
  IDLE_BOOT_GRACE_MS,
  IDLE_FOREGROUND_HOLD_MS,
  IDLE_JOB_TIMEOUT_MS,
  SCAN_FULL_MIN_INTERVAL_MS,
  HAS_OUTPUT_PERSIST_TTL_MS,
} = require('./backend/shared');

class Api {
  constructor(root, config, enginesDir, storageDir) {
    this.root = root;
    this.config = Object.assign({}, DEFAULT_CONFIG, config || {});
    this.enginesDirFixed = enginesDir || ''; // Node 引擎位置（源码形态 app\engines，分发形态 resources\Engines）
    this.storageDir = storageDir || '';      // 数据目录：引导文件与两个库（config.json / settings.db / cache.db）同目录
    this._persistTimer = null;                          // 任务持久化节流定时器
    this._clipIndex = null;        // Map<baseDir, {mtime, entries}>
    this._clipIndexRoot = '';
    this._clipIndexDirty = false;
    this._rebuildingClip = false; // 成片索引后台分批重建进行中标志（防并发重复触发）
    this.onScanProgress = null;   // 各扫描/重建环节进度回调（main 注入，推送主窗口渲染实时状态）
    this._precheckToken = 0;      // 预检测取消令牌：token 变化即中断旧探测（重置/换路径/手动取消）
    this._inlineProbing = 0;      // 行内预检测进行中计数：后台大探测遇其让路，保证用户操作优先
    // 过期锁清理排入空闲队列（见 restoreTasks 末尾）：启动期不做同步扫盘；锁残留不影响功能，晚清理无妨。
    this._loadAppSettings();      // 应用级设置：settings.db 为主（config 只作兼容回退）
    // ffprobe 探测并发上限：保持低值，避免占用过多 CPU/IO 拖慢整机
    this.probeConcurrency = 4;
    this._videoCache = null;
    this._videoInfoCache = new Map();
    // 成片存在性判定的内存结果（taskId → { v, at }）：由 _prewarmHasOutputAsync 分批异步填充，
    //   使 snapshotTasks / _taskHasOutput 在恢复期后是**纯内存判定**，不逐任务碰磁盘。
    this._hasOutputMemo = new Map();
    // 统一空闲校验队列（见 _idleEnqueue）：启动期不发起批量文件 IO，校验全靠它后台串行完成
    this._idleJobs = [];
    this._idleRunning = false;
    this._idleDelayMs = 50;                                  // 自适应节流间隔
    this._idleStats = { done: 0, slow: 0, fast: 0, maxMs: 0, timeout: 0 };
    this._idleJobStartedAt = 0;   // 当前 job 的开始时刻（看门狗用）
    // 启动保护期：照预检测那套「后台检测不冻前台」的模式，队列在启动后这段时间内**不消费任何任务**，保证首屏渲染与用户首次操作期间完全不与前台争磁盘 IO。
    this._idleStartAt = Date.now() + IDLE_BOOT_GRACE_MS;
    this._lastForegroundAt = 0;
    // 「缓存优先」是**默认行为**：读取先命中内存/持久化缓存，指纹校验与重建一律排入空闲队列
    // （自带启动保护期 `_idleStartAt` 与前台让路 `_lastForegroundAt`，启动期不直接扫盘）。
    this._videoCacheDirty = false; // 缓存内容是否有未落盘变更：无变更时预检测不再重复写整份缓存
    this._videoCacheDirtyKeys = new Set();   // 待写回的路径（增量 upsert）
    this._videoCacheRemovedKeys = new Set(); // 待删除的路径
    this._cacheStore = null;       // 数据缓存库（<storageDir>\cache.db），惰性打开
    this._cacheBackendMode = '';   // 'db' | 'mem'：首次使用时判定一次（mem = 库不可用，退化纯内存不落盘）
    this._settingsStore = null;    // 设置库（<storageDir>\settings.db），惰性打开
    this._settingsMode = '';       // 'db' | 'mem'
    this._lnkCache = new Map();    // .lnk 解析结果缓存（lnk 路径 → { mtimeMs, target }），lnk 未变则免重复解析
    this._lnkParser = undefined;   // .lnk 解析器（惰性取底座引擎实现）
    this._txtTree = null;
    this._txtTreeSeq = 0;      // 配置树的代际号：定向更新会 +1，用来作废在跑的异步全量结果
    this._txtTreeTruncated = false;
    this._logTruncated = false;
    // ⚠ 这里**不要**排队 video_cache 失效清理：清理是维护性任务，不该占据启动。
    //   全量同步跑会把冷态事件循环冻住，窗口画出来也点不动。
    //   故排到窗口就绪后 15 秒的空闲期增量执行（见 gcVideoCacheIdle：限量 + 细让路 + 批间小睡）。
    this._txtTreeRoot = null;
    this._projectsCache = null;
    this._projectsInflight = null;   // 进行中的 listProjectsAsync（并发合并，避免同一份扫描跑多遍）
    this._projectsSeq = 0;           // 刷新代际：force 后令在跑的旧任务结果作废
    this._lastFreshTiming = null;    // isScanCacheFreshAsync 的分段耗时，供启动日志定位瓶颈
    this._versionsCache = new Map();
    this._versionsFp = new Map(); // 各配置版本列表的「目录级指纹」，list_versions 入口核对自动失效
    this._scanCache = new Map();
    this._scanLoadedRoot = '';
    this._scanDirty = false;
    this._scanDirtyKeys = new Set();   // 待写回的指纹键（增量 upsert）
    this._scanRemovedKeys = new Set(); // 待删除的指纹键
    // 日志 txt 缓存：刷新配置时一次性收集全部日志，供日期分支/对应关系直接使用
    this._logCache = null;
    this._logCacheRoot = '';
    this._rootGen = 0;               // 工作根代次：setRoot 切换根目录时递增
    // 水印主流水印固化缓存：按 root 隔离加载，换工作目录时重置（_wmCacheLoadedRoot !== root 视为未加载）
    this._wmCache = null;
    this._wmEnabled = null; // 项目是否启用主流水印判定（root+'\u0000'+项目 -> true/false）
    this._wmCacheLoadedRoot = null;
    // 任务管理：实时捕获 ps1 输出并推送，支持多任务与停止排队任务
    this.tasks = new Map();
    this.taskSeq = 0;
    this.onTasksChanged = null; // 由 main 进程注入，用于向渲染进程推送任务快照
    this.onVersionsChanged = null; // 由 main 进程注入：配置文件写操作后广播，供前端即时自愈
    // 排队调度：同一时刻仅运行一个任务，其余按创建顺序排队（由软件安排制作顺序，不依赖抢锁）
    this._taskQueue = [];
    this._runningTaskId = null;
    // 计划序号：新建任务入队时递增分配，暂停任务保留、启动任务移除、拖拽/置顶重排后重算。
    // UI 显示与「继续」插队位置都以此为准（暂停任务随队列推进自然前移，成为下一个后停住，新任务可越过）
    this._planSeq = 0;
  }

  // ── 库路径：两个库与引导文件同目录（扁平布局），一律由 storageDir 派生，不做重算 ──
  get cacheDbPath() {
    return this.storageDir ? path.join(this.storageDir, 'cache.db') : '';
  }

  get settingsDbPath() {
    return this.storageDir ? path.join(this.storageDir, 'settings.db') : '';
  }

  // Node 引擎根目录：由 main 按形态动态解析传入（源码形态 app\engines，分发形态 resources\Engines）；未传入时按本文件所在目录同级探测作为兜底
  get enginesDir() {
    if (this.enginesDirFixed) return this.enginesDirFixed;
    const parent = __dirname;
    // 源码形态为 app\engines，分发形态为 resources\Engines：逐一探测并取回真实大小写
    for (const name of ['engines', 'Engines']) {
      const cand = path.join(parent, name);
      try { if (fs.existsSync(cand)) return fs.realpathSync(cand); } catch (e) {}
    }
    return path.join(parent, 'engines');
  }

  /**
   * 往任务日志（任务窗口里那份）加一行 —— 全项目唯一入口。
   * 判空 / 去重 / 行数上限三件事只在这里维护。
   * @param {object} task 任务对象（需有 log 数组）
   * @param {string} line 一行文本（不含换行）
   * @param {{dedupe?:boolean, cap?:number}} [o] dedupe：与最后一行相同则不写；cap：行数上限（默认 2000）
   */
  _taskLog(task, line, o) {
    if (!task || !task.log) return false;
    const opt = o || {};
    const text = String(line == null ? '' : line);
    if (opt.dedupe && task.log[task.log.length - 1] === text) return false;
    const cap = opt.cap || 2000;
    if (task.log.length >= cap) task.log.splice(0, task.log.length - cap + 1);
    task.log.push(text);
    return true;
  }

  // 运行日志出口（懒加载；写日志永不影响主流程）
  _lg(verb, action, summary, data) {
    try { this._ensureRunLog().logEvent(verb, action, summary, data); } catch (e) {}
  }
  // runlog 单例（懒加载）。⚠ 这里**不读设置库**：本方法会在启动关键路径上被调用，
  // 而读 settings.db 需要同步开库（启动期硬约束禁止）→ 级别恢复另走空闲队列（见 _restoreLogLevel）。
  _ensureRunLog() {
    if (!this._runLog) this._runLog = require(path.join(this.enginesDir, 'base', 'runlog.js'));
    return this._runLog;
  }
  // 引擎原始行 → engine-<date>.log（唯一落盘方 = 主进程）。
  // stdout 与 stderr 的每一行都落，任务置为终态后也不丢（内存 500 行窗口之外的后续行、
  // 崩溃前最后输出的唯一去处）；ffmpeg 进度类高频行在 runlog 内按秒采样。
  _engineLine(tag, line) {
    try { this._ensureRunLog().engineLine(tag, line); } catch (e) {}
  }
  _engineMark(tag, what) {
    try { this._ensureRunLog().engineTaskMark(tag, what); } catch (e) {}
  }
  // 任务 env 的业务字段快照 —— 还原「成片命名 / 输出目录 / 续跑范围」的唯一凭据，任务记录一旦被清除就再也没有别处留存了。
  _envBrief(env) {
    const E = env || {};
    const keys = ['REPLICA_TXT', 'REPLICA_OUTPUT_DIR', 'BATCH_COUNT', 'BATCH_GROUP', 'BATCH_SUBMIT_TS',
      'BATCH_TXT_PREFIX', 'BATCH_SUFFIX_MARK', 'BATCH_PRODUCER', 'BATCH_ONLY_NAMES', 'BATCH_ONLY_INDEX',
      'REPLICA_ONLY_NAMES', 'REPLICA_ONLY_NAME', 'REPLICA_SUBMIT_TS',
      'MASK_ONLY_NAMES', 'MASK_RAW_DIRS', 'MASK_THEMES', 'MASK_OUTPUT_DIR'];
    const out = {};
    for (const k of keys) { const v = E[k]; if (v !== undefined && v !== null && String(v) !== '') out[k] = String(v).slice(0, 240); }
    return out;
  }
  // 被删产物的可复盘清单（路径 + 大小 + 修改时间）—— 必须在删除之前调用
  _describeForLog(paths) {
    try {
      return this._ensureRunLog().describeFiles(paths);
    } catch (e) { return { files: [], count: 0, bytes: 0, truncated: false }; }
  }
  _humanSize(n) {
    try {
      return this._ensureRunLog().humanSize(n);
    } catch (e) { return String(n) + ' B'; }
  }

  // 引擎入口文件；不存在返回空串（调用方据此判定引擎不可用）
  _engineRunnerPath() {
    const d = this.enginesDir;
    if (!d) return '';
    const p = path.join(d, 'engine-runner.js');
    try { return fs.existsSync(p) ? p : ''; } catch (e) { return ''; }
  }

  // 传给任务的缓存环境变量：引擎直读同一个库（<storageDir>\cache.db），无中间文件
  _cacheEnvBase() {
    return { VL_CACHE_DB: this.cacheDbPath || '' };
  }

  // 引擎是否为当前执行路径：引擎入口文件就绪即可用
  _nodeEnginePrimary() {
    return !!this._engineRunnerPath();
  }

  // 任务是否可分发到内置引擎：未知任务类型一律不分发
  shouldUseNodeEngine(type) {
    if (!type) return false;
    return this._nodeEnginePrimary();
  }

  // ── 应用级设置键清单（settings.db scope='app'）──
  static APP_SETTING_KEYS = ['notify_task_end',
    'backup_dir', 'backup_auto_clean', 'backup_keep_days', 'cache_keep_days'];
}

// 挂载 8 个领域模块方法到 Api.prototype（零运行时包装开销，完全等价原单文件实现）
for (const descriptors of [
  require('./backend/scan'),
  require('./backend/cache'),
  require('./backend/logs'),
  require('./backend/tasks'),
  require('./backend/projects'),
  require('./backend/tools'),
  require('./backend/mask'),
  require('./backend/env-system'),
]) {
  Object.defineProperties(Api.prototype, descriptors);
}

module.exports = { Api, DEFAULT_CONFIG };
