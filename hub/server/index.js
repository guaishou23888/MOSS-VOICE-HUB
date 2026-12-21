'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const { loadConfig } = require('./config');
const { resolveAccessToken, tokenMatches } = require('./access-token');
const { EventRouter } = require('./event-router');
const { SessionRegistry } = require('./session-registry');
const { Relay } = require('./relay');
const { attachDelegationExecutor } = require('./delegation');
const { attachDeviceCommands } = require('./device-commands');
const { createModelRouter } = require('./router');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/**
 * 创建中转服务：同端口提供 client 静态页面 + /ws 中转通道。
 *
 * 访问控制：
 *  - 页面（index.html）：需 ?t=<令牌>，或已种下的 moss_t cookie（方便添加到主屏幕后直开）；
 *    服务时把令牌注入页面 meta，页面 JS 用它连 /ws。
 *  - /ws：必须带 ?t=<令牌>，校验通过才放行（上游 Key 只在服务端，靠这一步护住）。
 *  - 其余静态资源（js/css/图标）不含秘密，直接开放，否则页面内相对引用无法加载。
 */
function createRelayServer(configOverrides = {}, { logger = console } = {}) {
  const config = loadConfig(configOverrides);
  const token = resolveAccessToken(config);
  const router = new EventRouter({ logger });
  const registry = new SessionRegistry();

  // 语音中枢 Hub：委派执行通道（任务文件队列桥）+ 多模型路由器。
  // 两者都只做旁路订阅/按需调用，不改变 relay 的透明转发行为。
  const modelRouter = createModelRouter({
    configPath: config.routerConfigPath,
    usageLogPath: path.join(config.logsDir, 'usage.jsonl'),
    logger,
  });
  // P0 本机指令必须先于委派队列订阅：命中时标记 ctx.deviceHandled，委派不再入队。
  const deviceCommands = attachDeviceCommands({
    router,
    logger,
    auditLogPath: path.join(config.logsDir, 'device-commands.jsonl'),
  });
  const delegation = attachDelegationExecutor({ router, registry, tasksDir: config.tasksDir, logger });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const isIndex = url.pathname === '/' || url.pathname === '/index.html';

    if (isIndex) {
      const provided = url.searchParams.get('t') || parseCookies(req).moss_t;
      if (!tokenMatches(token, provided)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403: 访问令牌无效，请使用启动日志里打印的完整访问 URL。');
        return;
      }
      fs.readFile(path.join(config.clientDir, 'index.html'), 'utf8', (err, html) => {
        if (err) {
          res.writeHead(500);
          res.end('index.html missing');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME['.html'],
          'Cache-Control': 'no-store',
          'Set-Cookie': `moss_t=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=31536000`,
        });
        res.end(html.replaceAll('__ACCESS_TOKEN__', token));
      });
      return;
    }

    const rel = url.pathname.replace(/^\/+/, '');
    const filePath = path.join(config.clientDir, rel);
    if (!filePath.startsWith(config.clientDir)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' || !tokenMatches(token, url.searchParams.get('t'))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (browserWs) => {
    const relay = new Relay({ browserWs, config, router, registry, logger });
    relay.start();
  });

  return { server, wss, config, token, router, registry, delegation, deviceCommands, modelRouter };
}

function main() {
  const { server, config, token } = createRelayServer();
  server.listen(config.port, config.host, () => {
    console.log('MOSS-Live 手机中转已启动');
    console.log(`语音中枢 Hub 已就绪：委派任务队列 ${config.tasksDir}（inbox/outbox/archive），模型用量日志 ${config.logsDir}/usage.jsonl`);
    console.log('访问 URL（手机/浏览器打开，令牌请勿外传）：');
    console.log(`  http://${config.host}:${config.port}/?t=${token}`);
    if (!config.apiKey) {
      console.warn('警告：未设置 MOSS_API_KEY，页面能打开但无法建立会话。');
      console.warn('请复制 .env.example 为 .env 填入 Key，或：MOSS_API_KEY=xxx npm start');
    }
    console.log(`上游：${config.upstreamUrl}`);
  });
}

if (require.main === module) main();

module.exports = { createRelayServer };
