// -*- coding: utf-8 -*-
// Video Lab — GPU 滑动高亮引擎与后台节能控制（零依赖，仅操作 transform/opacity）
(function () {
  'use strict';
  if (window.__VL_MOTION_INIT__) return;
  window.__VL_MOTION_INIT__ = true;

  var MAX_SLIDE_DIST = 360;
  var CLAMP_LEAD = 32;
  var lastRectByKey = new Map();
  var lastScopeByKey = new Map();
  var controllers = new Map();
  var reducedMotion = false;

  try {
    var mq = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
    if (mq) {
      reducedMotion = !!mq.matches;
      if (mq.addEventListener) mq.addEventListener('change', function (e) { reducedMotion = !!e.matches; });
    }
  } catch (_) {}

  // 窗口隐藏/切到托盘时暂停所有 CSS 循环动画，确保后台零 GPU 占用
  function syncHiddenFlag() {
    if (document.hidden) document.documentElement.setAttribute('data-vl-hidden', '1');
    else document.documentElement.removeAttribute('data-vl-hidden');
  }
  document.addEventListener('visibilitychange', syncHiddenFlag);
  syncHiddenFlag();

  function isElVisible(el) {
    if (!el || !el.isConnected) return false;
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function findActiveTarget(host, activeSelector) {
    var list = host.querySelectorAll(activeSelector);
    for (var i = 0; i < list.length; i++) {
      if (isElVisible(list[i])) return list[i];
    }
    return null;
  }

  function measureInHost(host, target) {
    var hr = host.getBoundingClientRect();
    var tr = target.getBoundingClientRect();
    return {
      x: Math.round((tr.left - hr.left + host.scrollLeft - host.clientLeft) * 10) / 10,
      y: Math.round((tr.top - hr.top + host.scrollTop - host.clientTop) * 10) / 10,
      w: Math.round(tr.width * 10) / 10,
      h: Math.round(tr.height * 10) / 10
    };
  }

  function ensureIndicator(host, kind) {
    var cls = 'vl-slide-hl vl-slide-hl--' + kind;
    var el = host.querySelector(':scope > .vl-slide-hl');
    if (!el) {
      el = document.createElement('div');
      el.className = cls;
      el.setAttribute('aria-hidden', 'true');
      // 必须挂在末尾（appendChild），绝不插到 firstChild 避免打乱宿主内兄弟元素的 :nth-child(1/2) 序号
      host.appendChild(el);
    } else if (el.className !== cls) {
      el.className = cls;
    }
    return el;
  }

  function applyBox(el, box) {
    el.style.width = box.w + 'px';
    el.style.height = box.h + 'px';
    el.style.transform = 'translate3d(' + box.x + 'px, ' + box.y + 'px, 0)';
  }

  function createSlideTracker(spec) {
    var key = spec.key;
    var host = null;
    var mo = null;
    var ro = null;
    var rafId = 0;
    var animHandler = null;

    function update(forceInstant) {
      rafId = 0;
      var nextHost = spec.getHost();
      if (nextHost !== host) {
        detachObservers();
        host = nextHost;
        if (host) attachObservers(host);
      }
      if (!host || !host.isConnected) return;

      host.setAttribute('data-vl-hl-host', '');
      if (!reducedMotion) host.setAttribute('data-vl-hl-ready', '1');
      else host.removeAttribute('data-vl-hl-ready');
      var hl = ensureIndicator(host, spec.kind);
      var target = findActiveTarget(host, spec.activeSelector);
      if (!target) {
        hl.setAttribute('data-visible', '0');
        // 进入空白未选中态（如展开了新项目但未点任何配置）：清除旧坐标记忆，
        // 下次点击新项时按「从 0 选中」原位淡入，不继承上一个项目的残留位置。
        lastRectByKey.delete(key);
        lastScopeByKey.delete(key);
        return;
      }

      var next = measureInHost(host, target);
      if (next.w <= 0 || next.h <= 0) {
        hl.setAttribute('data-visible', '0');
        lastRectByKey.delete(key);
        lastScopeByKey.delete(key);
        return;
      }

      var scope = spec.getScope ? String(spec.getScope(host, target) || '') : '';
      var prevScope = lastScopeByKey.get(key);
      var scopeChanged = prevScope !== undefined && prevScope !== scope;
      var prev = scopeChanged ? null : lastRectByKey.get(key);
      var wasVisible = hl.getAttribute('data-visible') === '1';

      if (forceInstant || reducedMotion || !prev) {
        // 1) 从空白态首次选中（当前不可见）：静默锁位后单次淡入，绝不闪烁
        // 2) 跨项目/跨配置直接跳转（当前已可见）：瞬移到位不先灭再亮，零黑闪零飞越
        hl.setAttribute('data-instant', '1');
        applyBox(hl, next);
        if (!reducedMotion && !forceInstant && !wasVisible) {
          hl.setAttribute('data-visible', '0');
          void hl.offsetWidth;
          hl.removeAttribute('data-instant');
          hl.setAttribute('data-visible', '1');
        } else {
          hl.setAttribute('data-visible', '1');
          void hl.offsetWidth;
          hl.removeAttribute('data-instant');
        }
        lastRectByKey.set(key, next);
        lastScopeByKey.set(key, scope);
        return;
      }

      var dx = next.x - prev.x;
      var dy = next.y - prev.y;
      var dist = Math.hypot(dx, dy);

      // 无明显变化仅微调尺寸（例如窗口拖拽调宽），不做弹跳
      if (dist < 0.5 && Math.abs(next.w - prev.w) < 0.5 && Math.abs(next.h - prev.h) < 0.5) {
        if (!wasVisible) {
          hl.setAttribute('data-instant', '1');
          applyBox(hl, next);
          hl.setAttribute('data-visible', '1');
          void hl.offsetWidth;
          hl.removeAttribute('data-instant');
        }
        return;
      }

      // 容器 innerHTML 重建后滑块重生或跨屏远距离跳转：从上次位置或近距起跳点平滑滑入
      var start = prev;
      if (dist > MAX_SLIDE_DIST) {
        var scale = CLAMP_LEAD / dist;
        start = {
          x: next.x - dx * scale,
          y: next.y - dy * scale,
          w: next.w,
          h: next.h
        };
      }

      if (!wasVisible || dist > MAX_SLIDE_DIST) {
        hl.setAttribute('data-instant', '1');
        applyBox(hl, start);
        hl.setAttribute('data-visible', '1');
        requestAnimationFrame(function () {
          if (!hl.isConnected) return;
          hl.removeAttribute('data-instant');
          applyBox(hl, next);
        });
        lastRectByKey.set(key, next);
        lastScopeByKey.set(key, scope);
        return;
      }

      applyBox(hl, next);
      hl.setAttribute('data-visible', '1');
      lastRectByKey.set(key, next);
      lastScopeByKey.set(key, scope);
    }

    function schedule(instant) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(function () { update(!!instant); });
    }

    function attachObservers(el) {
      // 皮肤/页面入场动画（transform）播放期间量到的 rect 会带位移；动画/过渡结束后重测一次，
      // 把滑动高亮层对齐到真实按钮位置（否则激活胶囊会比按钮低 5~6px）。
      if (!animHandler) animHandler = function () { schedule(true); };
      try {
        el.addEventListener('animationend', animHandler, true);
        el.addEventListener('transitionend', animHandler, true);
      } catch (_) {}
      if (typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(function (records) {
          // 忽略指示器自身属性变动及插入指示器本身引起的 childList，防止自我二次触发导致抖动
          for (var i = 0; i < records.length; i++) {
            var r = records[i];
            if (r.target && r.target.classList && r.target.classList.contains('vl-slide-hl')) continue;
            if (r.type === 'childList') {
              var onlyHl = true;
              for (var a = 0; a < r.addedNodes.length; a++) {
                var an = r.addedNodes[a];
                if (!(an && an.classList && an.classList.contains('vl-slide-hl'))) { onlyHl = false; break; }
              }
              if (onlyHl) {
                for (var rm = 0; rm < r.removedNodes.length; rm++) {
                  var rn = r.removedNodes[rm];
                  if (!(rn && rn.classList && rn.classList.contains('vl-slide-hl'))) { onlyHl = false; break; }
                }
              }
              if (onlyHl) continue;
            }
            schedule(false);
            return;
          }
        });
        mo.observe(el, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['class', 'aria-pressed', 'aria-selected', 'style']
        });
      }
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(function () { schedule(true); });
        ro.observe(el);
      }
    }

    function detachObservers() {
      if (host && animHandler) {
        try {
          host.removeEventListener('animationend', animHandler, true);
          host.removeEventListener('transitionend', animHandler, true);
        } catch (_) {}
      }
      if (mo) { try { mo.disconnect(); } catch (_) {} mo = null; }
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
    }

    return {
      sync: function (instant) { schedule(!!instant); },
      destroy: function () { detachObservers(); if (rafId) cancelAnimationFrame(rafId); }
    };
  }

  var SPECS = [
    {
      key: 'sidebarTree',
      kind: 'list',
      getHost: function () { return document.getElementById('sidebarTree'); },
      activeSelector: '.tree-txt-item--active',
      getScope: function (_host, target) { return target.getAttribute('data-project') || ''; }
    },
    {
      key: 'dateBranches',
      kind: 'chip',
      getHost: function () { return document.getElementById('dateBranches') || document.getElementById('maskDateBranches'); },
      activeSelector: '.date-branch-btn--active',
      getScope: function (host) {
        var btns = host.querySelectorAll('.date-branch-btn');
        var parts = [];
        for (var i = 0; i < btns.length; i++) parts.push(btns[i].getAttribute('title') || btns[i].textContent || '');
        return parts.join('|');
      }
    },
    {
      key: 'sidebarSort',
      kind: 'tab',
      getHost: function () { return document.querySelector('.sidebar__sort'); },
      activeSelector: '.vl-tab[aria-pressed="true"]'
    },
    {
      key: 'centerToggles',
      kind: 'tab',
      getHost: function () { return document.querySelector('.center-top__toggles'); },
      activeSelector: '.vl-tab[aria-pressed="true"]'
    },
    {
      key: 'rightToggle',
      kind: 'tab',
      getHost: function () { return document.querySelector('.right-panel__toggle'); },
      activeSelector: '.vl-tab[aria-pressed="true"]'
    },
    {
      key: 'taskTabs',
      kind: 'tab',
      getHost: function () { return document.getElementById('taskTabs'); },
      activeSelector: '.vl-tab[aria-selected="true"]'
    }
  ];

  function syncAll(instant) {
    controllers.forEach(function (ctrl) { ctrl.sync(instant); });
  }

  function boot() {
    for (var i = 0; i < SPECS.length; i++) {
      var ctrl = createSlideTracker(SPECS[i]);
      controllers.set(SPECS[i].key, ctrl);
      ctrl.sync(true);
    }
    // 监听中心区整体重建（切 Batch/Mask 模式会替换 centerTop 内部 DOM）
    var centerTop = document.getElementById('centerTop');
    if (centerTop && typeof MutationObserver !== 'undefined') {
      new MutationObserver(function () {
        var c1 = controllers.get('dateBranches');
        var c2 = controllers.get('centerToggles');
        if (c1) c1.sync(false);
        if (c2) c2.sync(true);
      }).observe(centerTop, { childList: true });
    }
    document.addEventListener('vl:skin-refresh', function () { syncAll(true); });
    window.addEventListener('resize', function () { syncAll(true); });
    // 字体加载完成后对齐一次，避免字宽微变导致偏移
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { syncAll(true); }).catch(function () {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.VL_motion = { syncAll: syncAll };
})();
