'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 极简 .env 加载（不引入 dotenv 依赖）：只补充尚未设置的环境变量。
function loadDotEnv(envPath) {
  try {
    const text = fs.readFileSync(envPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    /* 没有 .env 文件时忽略，全部走真实环境变量 */
  }
}

function loadConfig(overrides = {}) {
  const rootDir = path.join(__dirname, '..');
  loadDotEnv(path.join(rootDir, '.env'));

  const model = overrides.model || process.env.MOSS_MODEL || 'moss-live-1.0';
  const upstreamUrl =
    overrides.upstreamUrl ||
    process.env.MOSS_UPSTREAM_URL ||
    `wss://api.mosi.cn/v1/realtime?model=${encodeURIComponent(model)}`;

  return {
    rootDir,
    host: overrides.host || process.env.HOST || '127.0.0.1',
    port: overrides.port !== undefined ? overrides.port : Number(process.env.PORT || 8787),
    apiKey: overrides.apiKey !== undefined ? overrides.apiKey : process.env.MOSS_API_KEY || '',
    model,
    upstreamUrl,
    accessToken: overrides.accessToken || process.env.ACCESS_TOKEN || '',
    tokenFile: path.join(__dirname, '.access-token'),
    clientDir: path.join(rootDir, 'client'),
    // 语音中枢 Hub：委派任务文件队列与用量日志（都在服务端本地，不对外）
    tasksDir: overrides.tasksDir || path.join(rootDir, 'tasks'),
    logsDir: overrides.logsDir || path.join(rootDir, 'logs'),
    routerConfigPath:
      overrides.routerConfigPath || process.env.ROUTER_CONFIG || path.join(__dirname, 'router.config.json'),
  };
}

module.exports = { loadConfig, loadDotEnv };
