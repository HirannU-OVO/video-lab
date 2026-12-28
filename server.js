// -*- coding: utf-8 -*-
// Video Lab — 极薄本机运维 HTTP 控制服务
// 仅绑定 127.0.0.1，供 D盘打包.ps1 / Preview打包.ps1 / 替换本机实例.ps1 做软暂停、自动续跑与版本校验。
// 浏览器端完整 UI 已退役：此处不托管静态资源、不做 SSE 广播，只保留 6 个运维控制口。
'use strict';

const http = require('http');
const crypto = require('crypto');

// 请求体为 JSON 数组参数；返回 { ok: true, data } / { ok: false, error }
const OPS_POST_ROUTES = {
  list_tasks: (api) => api.snapshotTasks(),
  pause_task: (api, args) => api.pauseTask(args[0]),
  continue_replica: async (api, args) => await api.continueReplica(args[0]),
  resume_task: (api, args) => api.resumeTask(args[0]),
  get_app_version: (api, args, opts) => (opts && typeof opts.getAppVersion === 'function' ? opts.getAppVersion() : ''),
};

function startHttpServer(opts = {}) {
  const api = opts.api || {};
  const httpPort = opts.httpPort || 9527;
  // 固定 token 由 main.js 传入（与 settings.db 中 scope='app' / key='http_token' 一致）
  const httpToken = (typeof opts.httpToken === 'string' && opts.httpToken) || crypto.randomBytes(16).toString('hex');
  const appVersion = () => (opts && typeof opts.getAppVersion === 'function' ? opts.getAppVersion() : '');

  function checkToken(req) {
    let qToken = '';
    try { qToken = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch (e) {}
    const hToken = req.headers['x-token'] || '';
    return !!(qToken && qToken === httpToken) || !!(hToken && hToken === httpToken);
  }

  function sendJson(res, status, obj) {
    if (res.writableEnded) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    // 运维最小公开原则：健康检查同样要 token
    if (!checkToken(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, data: { status: 'ok', version: appVersion() } });
      return;
    }
    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const channel = pathname.slice('/api/'.length);
      const handler = OPS_POST_ROUTES[channel];
      if (!handler) {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 1024 * 1024) req.destroy();
      });
      req.on('error', () => { if (!res.writableEnded) sendJson(res, 400, { ok: false, error: 'bad request' }); });
      req.on('end', () => {
        let args = [];
        try { args = body ? JSON.parse(body) : []; } catch (e) { args = []; }
        if (!Array.isArray(args)) args = [args];
        Promise.resolve().then(() => handler(api, args, opts)).then((data) => {
          sendJson(res, 200, { ok: true, data: data === undefined ? null : data });
        }).catch((err) => {
          sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
        });
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  });

  let started = false;
  let actualPort = httpPort;
  return new Promise((resolve) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !started) {
        // 端口被占用：沿用原策略 +1 重试最多 10 次
        server.close();
        let tryPort = httpPort + 1;
        let attempts = 0;
        function tryNext() {
          if (attempts >= 10) {
            resolve({ server, ok: false, error: '端口 ' + httpPort + '-' + (httpPort + 10) + ' 均被占用' });
            return;
          }
          const tmp = http.createServer();
          tmp.on('error', () => { attempts++; tryPort++; tmp.close(); tryNext(); });
          tmp.listen(tryPort, '127.0.0.1', () => { tmp.close(); actualPort = tryPort; doListen(); });
        }
        tryNext();
      } else {
        resolve({ server, ok: false, error: String(err.message || err) });
      }
    });
    function doListen() {
      server.listen(actualPort, '127.0.0.1', () => {
        started = true;
        resolve({
          server,
          ok: true,
          port: actualPort,
          token: httpToken,
          url: 'http://127.0.0.1:' + actualPort,
          close: () => new Promise((r) => { try { server.close(() => r()); } catch (e) { r(); } }),
        });
      });
    }
    doListen();
  });
}

module.exports = { startHttpServer };
