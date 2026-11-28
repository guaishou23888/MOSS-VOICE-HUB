'use strict';

const { WebSocketServer } = require('ws');

/**
 * 按官方文档事件流造的假上游（wss://api.mosi.cn/v1/realtime 的替身）：
 *  - 记录握手 Authorization 头与收到的全部消息（文本解析为对象、二进制记大小）；
 *  - 收到 attach_session 后由测试决定何时回 session_attached；
 *  - 可按 started -> (context + 二进制) * n -> done 的顺序下发一条语音回复；
 *  - 可下发 response.audio.stop 模拟打断。
 */
class MockUpstream {
  constructor() {
    this.wss = new WebSocketServer({ port: 0 });
    this.messages = []; // {type:'text', obj} | {type:'binary', size}
    this.binaryFrames = [];
    this.authHeader = null;
    this.socket = null;
    this.waiters = [];
  }

  async start() {
    await new Promise((res) => this.wss.on('listening', res));
    this.port = this.wss.address().port;
    this.wss.on('connection', (ws, req) => {
      this.authHeader = req.headers.authorization || null;
      this.socket = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.from(data);
          this.binaryFrames.push(buf);
          this.messages.push({ type: 'binary', size: buf.length });
        } else {
          this.messages.push({ type: 'text', obj: JSON.parse(data.toString('utf8')) });
        }
        const waiters = this.waiters.splice(0);
        waiters.forEach((fn) => fn());
      });
    });
    return this;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}/v1/realtime?model=moss-live-1.0`;
  }

  textActions() {
    return this.messages.filter((m) => m.type === 'text').map((m) => m.obj.action);
  }

  /** 等待满足 pred 的消息出现（已到达的立即返回） */
  waitFor(pred, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MockUpstream.waitFor 超时')), timeoutMs);
      const check = () => {
        const hit = this.messages.find(pred);
        if (hit) {
          clearTimeout(timer);
          resolve(hit);
        } else {
          this.waiters.push(check);
        }
      };
      check();
    });
  }

  sendText(obj) {
    this.socket.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    this.socket.send(buf);
  }

  /** 模拟会话建立成功 */
  sendAttached(sessionId = 'mock-session-1') {
    this.sendText({
      action: 'session_attached',
      data: { session_id: sessionId, delegation: 'none' },
    });
  }

  /** 模拟一条完整语音回复：started -> 每 chunk 先 context 后二进制 -> done */
  sendAudioReply({ runId, turnId, chunkSamples }) {
    this.sendText({ action: 'response.audio.started', data: { run_id: runId, turn_id: turnId } });
    chunkSamples.forEach((samples, i) => {
      this.sendText({
        action: 'response.audio.context',
        data: { run_id: runId, turn_id: turnId, chunk_id: `chunk-${i + 1}` },
      });
      this.sendBinary(Buffer.alloc(samples * 2, i + 1));
    });
    this.sendText({ action: 'response.audio.done', data: { run_id: runId, turn_id: turnId } });
  }

  /** 模拟打断 */
  sendAudioStop(runId, turnId) {
    this.sendText({ action: 'response.audio.stop', data: { run_id: runId, turn_id: turnId } });
  }

  async close() {
    if (this.socket) this.socket.terminate();
    await new Promise((res) => this.wss.close(res));
  }
}

module.exports = { MockUpstream };
