'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const WebSocket = require('ws');

const { createRelayServer } = require('../server/index');
const { MockUpstream } = require('./mock-upstream');

const silentLogger = { log() {}, warn() {}, error() {} };

function httpGet(port, pathWithQuery) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathWithQuery }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

async function setup(t) {
  const mock = await new MockUpstream().start();
  const relay = createRelayServer(
    {
      host: '127.0.0.1',
      port: 0,
      apiKey: 'test-key',
      upstreamUrl: mock.url,
      accessToken: 'test-token',
    },
    { logger: silentLogger }
  );
  await new Promise((res) => relay.server.listen(0, '127.0.0.1', res));
  const port = relay.server.address().port;
  t.after(async () => {
    relay.wss.clients.forEach((c) => c.terminate());
    await new Promise((res) => relay.server.close(res));
    await mock.close();
  });
  return { mock, relay, port };
}

test('页面令牌校验：无令牌 403，带令牌 200 且令牌被注入页面', async (t) => {
  const { port } = await setup(t);
  const denied = await httpGet(port, '/');
  assert.equal(denied.status, 403);
  const ok = await httpGet(port, '/?t=test-token');
  assert.equal(ok.status, 200);
  assert.match(ok.body, /<meta name="access-token" content="test-token">/);
});

test('WS 令牌错误时拒绝建连', async (t) => {
  const { port } = await setup(t);
  const outcome = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?t=wrong`);
    const timer = setTimeout(() => resolve('timeout'), 3000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve('opened');
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve('error');
    });
  });
  assert.equal(outcome, 'error');
});

test('会话流程：attach 转发与鉴权头、双向文本/二进制透明转发、事件顺序', async (t) => {
  const { mock, port } = await setup(t);

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?t=test-token`);
  t.after(() => client.terminate());

  const receivedText = [];
  const receivedBinary = [];
  client.on('message', (data, isBinary) => {
    if (isBinary) receivedBinary.push(Buffer.from(data));
    else receivedText.push(JSON.parse(data.toString('utf8')));
  });
  await new Promise((res, rej) => {
    client.on('open', res);
    client.on('error', rej);
  });

  // 1) attach_session 应原样转发到上游，且握手带 Bearer Key
  client.send(JSON.stringify({ action: 'attach_session', session_id: null }));
  await mock.waitFor((m) => m.type === 'text' && m.obj.action === 'attach_session');
  assert.equal(mock.authHeader, 'Bearer test-key');

  // 2) 上游回 session_attached，浏览器应收到且 session_id 一致
  mock.sendAttached('sess-42');
  await new Promise((res) => {
    const iv = setInterval(() => {
      if (receivedText.some((m) => m.action === 'session_attached')) {
        clearInterval(iv);
        res();
      }
    }, 10);
  });
  const attached = receivedText.find((m) => m.action === 'session_attached');
  assert.equal(attached.data.session_id, 'sess-42');

  // 3) mic_state + 一帧上行音频（16k PCM 40ms = 1280 字节）应转发到上游
  client.send(JSON.stringify({ action: 'mic_state', enabled: true }));
  client.send(Buffer.alloc(1280, 7));
  await mock.waitFor((m) => m.type === 'binary');
  const actions = mock.textActions();
  assert.ok(actions.indexOf('attach_session') < actions.indexOf('mic_state'), 'attach 必须先于 mic_state');
  assert.equal(mock.binaryFrames[0].length, 1280);

  // 4) 上游下发一条两 chunk 的回复，浏览器应按序收到文本事件与二进制
  mock.sendAudioReply({ runId: 'run-1', turnId: 'turn-1', chunkSamples: [480, 960] });
  await new Promise((res) => {
    const iv = setInterval(() => {
      if (receivedBinary.length >= 2 && receivedText.some((m) => m.action === 'response.audio.done')) {
        clearInterval(iv);
        res();
      }
    }, 10);
  });
  assert.deepEqual(receivedBinary.map((b) => b.length), [960, 1920]);
  const downActions = receivedText.map((m) => m.action);
  assert.ok(downActions.indexOf('response.audio.started') < downActions.indexOf('response.audio.context'));
  assert.ok(downActions.indexOf('response.audio.context') < downActions.indexOf('response.audio.done'));

  // 5) 浏览器发回的回执事件也应透明转发到上游
  client.send(
    JSON.stringify({ action: 'playback.chunk.completed', run_id: 'run-1', turn_id: 'turn-1', chunk_id: 'chunk-1' })
  );
  await mock.waitFor((m) => m.type === 'text' && m.obj.action === 'playback.chunk.completed');

  // 6) 打断事件下发
  mock.sendAudioStop('run-1', 'turn-1');
  await new Promise((res) => {
    const iv = setInterval(() => {
      if (receivedText.some((m) => m.action === 'response.audio.stop')) {
        clearInterval(iv);
        res();
      }
    }, 10);
  });
});

test('P0 本机指令：字幕命中派发 device.command，结果不进上游且回播', async (t) => {
  const { mock, port } = await setup(t);
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?t=test-token`);
  t.after(() => client.terminate());
  const received = [];
  client.on('message', (data, isBinary) => {
    if (!isBinary) received.push(JSON.parse(data.toString('utf8')));
  });
  await new Promise((res, rej) => {
    client.on('open', res);
    client.on('error', rej);
  });
  client.send(JSON.stringify({ action: 'attach_session', session_id: null, delegation: { type: 'client' } }));
  await mock.waitFor((m) => m.type === 'text' && m.obj.action === 'attach_session');
  mock.sendAttached('sess-p0');

  // 用户说「打开手电筒」-> 上游下发字幕定稿 -> Hub 应向 App 派发 device.command
  mock.sendText({ action: 'input.transcript.done', data: { text: '打开手电筒' } });
  await new Promise((res) => {
    const iv = setInterval(() => {
      if (received.some((m) => m.action === 'device.command')) {
        clearInterval(iv);
        res();
      }
    }, 10);
  });
  const cmd = received.find((m) => m.action === 'device.command');
  assert.equal(cmd.data.action, 'flashlight');
  assert.equal(cmd.data.params.on, true);

  // App 回结果：Hub 拦截不转发上游，并下发 device.speak 播报
  client.send(JSON.stringify({
    action: 'device.command.result',
    data: { id: cmd.data.id, ok: true, text: '手电筒已打开' },
  }));
  await new Promise((res) => {
    const iv = setInterval(() => {
      if (received.some((m) => m.action === 'device.speak')) {
        clearInterval(iv);
        res();
      }
    }, 10);
  });
  assert.equal(received.find((m) => m.action === 'device.speak').data.text, '手电筒已打开');
  assert.ok(!mock.textActions().includes('device.command.result'), 'device.* 不得进上游');
});
