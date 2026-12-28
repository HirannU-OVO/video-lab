// Video Lab — 皮肤运行时：行为层注册表、按清单加载行为脚本、切换编排与生命周期契约
// 契约：皮肤可通过 VL_SkinRuntime.register(id, { apply(), dispose() }) 注册可选行为模块；
// apply 记下自身对 DOM 的修改，dispose 还原这些修改（含内联样式、注入的 <style>、加在 body 上的类与属性），
// 且不撤销皮肤存活期间业务层写入的无关状态。切换皮肤时先 dispose 旧模块并还原其改动、再 apply 新模块。
'use strict';
(function () {
  var MODS = {};
  var current = null; // { id, mod, snapshot, owned }
  // 与 skins/skins.json 一致的兜底清单：preload 注入 __VL_SKINS__ 时优先用它，
  // 否则脚本加载即异步 fetch 清单，未回包前仍可同步读取（彻底消除同步 XHR）
  var DEFAULT_SKINS = [
    { id: 'white_blue', label: '浅色', bg: '#F5F5F5', theme: '#4B3FE3' },
    { id: 'Black_Orange', label: '深色', bg: '#111113', theme: '#FF6600' },
    { id: 'Maid_Atelier', label: '深海女仆', bg: '#0e1d49', theme: '#c5a468', js: 'skins/Maid_Atelier.js' }
  ];
  var injected = (typeof window !== 'undefined') && Array.isArray(window.__VL_SKINS__) && window.__VL_SKINS__.length ? window.__VL_SKINS__ : null;
  var manifest = injected ? injected.slice() : DEFAULT_SKINS.slice();
  if (!injected && typeof fetch === 'function') {
    fetch('skins/skins.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
      var list = data && data.skins;
      if (Array.isArray(list) && list.length) manifest = list;
    }).catch(function () {});
  }
  var pending = {};   // id → 等待脚本加载完成的回调队列
  var epoch = 0;      // 应用代次：等待脚本加载期间再次切换 / 销毁时，过期回调不再生效

  function safe(fn, label) {
    try { fn(); } catch (e) { console.error('[skin:' + label + ']', e); }
  }

  function styleValue(style, prop) {
    return style.getPropertyValue(prop) + '\u0001' + style.getPropertyPriority(prop);
  }
  function splitStyleValue(v) {
    var i = String(v || '').indexOf('\u0001');
    return i < 0 ? [String(v || ''), ''] : [String(v).slice(0, i), String(v).slice(i + 1)];
  }

  // 记录当前 DOM 状态（body 类 / 属性 / 内联样式与 head 内 <style> 引用）
  function takeSnapshot() {
    var doc = document;
    var snap = {
      skinAttr: doc.documentElement ? doc.documentElement.getAttribute('data-skin') : null,
      bodyClasses: [],
      bodyHasStyle: false,
      bodyAttrs: {},
      bodyStyles: {},
      headStyles: []
    };
    if (doc.body) {
      var cls = String(doc.body.className || '').split(/\s+/);
      for (var i = 0; i < cls.length; i++) if (cls[i]) snap.bodyClasses.push(cls[i]);
      snap.bodyHasStyle = doc.body.hasAttribute('style');
      for (var j = 0; j < doc.body.attributes.length; j++) {
        var a = doc.body.attributes[j];
        if (a.name === 'class' || a.name === 'style') continue;
        snap.bodyAttrs[a.name] = a.value;
      }
      for (var s = 0; s < doc.body.style.length; s++) {
        var prop = doc.body.style[s];
        snap.bodyStyles[prop] = styleValue(doc.body.style, prop);
      }
    }
    if (doc.head) {
      var styles = doc.head.querySelectorAll('style');
      for (var k = 0; k < styles.length; k++) snap.headStyles.push(styles[k]);
    }
    return snap;
  }

  // 对比 apply 前后的状态，只记录皮肤实际新增 / 修改 / 删除的资源
  function diffSnapshot(pre, post) {
    var owned = {
      addedClasses: [], removedClasses: [],
      addedAttrs: {}, changedAttrs: {}, removedAttrs: {},
      addedStyles: {}, changedStyles: {}, removedStyles: {},
      addedHeadStyles: []
    };
    var i;
    for (i = 0; i < post.bodyClasses.length; i++) if (pre.bodyClasses.indexOf(post.bodyClasses[i]) < 0) owned.addedClasses.push(post.bodyClasses[i]);
    for (i = 0; i < pre.bodyClasses.length; i++) if (post.bodyClasses.indexOf(pre.bodyClasses[i]) < 0) owned.removedClasses.push(pre.bodyClasses[i]);
    Object.keys(post.bodyAttrs).forEach(function (name) {
      if (!(name in pre.bodyAttrs)) owned.addedAttrs[name] = post.bodyAttrs[name];
      else if (pre.bodyAttrs[name] !== post.bodyAttrs[name]) owned.changedAttrs[name] = { before: pre.bodyAttrs[name], after: post.bodyAttrs[name] };
    });
    Object.keys(pre.bodyAttrs).forEach(function (name) {
      if (!(name in post.bodyAttrs)) owned.removedAttrs[name] = pre.bodyAttrs[name];
    });
    Object.keys(post.bodyStyles).forEach(function (prop) {
      if (!(prop in pre.bodyStyles)) owned.addedStyles[prop] = post.bodyStyles[prop];
      else if (pre.bodyStyles[prop] !== post.bodyStyles[prop]) owned.changedStyles[prop] = { before: pre.bodyStyles[prop], after: post.bodyStyles[prop] };
    });
    Object.keys(pre.bodyStyles).forEach(function (prop) {
      if (!(prop in post.bodyStyles)) owned.removedStyles[prop] = pre.bodyStyles[prop];
    });
    for (i = 0; i < post.headStyles.length; i++) if (pre.headStyles.indexOf(post.headStyles[i]) < 0) owned.addedHeadStyles.push(post.headStyles[i]);
    return owned;
  }

  // 只撤销皮肤自身创建或修改的资源；运行期间业务层写入的无关状态保持不动
  function restoreOwned(snap, owned) {
    var doc = document;
    if (!snap || !owned) return;

    // 1. documentElement 的 data-skin 属性
    if (doc.documentElement) {
      if (snap.skinAttr !== null && snap.skinAttr !== undefined) doc.documentElement.setAttribute('data-skin', snap.skinAttr);
      else doc.documentElement.removeAttribute('data-skin');
    }

    if (doc.body) {
      // 2. body 类名：仅移除皮肤新增的类、恢复皮肤移除的类
      for (var i = 0; i < owned.addedClasses.length; i++) doc.body.classList.remove(owned.addedClasses[i]);
      for (var j = 0; j < owned.removedClasses.length; j++) doc.body.classList.add(owned.removedClasses[j]);

      // 3. body 属性：仅还原皮肤改动过的属性，且当前值仍与皮肤应用后一致
      Object.keys(owned.addedAttrs).forEach(function (name) {
        if (doc.body.getAttribute(name) === owned.addedAttrs[name]) doc.body.removeAttribute(name);
      });
      Object.keys(owned.changedAttrs).forEach(function (name) {
        var c = owned.changedAttrs[name];
        if (doc.body.getAttribute(name) === c.after) doc.body.setAttribute(name, c.before);
      });
      Object.keys(owned.removedAttrs).forEach(function (name) {
        if (!doc.body.hasAttribute(name)) doc.body.setAttribute(name, owned.removedAttrs[name]);
      });

      // 4. body 内联样式：仅撤销皮肤改动过的属性
      Object.keys(owned.addedStyles).forEach(function (prop) {
        if (styleValue(doc.body.style, prop) === owned.addedStyles[prop]) doc.body.style.removeProperty(prop);
      });
      Object.keys(owned.changedStyles).forEach(function (prop) {
        var c = owned.changedStyles[prop];
        if (styleValue(doc.body.style, prop) === c.after) {
          var b = splitStyleValue(c.before);
          doc.body.style.setProperty(prop, b[0], b[1]);
        }
      });
      Object.keys(owned.removedStyles).forEach(function (prop) {
        if (!doc.body.style.getPropertyValue(prop)) {
          var r = splitStyleValue(owned.removedStyles[prop]);
          doc.body.style.setProperty(prop, r[0], r[1]);
        }
      });
      if (!snap.bodyHasStyle && doc.body.style.length === 0 && doc.body.hasAttribute('style')) {
        doc.body.removeAttribute('style');
      }
    }

    // 5. 清理皮肤注入的装饰 DOM 元素
    var injected = doc.querySelectorAll('[data-skin-owner], [data-skin-chrome]');
    for (var m = 0; m < injected.length; m++) {
      if (injected[m].parentNode) injected[m].parentNode.removeChild(injected[m]);
    }

    // 6. 清理皮肤在 head 中新增的 <style>
    for (var n = 0; n < owned.addedHeadStyles.length; n++) {
      var s = owned.addedHeadStyles[n];
      if (s && s.parentNode) s.parentNode.removeChild(s);
    }
    if (doc.head) {
      var marked = doc.head.querySelectorAll('style[data-skin-owner], style[data-skin-chrome]');
      for (var p = 0; p < marked.length; p++) {
        if (marked[p].parentNode) marked[p].parentNode.removeChild(marked[p]);
      }
    }
  }

  // 清单读取（无同步 XHR）：preload 注入或异步 fetch 刷新，未回包前使用内置默认清单
  function skins() { return manifest; }

  // 按需加载某皮肤的行为脚本（清单没写 js 就直接回调）
  function ensureBehavior(id, cb) {
    var ent = null;
    var list = skins();
    for (var i = 0; i < list.length; i++) { if (list[i] && list[i].id === id) { ent = list[i]; break; } }
    if (!ent || !ent.js) { cb(); return; }
    if (MODS[id]) { cb(); return; }                 // 已注册（脚本已执行完）
    var tag = 'script[data-skin-behavior="' + id + '"]';
    if (pending[id]) { pending[id].push(cb); return; }
    if (document.querySelector(tag)) { pending[id] = [cb]; return; }
    pending[id] = [cb];
    var el = document.createElement('script');
    el.src = ent.js;
    el.setAttribute('data-skin-behavior', id);
    var done = function () {
      var q = pending[id] || [];
      delete pending[id];
      for (var k = 0; k < q.length; k++) safe(q[k], 'load:' + id);
    };
    el.onload = done;
    el.onerror = function () { console.error('[skin] 行为脚本加载失败: ' + ent.js); done(); };
    document.head.appendChild(el);
  }

  function disposeCurrent() {
    if (!current) return;
    var cur = current;
    current = null;
    if (cur.mod && cur.mod.dispose) {
      safe(function () { cur.mod.dispose(); }, 'dispose:' + cur.id);
    }
    if (cur.snapshot && cur.owned) {
      restoreOwned(cur.snapshot, cur.owned);
    }
  }

  function applyNow(id, prevSkinAttr) {
    if (current && current.id === id) return;
    if (current) disposeCurrent();
    var mod = MODS[id];
    if (mod && mod.disposeLocal) safe(function () { mod.disposeLocal(); }, 'disposeLocal:' + id);
    var pre = takeSnapshot();
    if (prevSkinAttr !== undefined) pre.skinAttr = prevSkinAttr;
    if (document.documentElement) document.documentElement.setAttribute('data-skin', id);
    current = { id: id, mod: mod || null, snapshot: pre, owned: null };
    if (mod) safe(function () { mod.apply(); }, 'apply:' + id);
    current.owned = diffSnapshot(pre, takeSnapshot());
  }

  var runtime = {
    register: function (id, mod) { MODS[id] = mod; },

    // 切换皮肤行为：id 为最终生效的皮肤 id（行为脚本按需加载后再生效）
    sync: function (id, cb) {
      var token = ++epoch;
      ensureBehavior(id, function () {
        if (token !== epoch) return;
        applyNow(id);
        if (typeof cb === 'function') cb();
      });
    },

    // 契约 API：显式应用皮肤（设置属性 + 注入行为）并记录快照
    apply: function (id, cb) {
      return new Promise(function (resolve) {
        disposeCurrent();
        var prevSkin = document.documentElement ? document.documentElement.getAttribute('data-skin') : null;
        if (document.documentElement) document.documentElement.setAttribute('data-skin', id);
        var token = ++epoch;
        ensureBehavior(id, function () {
          if (token !== epoch) {
            if (document.documentElement && !current && document.documentElement.getAttribute('data-skin') === id) {
              if (prevSkin !== null && prevSkin !== undefined) document.documentElement.setAttribute('data-skin', prevSkin);
              else document.documentElement.removeAttribute('data-skin');
            }
            resolve();
            return;
          }
          applyNow(id, prevSkin);
          if (typeof cb === 'function') safe(cb, 'apply-cb:' + id);
          resolve();
        });
      });
    },

    // 契约 API：显式销毁指定皮肤并完全还原 DOM
    dispose: function (id) {
      if (id && current && current.id !== id) return;
      epoch++;
      disposeCurrent();
    },

    disposeAll: function () {
      epoch++;
      disposeCurrent();
    },

    isActive: function (id) { return current !== null && current.id === id; },

    // 供调试/守门使用：当前清单
    list: function () { return skins().slice(); },

    // 供守门获取当前活跃状态与快照
    getCurrent: function () { return current; }
  };

  window.VL_SkinRuntime = runtime;
})();
