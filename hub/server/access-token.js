'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

/**
 * 页面访问令牌：优先用配置里给定的（ACCESS_TOKEN 环境变量），
 * 否则首次启动随机生成并写入 token 文件（0600），重启后保持不变。
 */
function resolveAccessToken(config) {
  if (config.accessToken) return config.accessToken;
  try {
    const existing = fs.readFileSync(config.tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {
    /* 文件不存在则生成 */
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(config.tokenFile, token + '\n', { mode: 0o600 });
  return token;
}

function tokenMatches(expected, provided) {
  if (!expected || !provided) return false;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(provided));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { resolveAccessToken, tokenMatches };
