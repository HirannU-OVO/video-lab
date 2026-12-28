// -*- coding: utf-8 -*-
// Electron preload：按 ipc-contract.js 声明式契约向渲染进程暴露后端 API。
'use strict';

const fs = require('fs');
const path = require('path');
const { contextBridge, ipcRenderer } = require('electron');
const { CAPABILITIES, INVOKE, EVENTS } = require('./ipc-contract');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

// 是否运行在主窗口内的 iframe（设置/引导面板）中：iframe 内的窗口控制需单独分派。
const IN_SUBFRAME = (() => { try { return window.self !== window.top; } catch (e) { return false; } })();

// 皮肤清单：单一事实源 frontend/skins/skins.json，顶层同步读一次注入渲染页，避免渲染侧同步 XHR。
const SKINS_LIST = (() => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'frontend', 'skins', 'skins.json'), 'utf8');
    const list = (JSON.parse(raw) || {}).skins || [];
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [{ id: 'white_blue', label: '浅色', bg: '#F5F5F5', theme: '#4B3FE3' }];
  }
})();
contextBridge.exposeInMainWorld('__VL_SKINS__', SKINS_LIST);

const api = { capabilities: CAPABILITIES };

// 1. 按契约表自动生成全部 Invoke 方法
for (const entry of INVOKE) {
  const ch = entry.channel;
  if (entry.subframe === 'caps') {
    api[ch] = () => (IN_SUBFRAME ? Promise.resolve({ minimizable: false, maximizable: false, closable: true }) : invoke(ch));
  } else if (entry.subframe === 'noop') {
    api[ch] = () => (IN_SUBFRAME ? Promise.resolve({ ok: true }) : invoke(ch));
  } else if (entry.subframe === 'close_embed_panel') {
    api[ch] = () => (IN_SUBFRAME ? invoke('close_embed_panel') : invoke(ch));
  } else if (entry.coerce === 'bool0') {
    api[ch] = (a0, ...rest) => invoke(ch, !!a0, ...rest);
  } else if (ch === 'choose_close_behavior') {
    api[ch] = (behavior, skip) => invoke(ch, behavior, !!skip);
  } else if (ch === 'locate_task') {
    api[ch] = (taskId, target) => { try { return invoke(ch, taskId, target); } catch (e) {} };
  } else {
    api[ch] = (...args) => invoke(ch, ...args);
  }
}

// 2. 按契约表自动生成全部单向事件监听
for (const ev of EVENTS) {
  api[ev.name] = (cb) => {
    const handler = ev.noArg
      ? () => { try { cb(); } catch (err) {} }
      : (ev.boolArg
        ? (e, v) => { try { cb(!!v); } catch (err) {} }
        : (e, payload) => { try { cb(payload); } catch (err) {} });
    ipcRenderer.on(ev.event, handler);
    if (ev.unsubscribe) return () => { ipcRenderer.removeListener(ev.event, handler); };
  };
}

// 3. 少量单向 send 控制通道
api.respond_discard_config = (a) => { try { ipcRenderer.send('respond_discard_config', a); } catch (e) {} };
api.listen_window_max = () => { try { ipcRenderer.send('window_max_changed_listen'); } catch (e) {} };

contextBridge.exposeInMainWorld('txapi', api);
contextBridge.exposeInMainWorld('__VL_ELECTRON__', true);
