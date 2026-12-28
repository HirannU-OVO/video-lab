// -*- coding: utf-8 -*-
// Video Lab — 后端逻辑（Node.js 移植，与 main.py 行为一致）
// 负责扫描项目/TXT、解析配置、预检测、调度内置任务引擎。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.m4v']);

// 顶层目录中需要排除的非项目目录
const EXCLUDED_TOP_DIRS = new Set([
  'Video Lab', '_design_draft', '.design', '.git', '__pycache__',
]);

// 日志文件名特征（用于区分配置与日志）
const LOG_NAME_RE = /(拼接日志|复刻日志)/;
// 引擎写在成片目录里的源配置留档（复刻侧）：属产物附件而非可执行配置，配置索引须排除
const BACKUP_NAME_RE = /^配置备份-/;
// 复刻模式名称，按 旧版脚本 的 mode 映射；两种模式在侧栏各作一个配置名，仅含日志无配置
const REPLICA_MODES = ['原片复刻', '去重复刻'];
const REPLICA_PROJECT = '复刻'; // 侧栏中的虚拟项目名（仅含日志，无配置）
const REPLICA_MARK = 'REPLICA:'; // 复刻项目虚拟版本的 path 前缀，用于路由 list_logs / logContent

// 默认配置
// 项目实际依赖的 FFmpeg 滤镜清单（三模块 + 视频处理工具的滤镜调用全量收集）：
// 缺任何一个都视为环境不合格（精简版/第三方便携构建常缺 colorchannelmixer、signalstats 等）
const FFMPEG_REQUIRED_FILTERS = [
  'scale', 'overlay', 'colorchannelmixer', 'rotate', 'transpose', 'atempo',
  'trim', 'setpts', 'select', 'aselect', 'concat', 'fps', 'volume',
  'format', 'signalstats', 'metadata',
];

// 必需编码器（硬件编码硬约束）：三档转码格式都走 NVENC —— 只查滤镜查不到编码器能力。
const FFMPEG_REQUIRED_ENCODERS = ['h264_nvenc', 'hevc_nvenc', 'av1_nvenc'];

// 环境探测超时（毫秒）：探测异步、不阻塞事件循环，宁可多等，也不要因超时把「没探到」误判成「缺滤镜」。
const ENV_PROBE_TIMEOUT_MS = Math.max(1, Number(process.env.VL_ENV_PROBE_TIMEOUT_MS) || 45000);

// 成片存在性判定的内存缓存有效期（毫秒），由 HAS_OUTPUT_PERSIST_TTL_MS 统一。

// 启动保护期：启动后这段时间内空闲队列不消费任务（首屏渲染与用户首次操作期间零磁盘竞争），20 秒后后台才开始校验。
const IDLE_BOOT_GRACE_MS = 20000;

// 前台活动让路窗口：最近这段时间内有过前台活动（渲染/读取/任务）就让队列再等一会儿。
const IDLE_FOREGROUND_HOLD_MS = 3000;

// 单个空闲 job 的最长占用
const IDLE_JOB_TIMEOUT_MS = 120 * 1000;

// 后台全量重扫的最小间隔（**外部更改的兜底通道**）：
// 已知的变更时刻（保存配置 / 任务启停）走「立即失效 + 广播」，不经这里；
// 这里只兜底**外部**对素材盘的改（用户手动增删改文件、别的程序写入），且只在队列空闲、前台让路时执行。
const SCAN_FULL_MIN_INTERVAL_MS = 30 * 60 * 1000;
// 成片存在性结论的**持久化**有效期（verify_cache）：命中则连热启动也省掉重复核验。
// 只用于「合并同一批文件的重复校验」，不做长期真相缓存（窗口必须短，否则删了成片界面仍说「还在」）。
const HAS_OUTPUT_PERSIST_TTL_MS = 10 * 60 * 1000;
// 续跑前 ffprobe 校验的成片数量上限
const PRUNE_PROBE_LIMIT = 12;



const DEFAULT_CONFIG = {
  skin: 'white_blue',
  ffmpeg_dir: '',             // FFmpeg 组件目录（启动自动下载落到「数据目录\ffmpeg」）；空 = 尚未就绪，启动时会自动下载
  notify_task_end: true,      // 任务失败 / 本轮跑完的 Windows 系统通知（默认开启，可在 设置-通用设置 关闭）
  backup_dir: '',             // 视频处理「处理前备份」的默认目录；留空 = 数据目录下 backup（与缓存库同目录）
  backup_auto_clean: false,   // 视频处理任务完成后自动清理过期备份（默认关闭；删除走回收站可还原）
  backup_keep_days: 7,        // 备份保留天数（3 / 7 / 15 / 30）
  cache_keep_days: 30,        // 缓存保留天数：内容缓存（视频/目录/TXT 条目）超期未更新即清理（缓存可再生）
  auto_check_update: true,    // 启动时自动检查更新
  check_update_daily: false,  // 每日定时检查更新（整点触发，需 app 保持运行）
  check_update_hour: 9,       // 每日定时检查更新时间（24 小时制整点 0-23，默认 9）
  update_source: 'gitcode',   // 更新源：gitcode=GitCode release / github=GitHub release，默认 GitCode
  update_mode: 'notify',      // 更新方式：notify=有新版本仅提醒（默认）/ auto=自动检查并下载
  // config_storage 已废弃移除：数据目录恒为 %APPDATA%\Video Lab（设置页无此项）。
  http_port: 9527,            // 浏览器访问端口（0-65535，默认 9527）
  // 旧版脚本 顶部全局参数（文件内同名常量被顶部读环境变量 BATCH_* 覆盖）
  batch: {
    // 工作路径：批量拼接模式自己的工作目录（存放各项目文件夹及 TXT 配置）。
    // 归属放在 batch（与 mask.root 对称）—— 各模式的工作目录由各模式自己承接；
    // 顶层 root 只是旧锚点，由 main 启动时一次性迁移过来。
    root: '',
    max_duration: 179,   // MaxTotalDurationSec 最大成片时长(秒)
    max_retry: 45,       // MaxRetry 重试次数
    speed_limit: 1.2,    // SpeedThreshold 倍速阈值
    txt_prefix: '',      // TxtNamePrefix 提取前缀，可留空
    producer: '',      // 成片名固定品牌名（设置页-批量拼接 配置）
    suffix_mark: '',     // 序号后缀（成片名中的序号标识），可留空 = 无任何后缀
  },
  // 旧版脚本 顶部全局参数（文件内同名常量被顶部读环境变量 REPLICA_* 覆盖）
  replica: {
    max_duration: 179,   // MaxTotalDurationSec
    speed_limit: 1.2,    // SpeedThreshold
    dedup_ratio: 0.4,    // 重复度下限（DedupRatio）：低于它会被判定重复度过高
    dedup_ratio_max: 0.5,    // 重复度上限：超过它会被判定为全新视频（继承不到流量）
    dedup_ratio_on: true,    // 下限是否启用（复刻弹窗默认勾选状态）
    dedup_ratio_max_on: true,// 上限是否启用（复刻弹窗默认勾选状态）
  },
  // 遮罩叠加：独立工作路径 + 固定水印（设置页配置，遮罩模式界面默认使用）
  mask: {
    root: '',            // 遮罩叠加项目工作路径（不允许复用批量拼接工作路径）
    watermark_mov: '',   // 固定水印 mov（模式1/2 默认水印，界面可临时更换）
    watermark_alpha: '', // 水印透明度（0.05-1；留空用脚本默认 0.3）
  },
};

// ── 文本内容缓存后端（由 Api 在缓存库可用后注入）──────────────────────
// 缓存能力**下沉到 readText 本身**，而不是逐处调用点打补丁 ——
// 于是配置、日志、索引等**所有** TXT 读取自动获得「指纹一致即零文件读取」的能力。
const TEXT_CACHE_MAX_BYTES = 1024 * 1024;   // 超过 1MB 的文本不缓存（避免库体积失控）
let _textCacheBackend = null;               // { get(path, fp) -> string|null, put(path, fp, text) }
function setTextCacheBackend(be) { _textCacheBackend = be || null; }
function getTextCacheBackend() { return _textCacheBackend; }
const APP_ROOT = path.resolve(__dirname, '..');

function readText(filePath, fallback = 'utf-8') {
  const full = filePath == null ? '' : String(filePath);
  const be = _textCacheBackend;
  let fp = '';
  if (be && full) {
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.size <= TEXT_CACHE_MAX_BYTES) fp = String(st.mtimeMs) + ':' + String(st.size);
    } catch (e) { fp = ''; }
    if (fp) {
      try { const hit = be.get(full, fp); if (hit != null) return hit; } catch (e) {}   // ★ 命中：零文件读取
    }
  }
  let buf;
  try { buf = fs.readFileSync(full); } catch (e) { return ''; }
  const encodings = [fallback, 'utf-8', 'gbk', 'utf-16le'];
  for (const enc of encodings) {
    try {
      const s = new TextDecoder(enc, { fatal: true }).decode(buf);
      const text = s.replace(/^\uFEFF/, '');
      if (fp && be) { try { be.put(full, fp, text); } catch (e) {} }                     // 读后写回（含解析结果保留）
      return text;
    } catch (e) { continue; }
  }
  return '';
}

function contentHash(filePath) {
  try { return crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex'); }
  catch (e) { return null; }
}

// 原子写：先写 <p>.tmp 再 rename 覆盖；写入/替换失败时清理临时文件，原文件保持有效可复用。
// 用于任务状态/配置/索引等"坏一次就丢功能"的关键落盘，避免崩溃写坏半截文件。
function atomicWrite(p, content) {
  try {
    fs.writeFileSync(p + '.tmp', content, 'utf-8');
    fs.renameSync(p + '.tmp', p);
    return true;
  } catch (e) {
    try { if (p && fs.existsSync(p + '.tmp')) fs.unlinkSync(p + '.tmp'); } catch (e2) {}
    return false;
  }
}

function stripQuotes(s) {
  // 去除路径/水印/排除字符串首尾成对的双引号或单引号
  s = String(s == null ? '' : s).trim();
  if (s.length >= 2) {
    const f = s[0], l = s[s.length - 1];
    if ((f === '"' && l === '"') || (f === "'" && l === "'")) s = s.slice(1, -1).trim();
  }
  return s;
}

function dateSortKey(label) {
  let m = /^(\d{2})(\d{2})$/.exec(label);
  if (m) return [0, parseInt(m[1], 10), parseInt(m[2], 10)];
  m = /^(\d+)\s*月$/.exec(label);
  if (m) return [1, parseInt(m[1], 10), 0];
  if (label === '模版' || label === '模板' || label.endsWith('模板')) return [2, 0, 0];
  return [3, 0, 0];
}

function compareDateSortKey(a, b) {
  const ka = dateSortKey(a), kb = dateSortKey(b);
  for (let i = 0; i < 3; i++) { if (ka[i] !== kb[i]) return ka[i] - kb[i]; }
  return 0;
}

function relativeDateLabel(relParts) {
  let label = null;
  for (const p of relParts) { if (/^\d{4}$/.test(p)) label = p; }
  if (label) return label;
  for (const p of relParts) { if (/^\d+\s*月$/.test(p)) return p; }
  for (let i = relParts.length - 1; i >= 0; i--) {
    const p = relParts[i].trim();
    if (p && p !== '月份') return p;
  }
  // 兜底标签：配置/日志直接位于根目录、无任何日期段时用它（前端显示不加括号）
  return '根目录';
}

function isChengpianFile(relParts) { return relParts.some((p) => p.endsWith('成片')); }

function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

// 异步遍历（启动路径专用）：用 fs.promises 读目录，每处理 yieldEvery 个条目让出一轮事件循环，
// 使主进程在扫描期间仍能响应 IPC / 重绘（同步版会整段占死，表现为窗口无响应、进度条不动）。
// onTick(processed) 用于上报进度，返回 false 可中断遍历（取消语义）。
async function walkFilesAsync(dir, opts) {
  const yieldEvery = (opts && opts.yieldEvery) || 60;
  const onTick = (opts && opts.onTick) || null;
  const shouldStop = (opts && opts.shouldStop) || null;
  const onTruncated = (opts && opts.onTruncated) || null;
  const out = [];
  const stack = [dir];
  let since = 0;
  // 中断时返回部分结果，通过 onTruncated 通知调用方
  const halted = () => {
    if (!(shouldStop && shouldStop())) return false;
    if (onTruncated) { try { onTruncated(); } catch (e) {} }
    return true;
  };
  while (stack.length) {
    if (halted()) return out;
    const cur = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
      if (++since >= yieldEvery) {
        since = 0;
        if (onTick) onTick(out.length);
        await new Promise((r) => setImmediate(r));   // 让位：主进程可处理其他事件
        if (halted()) return out;
      }
    }
  }
  if (onTick) onTick(out.length);
  return out;
}

// 按「成片文件夹」目录去重：每个成片文件夹取一份配置。目录名含时间，升序即旧→新
function dedupeByDir(list) {
  const seen = new Set();
  const out = [];
  for (const it of list.slice().sort((a, b) => a.full.localeCompare(b.full))) {
    const d = path.dirname(it.full);
    if (seen.has(d)) continue;
    seen.add(d);
    out.push(it);
  }
  return out;
}

// 任务实际耗时（秒）：accumMs 为已结束的运行段，runStartAt 为当前段起点
function taskElapsed(t) {
  if (!t) return 0;
  let ms = Number(t.accumMs) || 0;
  if (t.runStartAt) ms += Date.now() - Number(t.runStartAt);
  if (!ms && t.startedAt) {
    // 旧格式任务（没有 accumMs）：按「结束-开始-累计暂停」兜底
    const ended = t.status === 'done' || t.status === 'stopped' || t.status === 'error' || t.status === 'interrupted';
    const end = ended ? (t.endedAt || Date.now()) : Date.now();
    let pausedMs = t.totalPausedMs || 0;
    if (t.pausedAt) pausedMs += Date.now() - t.pausedAt;
    return Math.max(0, Math.round((end - t.startedAt - pausedMs) / 1000));
  }
  return Math.max(0, Math.round(ms / 1000));
}
// ffmpeg 帧进度中文直译（与前端 frontend/task.js 的 liveLineText 保持一致）：
// 顺序：帧(总帧数)/q/大小/时间/码率/丢帧(为 0 不显示)/已用时/速度；体积换算 MB（KiB/1024，1 位小数）；
// elapsed（秒）格式化为时分秒。成片完成时将最后一行帧进度以此形式固化进任务日志
function zhLiveLine(kv) {
  const order = [['frame', '总帧数'], ['q', 'q'], ['size', '大小'], ['time', '时间'], ['bitrate', '码率'], ['drop', '丢帧'], ['elapsed', '已用时'], ['speed', '速度']];
  const parts = [];
  for (const [k, label] of order) {
    let v = kv[k];
    if (k === 'drop') { if (!(parseFloat(v) > 0)) continue; } // 丢帧为 0（或缺省）不显示
    if (v === undefined || v === null || v === '') continue;
    if (k === 'size') {
      const m = String(v).match(/^([\d.]+)\s*kib$/i);
      v = m ? (parseFloat(m[1]) / 1024).toFixed(1) + 'MB' : v;
    }
    if (k === 'elapsed') {
      // 与 time= 保持**同一种格式**（HH:MM:SS.xx）：ffmpeg 原生 elapsed 是 H:MM:SS.xx（小时无前导零），
      // 这里只补齐小时位（不换成「1分23秒」这类中文），与同行的时间列对齐才便于比对。
      const em = String(v).match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
      v = em
        ? (em[1].padStart(2, '0') + ':' + em[2].padStart(2, '0') + ':' + em[3])
        : v;
    }
    parts.push(label + '=' + v);
  }
  return parts.join(' ');
}


module.exports = {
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
};
