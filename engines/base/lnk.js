// .lnk 快捷方式解析：纯 Node 读二进制、不起子进程。
// LinkInfo 段按官方偏移字段取路径：LocalBasePathOffset(0x10) 与 CommonPathSuffixOffset(0x18)，
// 完整目标 = 两段拼接（不能按结构长度硬算 —— VolumeID 长度可变会导致错位）；
// 解析不出时扫描文件中的 UTF-16LE 盘符路径兜底。供 backend 与 batch 共用，两侧语义必须一致。
'use strict';

const fs = require('node:fs');
const path = require('node:path');

// .lnk 的 ANSI 段按系统代码页编码（中文 Windows = GBK/CP936），用 latin1 读出中文会乱码。
// Node 内置 ICU 带 gbk 解码器；万一环境不支持则退回 latin1（非中文路径仍是正确的）。
const ANSI_DECODER = (() => { try { return new TextDecoder('gbk'); } catch (e) { return null; } })();

function parseLnkTarget(lnkPath) {
  let buf = null;
  try { buf = fs.readFileSync(lnkPath); } catch (e) { return ''; }
  if (!buf || buf.length < 76 || buf.readUInt32LE(0) !== 0x0000004C) return '';
  const flags = buf.readUInt32LE(20);
  const hasIdList = (flags & 0x01) !== 0;
  const hasLinkInfo = (flags & 0x02) !== 0;
  let off = 76;
  if (hasIdList && off + 2 <= buf.length) off += 2 + buf.readUInt16LE(off);
  if (hasLinkInfo && off + 0x1C <= buf.length) {
    const liSize = buf.readUInt32LE(off);
    if (liSize > 0 && off + liSize <= buf.length) {
      const startOf = (rel) => {
        const s = off + rel;
        return (rel && rel < liSize && s < off + liSize) ? s : -1;
      };
      // ANSI 段：以 0 字节结尾，按系统代码页（GBK）解码 —— 中文路径依赖这一步
      const atAnsi = (rel) => {
        const s = startOf(rel);
        if (s < 0) return '';
        const z = buf.indexOf(0, s);
        const seg = buf.slice(s, (z === -1 || z > off + liSize) ? off + liSize : z);
        try { return ANSI_DECODER ? ANSI_DECODER.decode(seg) : seg.toString('latin1'); }
        catch (e) { return seg.toString('latin1'); }
      };
      // Unicode 段：UTF-16LE，以 0x0000 结尾 —— 中文路径必须走这里
      const atUni = (rel) => {
        const s = startOf(rel);
        if (s < 0) return '';
        let out = '';
        for (let i = s; i + 1 < off + liSize; i += 2) {
          const ch = buf.readUInt16LE(i);
          if (ch === 0) break;
          out += String.fromCharCode(ch);
        }
        return out;
      };
      const headerSize = buf.readUInt32LE(off + 4);
      if (headerSize >= 0x24) { // Unicode 偏移字段存在（0x1C / 0x20）→ 优先
        const u = atUni(buf.readUInt32LE(off + 0x1C)) + atUni(buf.readUInt32LE(off + 0x20));
        if (u) return u;
      }
      const a = atAnsi(buf.readUInt32LE(off + 0x10)) + atAnsi(buf.readUInt32LE(off + 0x18));
      if (a) return a;
    }
  }
  // 兜底：扫描 UTF-16LE 的 "X:\"
  for (let i = 0; i + 6 < buf.length; i += 2) {
    const c = buf.readUInt16LE(i);
    if (((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) && buf.readUInt16LE(i + 2) === 0x3A && buf.readUInt16LE(i + 4) === 0x5C) {
      let s = '';
      for (let j = i; j + 1 < buf.length; j += 2) {
        const ch = buf.readUInt16LE(j);
        if (ch === 0) break;
        s += String.fromCharCode(ch);
      }
      if (s.length > 3) return s;
    }
  }
  return '';
}

/** 失效目标修复（对齐 PS 的 Resolve-BrokenTarget：逐级向上找同名文件） */
function resolveBrokenTarget(targetPath) {
  if (!targetPath) return null;
  try { if (fs.existsSync(targetPath)) return targetPath; } catch (e) { /* 忽略 */ }
  const leaf = path.basename(targetPath);
  let dir = path.dirname(targetPath);
  while (dir && dir !== path.dirname(dir)) {
    try {
      if (fs.statSync(dir).isDirectory()) {
        const cand = path.join(dir, leaf);
        if (fs.existsSync(cand)) return cand;
      }
    } catch (e) { /* 目录不可读则继续向上 */ }
    dir = path.dirname(dir);
  }
  return null;
}

const lnkTargetCache = new Map(); // normalized lower lnkPath -> { mtimeMs, target }

function getCachedLnkTarget(lnkPath) {
  let st = null;
  try {
    st = fs.statSync(lnkPath);
  } catch (e) {
    lnkTargetCache.delete(path.resolve(lnkPath).toLowerCase());
    return '';
  }
  if (!st.isFile()) return '';
  const key = path.resolve(lnkPath).toLowerCase();
  const cached = lnkTargetCache.get(key);
  if (cached && cached.mtimeMs === st.mtimeMs) {
    return cached.target;
  }
  const target = parseLnkTarget(lnkPath);
  lnkTargetCache.set(key, { mtimeMs: st.mtimeMs, target: String(target || '').trim() });
  return String(target || '').trim();
}

/**
 * 路径向上兜底解析：若 p 不存在，逐级向上找同名 .lnk 快捷方式，将剩余段拼在快捷方式目标后。
 * @param {string} p           原路径
 * @param {Function|object} [logger] 可选 logger / 回调函数
 * @returns {string}           解析后的路径（若无法兜底则原样返回原值 p）
 */
function resolveExistingPath(p, logger) {
  if (!p || typeof p !== 'string') return p;
  let clean = p.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  if (!clean) return p;

  // 1. 若自身在磁盘上已存在，原样返回（快速路径）
  try {
    if (fs.existsSync(clean)) return p;
  } catch (e) {}

  // 规范化路径以处理 ..、多重分隔符、尾部斜杠等
  const norm = path.resolve(clean);
  try {
    if (fs.existsSync(norm)) return p;
  } catch (e) {}

  // 2. 逐级向上：从 norm 开始，对每一级前缀 q 试 q + '.lnk'
  let curr = norm;
  const relParts = [];
  while (curr) {
    const candLnk = curr + '.lnk';
    let isFile = false;
    try {
      const st = fs.statSync(candLnk);
      isFile = st.isFile();
    } catch (e) {
      isFile = false;
    }

    if (isFile) {
      const t = getCachedLnkTarget(candLnk);
      if (t) {
        let tExists = false;
        try {
          tExists = fs.existsSync(t);
        } catch (e) {
          tExists = false;
        }
        if (tExists) {
          const resolved = relParts.length > 0 ? path.join(t, ...relParts) : t;
          if (logger) {
            try {
              if (typeof logger === 'function') logger(clean, resolved);
              else if (typeof logger.info === 'function') logger.info(`素材目录通过快捷方式解析: ${clean} -> ${resolved}`);
            } catch (e) {}
          } else {
            try {
              console.info(`[INFO] 素材目录通过快捷方式解析: ${clean} -> ${resolved}`);
            } catch (e) {}
          }
          return resolved;
        }
      }
    }

    const parent = path.dirname(curr);
    if (!parent || parent === curr) {
      break;
    }
    relParts.unshift(path.basename(curr));
    curr = parent;
  }

  // 3. 都不行，原样返回 p（不要返回 null/空串）
  return p;
}

module.exports = { parseLnkTarget, resolveBrokenTarget, resolveExistingPath };
