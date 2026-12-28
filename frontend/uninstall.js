// -*- coding: utf-8 -*-
// 卸载询问窗口：自动继承主程序皮肤，收集「是否一并删除个人数据」，交给主进程/NSIS 执行卸载。
'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.txapi || {};

  // 同步用户当前皮肤（浅色 / 深色 / 深海女仆）
  if (typeof api.get_skin === 'function') {
    api.get_skin()
      .then(function (skin) {
        document.documentElement.setAttribute('data-skin', skin || 'white_blue');
      })
      .catch(function () {});
  }

  let busy = false;

  function isCleanMode() {
    const el = $('modeClean');
    return !!(el && el.checked);
  }

  function syncModeUI() {
    const clean = isCleanMode();
    $('cardKeep').setAttribute('data-state', clean ? 'idle' : 'active');
    $('cardClean').setAttribute('data-state', clean ? 'active' : 'idle');
    const go = $('btnGo');
    if (go && !busy) {
      go.textContent = clean ? '清除数据并卸载' : '开始卸载';
      go.classList.toggle('vl-btn--danger', clean);
      go.classList.toggle('vl-btn--primary', !clean);
    }
  }

  function cancel() {
    if (busy) return;
    try {
      if (typeof api.uninstall_cancel === 'function') api.uninstall_cancel();
    } catch (e) {}
  }

  function showErr(msg) {
    const el = $('errMsg');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
  }

  function clearErr() {
    const el = $('errMsg');
    if (!el) return;
    el.textContent = '';
    el.classList.remove('show');
  }

  function setBusy(flag) {
    busy = flag;
    $('btnGo').disabled = flag;
    $('btnCancel').disabled = flag;
    $('btnConfirm').disabled = flag;
    $('modeKeep').disabled = flag;
    $('modeClean').disabled = flag;
    if (flag) {
      $('btnGo').textContent = '正在卸载…';
    } else {
      syncModeUI();
    }
  }

  async function run(deleteData) {
    clearErr();
    setBusy(true);
    try {
      if (typeof api.uninstall_confirm !== 'function') {
        setBusy(false);
        showErr('无法启动卸载（界面与主程序未连通），请关闭后重试');
        return;
      }
      const r = await api.uninstall_confirm({ deleteData: deleteData });
      if (r && r.ok === false) {
        setBusy(false);
        showErr(
          r.error === 'uninstaller'
            ? '未找到卸载程序，请重新安装后再卸载'
            : '启动卸载失败，请关闭后重试'
        );
      }
    } catch (e) {
      setBusy(false);
      showErr('启动卸载失败：' + ((e && e.message) || '未知错误'));
    }
  }

  $('modeKeep').addEventListener('change', syncModeUI);
  $('modeClean').addEventListener('change', syncModeUI);
  $('btnClose').addEventListener('click', cancel);
  $('btnCancel').addEventListener('click', cancel);
  $('btnGo').addEventListener('click', () => {
    if (isCleanMode()) {
      $('modal').classList.add('show');
      return;
    }
    run(false);
  });
  $('btnBack').addEventListener('click', () => $('modal').classList.remove('show'));
  $('btnConfirm').addEventListener('click', () => {
    $('modal').classList.remove('show');
    run(true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const modal = $('modal');
    if (modal && modal.classList.contains('show')) {
      modal.classList.remove('show');
    } else {
      cancel();
    }
  });

  syncModeUI();
})();
