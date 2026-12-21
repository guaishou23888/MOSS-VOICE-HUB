'use strict';

const WebSocket = require('ws');
const { parseTextFrame } = require('./event-router');

let connSeq = 0;

/**
 * 单条浏览器连接 <-> 单条上游连接的透明中转。
 *
 * - 文本帧、二进制帧原样双向转发；上游未 open 前，浏览器来的帧先排队。
 * - 文本帧会顺带解析并交给 EventRouter 分发（观察/未来委派注入），
 *   路由失败不影响转发。
 * - 任一侧关闭/出错，另一侧随之关闭。
 */
class Relay {
  constructor({ browserWs, config, router, registry, logger = console }) {
    this.browserWs = browserWs;
    this.config = config;
    this.router = router;
    this.registry = registry;
    this.logger = logger;
    this.connId = `conn-${++connSeq}`;
    this.record = registry.create(this.connId);
    this.upstream = null;
    this.pendingUp = []; // 上游 open 前排队的浏览器帧
    this.closed = false;
  }

  start() {
    const { config } = this;
    this.record.ctx = {
      sendUp: (obj) => this.sendUpstreamText(obj),
      sendDown: (obj) => this.sendBrowserText(obj),
    };

    if (!config.apiKey) {
      this.logger.error('[relay] MOSS_API_KEY 未设置，拒绝建连');
      this.sendBrowserText({
        action: 'relay.error',
        data: { code: 'missing_api_key', message: '服务端未配置 MOSS_API_KEY' },
      });
      this.browserWs.close(1011, 'missing api key');
      this.registry.remove(this.connId);
      return;
    }

    const upstream = new WebSocket(config.upstreamUrl, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
    });
    this.upstream = upstream;

    upstream.on('open', () => {
      this.logger.log(`[relay ${this.connId}] upstream connected`);
      const queued = this.pendingUp.splice(0);
      for (const frame of queued) upstream.send(frame.data, { binary: frame.binary });
    });

    upstream.on('message', (data, isBinary) => {
      if (this.closed) return;
      if (!isBinary) this.observe('down', data.toString('utf8'));
      if (this.browserWs.readyState === WebSocket.OPEN) {
        this.browserWs.send(data, { binary: isBinary });
      }
    });

    upstream.on('close', (code, reason) => {
      this.logger.log(`[relay ${this.connId}] upstream closed ${code} ${reason || ''}`);
      this.shutdown(() => {
        if (this.browserWs.readyState === WebSocket.OPEN || this.browserWs.readyState === WebSocket.CONNECTING) {
          this.browserWs.close(code === 1000 ? 1000 : 1011, 'upstream closed');
        }
      });
    });

    upstream.on('error', (err) => {
      this.logger.error(`[relay ${this.connId}] upstream error:`, err.message);
    });

    this.browserWs.on('message', (data, isBinary) => {
      if (this.closed) return;
      if (!isBinary) {
        const text = data.toString('utf8');
        this.observe('up', text);
        // device.* 是 Hub<->App 的本机指令通道（P0 原生直达），不进 MOSS 上游，
        // 否则上游会因未知 action 报错。
        const parsed = parseTextFrame(text);
        if (parsed && parsed.action.startsWith('device.')) return;
      }
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary: isBinary });
      } else if (upstream.readyState === WebSocket.CONNECTING) {
        this.pendingUp.push({ data, binary: isBinary });
      }
    });

    this.browserWs.on('close', () => {
      this.logger.log(`[relay ${this.connId}] browser closed`);
      this.shutdown(() => {
        if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
          upstream.close(1000);
        }
      });
    });

    this.browserWs.on('error', (err) => {
      this.logger.error(`[relay ${this.connId}] browser error:`, err.message);
    });
  }

  observe(direction, text) {
    const message = parseTextFrame(text);
    if (!message) return;
    this.registry.observe(this.record, direction, message);
    this.router.dispatch({
      direction,
      action: message.action,
      data: direction === 'down' ? message.data : message,
      raw: message,
      session: this.record,
      sendUp: this.record.ctx.sendUp,
      sendDown: this.record.ctx.sendDown,
    });
  }

  sendUpstreamText(obj) {
    const text = JSON.stringify(obj);
    if (this.upstream && this.upstream.readyState === WebSocket.OPEN) {
      this.upstream.send(text);
    } else if (this.upstream && this.upstream.readyState === WebSocket.CONNECTING) {
      this.pendingUp.push({ data: Buffer.from(text), binary: false });
    }
  }

  sendBrowserText(obj) {
    if (this.browserWs.readyState === WebSocket.OPEN) {
      this.browserWs.send(JSON.stringify(obj));
    }
  }

  shutdown(after) {
    if (this.closed) return;
    this.closed = true;
    this.registry.remove(this.connId);
    after && after();
  }
}

module.exports = { Relay };
