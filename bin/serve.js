#!/usr/bin/env node
/* 极简静态服务器：用于打开行场恢复面板。
 * 用法：node bin/serve.js [--port 5173]
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
};

function parsePort(argv) {
  const i = argv.indexOf('--port');
  return i >= 0 ? Number(argv[i + 1]) : Number(process.env.PORT || 5173);
}

const port = parsePort(process.argv.slice(2));

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let target = path.join(ROOT, urlPath === '/' ? 'app/index.html' : urlPath);
  // 防目录穿越
  if (!target.startsWith(ROOT + path.sep) && target !== ROOT) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.stat(target, (err, st) => {
    if (!err && st.isDirectory()) target = path.join(target, 'index.html');
    fs.readFile(target, (err2, data) => {
      if (err2) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('未找到 ' + urlPath); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(target)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    });
  });
});

server.listen(port, () => {
  console.log('行场恢复面板: http://localhost:' + port + '/');
  console.log('文档:        http://localhost:' + port + '/docs/line-recovery.html');
});
