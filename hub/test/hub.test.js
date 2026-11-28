'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventRouter } = require('../server/event-router');
const { SessionRegistry } = require('../server/session-registry');
const { attachDelegationExecutor, truncateForReturn } = require('../server/delegation');
const { createModelRouter } = require('../server/router');

const silentLogger = { log() {}, warn() {}, error() {} };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-hub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 造一个已注册会话的 registry 记录，sendUp 捕获发往上游的消息。 */
function fakeSession(registry, { connId = 'conn-1', sessionId = 'sess-1' } = {}) {
  const record = registry.create(connId);
  record.sessionId = sessionId;
  const sent = [];
  record.ctx = { sendUp: (obj) => sent.push(obj), sendDown: () => {} };
  return { record, sent };
}

function dispatchDown(router, record, action, data) {
  router.dispatch({
    direction: 'down',
    action,
    data,
    raw: { action, data },
    session: record,
    sendUp: record.ctx.sendUp,
    sendDown: record.ctx.sendDown,
  });
}

function listJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
}

function setupDelegation(t, opts = {}) {
  const tasksDir = path.join(tmpDir(t), 'tasks');
  const router = new EventRouter({ logger: silentLogger });
  const registry = new SessionRegistry();
  const hub = attachDelegationExecutor({
    router,
    registry,
    tasksDir,
    pollIntervalMs: 60_000, // 测试里手动 pollNow，避免时序抖动
    logger: silentLogger,
    ...opts,
  });
  t.after(() => hub.close());
  return { tasksDir, router, registry, hub };
}

// ---------- 委派通道：落盘 -> 回传 ----------

test('委派任务：session.delegation.created 落盘为 inbox 记录，outbox 结果经 commentary.append 回传并归档', (t) => {
  const { tasksDir, router, registry, hub } = setupDelegation(t);
  const { record, sent } = fakeSession(registry);

  dispatchDown(router, record, 'session.delegation.created', {
    delegation: {
      id: 'dlg-1',
      objective: '查一下今天的日程',
      purpose: 'task',
      context: [{ role: 'user', content: '帮我查日程' }],
      timeout_ms: 120000,
    },
  });

  const inbox = listJson(hub.inboxDir);
  assert.equal(inbox.length, 1);
  const task = inbox[0];
  assert.equal(task.kind, 'delegation');
  assert.equal(task.type, 'task');
  assert.equal(task.session_id, 'sess-1');
  assert.equal(task.delegation_id, 'dlg-1');
  assert.equal(task.text, '查一下今天的日程');
  assert.deepEqual(task.params.context, [{ role: 'user', content: '帮我查日程' }]);
  assert.equal(task.status, 'pending');
  assert.equal(task.expect.max_chars, 2000);
  assert.ok(task.id && task.created_at);

  fs.writeFileSync(
    path.join(hub.outboxDir, `${task.id}.json`),
    JSON.stringify({ id: task.id, status: 'ok', result: '今天下午 3 点有会。', finished_at: new Date().toISOString() })
  );
  hub.pollNow();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'session.commentary.append');
  assert.equal(sent[0].delegation_id, 'dlg-1');
  assert.equal(sent[0].status, 'completed');
  assert.equal(sent[0].content, '今天下午 3 点有会。');
  assert.ok(sent[0].event_id, '回传要带 event_id 供服务端去重');

  // inbox/outbox 都应被归档，inbox 记录状态为 done
  assert.equal(listJson(hub.inboxDir).length, 0);
  assert.equal(listJson(hub.outboxDir).length, 0);
  const archived = listJson(hub.archiveDir);
  const archivedTask = archived.find((o) => o.id === task.id && o.kind);
  assert.equal(archivedTask.status, 'done');
});

test('委派任务：执行方报错时回传 status=failed', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record, sent } = fakeSession(registry);
  dispatchDown(router, record, 'session.delegation.created', { delegation_id: 'dlg-err', objective: '会失败的任务' });
  const task = listJson(hub.inboxDir)[0];
  fs.writeFileSync(
    path.join(hub.outboxDir, `${task.id}.json`),
    JSON.stringify({ id: task.id, status: 'error', result: '日历服务不可用' })
  );
  hub.pollNow();
  assert.equal(sent[0].action, 'session.commentary.append');
  assert.equal(sent[0].status, 'failed');
  assert.equal(sent[0].content, '日历服务不可用');
});

test('回传内容超 2000 字符时截断并标注', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record, sent } = fakeSession(registry);
  dispatchDown(router, record, 'session.delegation.created', { delegation_id: 'dlg-long', objective: '长结果' });
  const task = listJson(hub.inboxDir)[0];
  fs.writeFileSync(
    path.join(hub.outboxDir, `${task.id}.json`),
    JSON.stringify({ id: task.id, status: 'ok', result: '长'.repeat(3000) })
  );
  hub.pollNow();
  assert.equal([...sent[0].content].length, 2000);
  assert.match(sent[0].content, /已截断/);
  // 截断函数本身：短文本原样、恰好 2000 不截断
  assert.equal(truncateForReturn('abc'), 'abc');
  assert.equal([...truncateForReturn('x'.repeat(2000))].length, 2000);
});

// ---------- 工具调用通道 ----------

test('工具调用：arguments.done 落盘（同 call_id 去重），结果经 conversation.item.create 回传，确认后 response.create 续答', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record, sent } = fakeSession(registry);

  const evt = {
    call_id: 'call-1',
    name: 'get_order_status',
    arguments: '{"order_id":"A123"}',
  };
  dispatchDown(router, record, 'response.function_call_arguments.done', evt);
  dispatchDown(router, record, 'response.function_call_arguments.done', evt); // 重复下发应去重
  const inbox = listJson(hub.inboxDir);
  assert.equal(inbox.length, 1);
  const task = inbox[0];
  assert.equal(task.kind, 'function_call');
  assert.equal(task.type, 'get_order_status');
  assert.equal(task.call_id, 'call-1');
  assert.deepEqual(task.params, { order_id: 'A123' });

  fs.writeFileSync(
    path.join(hub.outboxDir, `${task.id}.json`),
    JSON.stringify({ id: task.id, status: 'ok', result: '{"status":"shipped"}' })
  );
  hub.pollNow();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'conversation.item.create');
  assert.deepEqual(sent[0].item, { type: 'function_call_output', call_id: 'call-1', output: '{"status":"shipped"}' });

  // 平台确认收到结果后，才发 response.create 续答，且任务归档为 done
  dispatchDown(router, record, 'conversation.item.created', {
    type: 'conversation.item.created',
    item: { id: 'item-1', type: 'function_call_output', call_id: 'call-1' },
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].action, 'response.create');
  assert.deepEqual(sent[1].response.call_ids, ['call-1']);
  assert.equal(listJson(hub.inboxDir).length, 0);
});

// ---------- 取消与过期清理 ----------

test('取消：session.delegation.cancelled 后任务标 cancelled，迟到的 outbox 结果被丢弃不回传', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record, sent } = fakeSession(registry);
  dispatchDown(router, record, 'session.delegation.created', { delegation_id: 'dlg-cancel', objective: '会被取消' });
  const task = listJson(hub.inboxDir)[0];

  dispatchDown(router, record, 'session.delegation.cancelled', { delegation_id: 'dlg-cancel' });
  assert.equal(listJson(hub.inboxDir).length, 0);
  const archived = listJson(hub.archiveDir).find((o) => o.id === task.id);
  assert.equal(archived.status, 'cancelled');

  fs.writeFileSync(
    path.join(hub.outboxDir, `${task.id}.json`),
    JSON.stringify({ id: task.id, status: 'ok', result: '迟到的结果' })
  );
  hub.pollNow();
  assert.equal(sent.length, 0, '已取消任务的迟到结果不得回传');
  assert.equal(listJson(hub.outboxDir).length, 0, '迟到结果应被移入归档');
});

test('过期：会话断开后未完成任务标 expired', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record } = fakeSession(registry);
  dispatchDown(router, record, 'session.delegation.created', { delegation_id: 'dlg-gone', objective: '会话会断开' });
  const task = listJson(hub.inboxDir)[0];

  registry.remove(record.connId); // 模拟 relay 关闭时移除注册记录
  hub.pollNow();
  assert.equal(listJson(hub.inboxDir).length, 0);
  const archived = listJson(hub.archiveDir).find((o) => o.id === task.id);
  assert.equal(archived.status, 'expired');
});

test('过期：超过 timeout_ms 的任务标 expired', (t) => {
  const { router, registry, hub } = setupDelegation(t);
  const { record } = fakeSession(registry);
  dispatchDown(router, record, 'session.delegation.created', {
    delegation_id: 'dlg-slow',
    objective: '很慢的任务',
    timeout_ms: 1,
  });
  const task = listJson(hub.inboxDir)[0];
  // 把创建时间改到过去，模拟超时
  const file = path.join(hub.inboxDir, `${task.id}.json`);
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  obj.created_at = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(obj));
  hub.tasks.get(task.id).created_at = obj.created_at;
  hub.pollNow();
  const archived = listJson(hub.archiveDir).find((o) => o.id === task.id);
  assert.equal(archived.status, 'expired');
});

// ---------- 多模型路由器 ----------

function mockFetchOk(capture) {
  return async (url, opts) => {
    capture.push({ url, opts });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '模型回答' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
      text: async () => '',
    };
  };
}

test('路由器：cheap 档按优先序选第一个有 Key 的 provider，请求走 OpenAI 兼容接口，usage 落盘', async (t) => {
  const dir = tmpDir(t);
  const usageLogPath = path.join(dir, 'logs', 'usage.jsonl');
  const capture = [];
  const router = createModelRouter({
    env: { DASHSCOPE_API_KEY: 'sk-dashscope-test' }, // 只有 dashscope 有 Key
    fetchImpl: mockFetchOk(capture),
    usageLogPath,
    logger: silentLogger,
  });
  const out = await router.callModel({
    tier: 'cheap',
    messages: [{ role: 'user', content: '把这段话摘要一下' }],
    taskId: 'task-xyz',
  });
  assert.equal(out.text, '模型回答');
  assert.equal(out.provider, 'dashscope'); // deepseek 没 Key 被跳过
  assert.equal(out.model, 'qwen-turbo');
  assert.equal(capture.length, 1);
  assert.equal(capture[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(capture[0].opts.headers.Authorization, 'Bearer sk-dashscope-test');
  const sentBody = JSON.parse(capture[0].opts.body);
  assert.equal(sentBody.model, 'qwen-turbo');

  const lines = fs.readFileSync(usageLogPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].task_id, 'task-xyz');
  assert.equal(lines[0].provider, 'dashscope');
  assert.equal(lines[0].model, 'qwen-turbo');
  assert.equal(lines[0].tier, 'cheap');
  assert.equal(lines[0].input_tokens, 11);
  assert.equal(lines[0].output_tokens, 7);
  assert.ok(lines[0].ts);
});

test('路由器：strong 档选强模型；配置文件的优先序生效', async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, 'router.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      providers: {
        aaa: { baseURL: 'https://a.example/v1', apiKeyEnv: 'AAA_KEY', models: { cheap: 'a-mini', strong: 'a-max' } },
        bbb: { baseURL: 'https://b.example/v1', apiKeyEnv: 'BBB_KEY', models: { cheap: 'b-mini', strong: 'b-max' } },
      },
      tiers: { cheap: ['bbb', 'aaa'], strong: ['bbb', 'aaa'] },
    })
  );
  const capture = [];
  const router = createModelRouter({
    configPath,
    env: { AAA_KEY: 'k-a', BBB_KEY: 'k-b' },
    fetchImpl: mockFetchOk(capture),
    usageLogPath: path.join(dir, 'usage.jsonl'),
    logger: silentLogger,
  });
  const strong = await router.callModel({ tier: 'strong', messages: [{ role: 'user', content: '难题' }] });
  assert.equal(strong.provider, 'bbb');
  assert.equal(strong.model, 'b-max');
  const cheap = await router.callModel({ tier: 'cheap', messages: [{ role: 'user', content: '简单活' }] });
  assert.equal(cheap.model, 'b-mini');
});

test('路由器：没有任何 provider 有 Key 时抛 no_provider_available；上游报错也记 usage', async (t) => {
  const dir = tmpDir(t);
  const usageLogPath = path.join(dir, 'usage.jsonl');
  const noKey = createModelRouter({ env: {}, fetchImpl: mockFetchOk([]), usageLogPath, logger: silentLogger });
  await assert.rejects(
    () => noKey.callModel({ tier: 'cheap', messages: [{ role: 'user', content: 'x' }] }),
    (err) => err.code === 'no_provider_available'
  );

  const failing = createModelRouter({
    env: { DEEPSEEK_API_KEY: 'k' },
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => 'rate limited', json: async () => ({}) }),
    usageLogPath,
    logger: silentLogger,
  });
  await assert.rejects(() => failing.callModel({ tier: 'cheap', messages: [{ role: 'user', content: 'x' }], taskId: 't-err' }), /429/);
  const lines = fs.readFileSync(usageLogPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].status, 'error');
  assert.equal(lines[0].task_id, 't-err');
  assert.equal(lines[0].provider, 'deepseek');
});
