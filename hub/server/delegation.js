'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * 后台委派执行通道（语音中枢 Hub 的任务桥）。
 *
 * 依据官方 API reference「Client delegation」与「Custom tool calls」（2026-11-29 核对）：
 *
 * 前置条件：会话在 attach_session 时带 delegation: { type: "client" }，
 * 且 session_attached.data.delegation === "client"，平台才会下发委派任务。
 *
 * 两条下行任务来源（都在此订阅，统一落成文件队列任务）：
 *  1) session.delegation.created（client 委派模式专有）
 *     data 里带 delegation.id / objective / purpose('task'|'reasoning') /
 *     context（最近若干条 {role, content}）/ timeout_ms。解析做防御式兼容：
 *     字段可能在 data.delegation 下，也可能平铺在 data 顶层。
 *  2) response.function_call_arguments.done（自定义工具调用，含异步工具）
 *     data 里带 call_id / name / arguments(JSON 字符串)；response.done 可能
 *     重复同一 call，按 call_id 去重，每个 call 只执行一次。
 *
 * 文件队列 = 与 Muse 主 agent 的桥（监视器在 Muse 侧，不在本模块内）：
 *  - 本模块把任务写到 tasks/inbox/<id>.json（契约字段见 README「队列契约」）；
 *  - Muse 监视器取走执行，把结果写到 tasks/outbox/<id>.json：
 *      { "id": "<同 inbox 的 id>", "status": "ok" | "error",
 *        "result": "<结果文本>", "finished_at": "<ISO 时间>" }
 *  - 本模块轮询 outbox，出现结果后按文档回传路径送回对话（见下），
 *    然后把 inbox/outbox 两个文件一起移进 tasks/archive/ 并更新状态。
 *
 * 回传路径（经创建任务时那条连接的 sendUp，连接不在了走 registry 兜底）：
 *  - 委派任务：{ action: 'session.commentary.append', event_id, delegation_id,
 *      status: 'completed' | 'failed', content }。event_id 固定由任务 id 派生，
 *      重试复用同一 event_id —— 服务端按最近 256 个 event_id 去重。
 *  - 工具调用：先 { action: 'conversation.item.create', event_id,
 *      item: { type: 'function_call_output', call_id, output } }，
 *      收到下行 conversation.item.created（data.item.call_id 对上）后再发
 *      { action: 'response.create', event_id, response: { call_ids: [call_id] } }。
 *  - 每条回传内容上限 2000 个 Unicode 字符，超长截断并在末尾标注。
 *
 * 状态流转与清理（pending → done / failed / cancelled / expired）：
 *  - session.delegation.cancelled（委派）/ response.function_call.cancel_requested
 *    （工具）到达 → 任务标 cancelled 并归档，迟到的 outbox 结果直接丢弃归档；
 *  - 会话断开（registry 里按 session_id 找不到连接）→ 未完成任务标 expired；
 *  - 任务超过自身 timeout_ms（委派事件带的值，缺省 defaultTimeoutMs）未完成
 *    → 标 expired。expired/cancelled 的迟到结果都不再回传（平台侧
 *    delegation_terminal 也会拒绝）。
 */

const MAX_CONTENT_CHARS = 2000;
const TRUNCATION_MARK = '…[结果过长，已截断]';

/** 按 Unicode 字符截断到上限内（含截断标注）。 */
function truncateForReturn(text, limit = MAX_CONTENT_CHARS) {
  const str = text == null ? '' : String(text);
  const chars = [...str];
  if (chars.length <= limit) return str;
  const markChars = [...TRUNCATION_MARK].length;
  return chars.slice(0, limit - markChars).join('') + TRUNCATION_MARK;
}

function newTaskId() {
  return `t_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function attachDelegationExecutor({
  router,
  registry,
  tasksDir,
  pollIntervalMs = 500,
  defaultTimeoutMs = 5 * 60 * 1000,
  logger = console,
} = {}) {
  if (!router || !registry) throw new Error('attachDelegationExecutor: 需要 router 与 registry');
  if (!tasksDir) throw new Error('attachDelegationExecutor: 需要 tasksDir');

  const inboxDir = path.join(tasksDir, 'inbox');
  const outboxDir = path.join(tasksDir, 'outbox');
  const archiveDir = path.join(tasksDir, 'archive');
  for (const dir of [inboxDir, outboxDir, archiveDir]) fs.mkdirSync(dir, { recursive: true });

  /** @type {Map<string, object>} queueId -> 任务记录（与 inbox 文件同构，含运行时字段） */
  const tasks = new Map();
  /** 已见过的工具 call_id（按 session 隔离去重）：`${sessionId}:${callId}` */
  const seenCallIds = new Set();
  /** function_call 已发 conversation.item.create、等 conversation.item.created 的 call_id -> queueId */
  const awaitingItemCreated = new Map();

  function inboxPath(id) {
    return path.join(inboxDir, `${id}.json`);
  }

  function persistInbox(task) {
    const { sendUp, ...serializable } = task;
    writeJsonAtomic(inboxPath(task.id), serializable);
  }

  function archiveTask(task, finalStatus) {
    task.status = finalStatus;
    task.finished_at = new Date().toISOString();
    const { sendUp, ...serializable } = task;
    const src = inboxPath(task.id);
    const dst = path.join(archiveDir, `${task.id}.inbox.json`);
    try {
      writeJsonAtomic(dst, serializable);
      if (fs.existsSync(src)) fs.unlinkSync(src);
    } catch (err) {
      logger.error(`[delegation] 归档任务 ${task.id} 失败:`, err.message);
    }
    const outFile = path.join(outboxDir, `${task.id}.json`);
    try {
      if (fs.existsSync(outFile)) fs.renameSync(outFile, path.join(archiveDir, `${task.id}.outbox.json`));
    } catch {
      /* 结果文件归档失败不影响主流程 */
    }
    tasks.delete(task.id);
  }

  function resolveSendUp(task) {
    if (typeof task.sendUp === 'function') return task.sendUp;
    const record = task.session_id ? registry.getBySessionId(task.session_id) : null;
    return record?.ctx?.sendUp || null;
  }

  function enqueueTask(fields) {
    const task = {
      id: newTaskId(),
      created_at: new Date().toISOString(),
      status: 'pending',
      expect: { format: 'text', max_chars: MAX_CONTENT_CHARS },
      ...fields,
    };
    tasks.set(task.id, task);
    persistInbox(task);
    logger.log(`[delegation] 任务入队 ${task.id}（${task.kind}/${task.type}，session=${task.session_id || '-'}）`);
    return task;
  }

  // ---- 下行事件：任务创建 ----

  function onDelegationCreated(ctx) {
    if (ctx.deviceHandled) return; // P0 本机指令已由 device-commands 接管，不再入队防双执行
    const data = ctx.data || {};
    const d = data.delegation && typeof data.delegation === 'object' ? data.delegation : data;
    const delegationId = d.id || data.delegation_id || data.id || null;
    if (!delegationId) {
      logger.warn('[delegation] session.delegation.created 缺 delegation.id，跳过');
      return;
    }
    const sessionId = ctx.session?.sessionId || data.session_id || null;
    for (const t of tasks.values()) {
      if (t.kind === 'delegation' && t.delegation_id === delegationId && t.session_id === sessionId) return;
    }
    enqueueTask({
      session_id: sessionId,
      kind: 'delegation',
      type: d.purpose || 'task',
      text: d.objective || '',
      params: { context: Array.isArray(d.context) ? d.context : [] },
      delegation_id: delegationId,
      call_id: null,
      timeout_ms: typeof d.timeout_ms === 'number' ? d.timeout_ms : null,
      sendUp: ctx.sendUp,
    });
  }

  function onFunctionCallDone(ctx) {
    const data = ctx.data || {};
    const callId = data.call_id || null;
    if (!callId) {
      logger.warn('[delegation] response.function_call_arguments.done 缺 call_id，跳过');
      return;
    }
    const sessionId = ctx.session?.sessionId || data.session_id || null;
    const dedupeKey = `${sessionId}:${callId}`;
    if (seenCallIds.has(dedupeKey)) return;
    seenCallIds.add(dedupeKey);

    const argsRaw = typeof data.arguments === 'string' ? data.arguments : '';
    let params = null;
    try {
      params = argsRaw ? JSON.parse(argsRaw) : null;
    } catch {
      params = null; // 参数不是合法 JSON 时保留原文在 text 里，交给执行方判断
    }
    enqueueTask({
      session_id: sessionId,
      kind: 'function_call',
      type: data.name || 'unknown_tool',
      text: argsRaw,
      params,
      delegation_id: null,
      call_id: callId,
      timeout_ms: null,
      sendUp: ctx.sendUp,
    });
  }

  // ---- 下行事件：取消 ----

  function cancelMatching(pred, reason) {
    for (const task of [...tasks.values()]) {
      if (task.status === 'pending' && pred(task)) {
        logger.log(`[delegation] 任务 ${task.id} 取消（${reason}）`);
        archiveTask(task, 'cancelled');
      }
    }
  }

  function onDelegationCancelled(ctx) {
    const data = ctx.data || {};
    const d = data.delegation && typeof data.delegation === 'object' ? data.delegation : data;
    const delegationId = d.id || data.delegation_id || data.id || null;
    if (!delegationId) return;
    cancelMatching((t) => t.kind === 'delegation' && t.delegation_id === delegationId, 'session.delegation.cancelled');
  }

  function onFunctionCallCancelRequested(ctx) {
    const data = ctx.data || {};
    const callId = data.call_id || null;
    if (!callId) return;
    awaitingItemCreated.delete(callId);
    cancelMatching((t) => t.kind === 'function_call' && t.call_id === callId, 'response.function_call.cancel_requested');
  }

  // ---- 下行事件：工具结果已被平台确认 -> 续答 ----

  function onConversationItemCreated(ctx) {
    const item = ctx.data?.item || {};
    const callId = item.call_id || null;
    if (!callId || !awaitingItemCreated.has(callId)) return;
    const queueId = awaitingItemCreated.get(callId);
    awaitingItemCreated.delete(callId);
    const task = tasks.get(queueId);
    if (!task || task.status !== 'pending') return;
    const sendUp = resolveSendUp(task);
    if (!sendUp) {
      archiveTask(task, 'expired');
      return;
    }
    sendUp({
      action: 'response.create',
      event_id: `hub-${task.id}-continue`,
      response: { call_ids: [callId] },
    });
    archiveTask(task, 'done');
  }

  // ---- 结果回传 ----

  function deliverResult(task, out) {
    const sendUp = resolveSendUp(task);
    if (!sendUp) {
      logger.warn(`[delegation] 任务 ${task.id} 的会话已断开，结果无法回传，标 expired`);
      archiveTask(task, 'expired');
      return;
    }
    const failed = out.status === 'error' || out.status === 'failed';
    const rawText = out.result ?? out.text ?? (failed ? '任务执行失败（执行方未提供详情）' : '');
    const content = truncateForReturn(rawText);

    if (task.kind === 'delegation') {
      sendUp({
        action: 'session.commentary.append',
        event_id: `hub-${task.id}-result`,
        delegation_id: task.delegation_id,
        status: failed ? 'failed' : 'completed',
        content,
      });
      archiveTask(task, failed ? 'failed' : 'done');
      return;
    }
    // function_call：先交结果，等 conversation.item.created 再 response.create 续答
    task.result_delivered = true;
    sendUp({
      action: 'conversation.item.create',
      event_id: `hub-${task.id}-output`,
      item: { type: 'function_call_output', call_id: task.call_id, output: content },
    });
    awaitingItemCreated.set(task.call_id, task.id);
  }

  // ---- 轮询与清理 ----

  function pollOutbox() {
    let names;
    try {
      names = fs.readdirSync(outboxDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      const task = tasks.get(id);
      const outFile = path.join(outboxDir, name);
      if (!task) {
        // 没有对应 pending 任务：任务已 cancelled/expired 归档，迟到结果丢弃并归档备查
        try {
          fs.renameSync(outFile, path.join(archiveDir, `${id}.outbox.json`));
        } catch {
          /* 忽略 */
        }
        continue;
      }
      if (task.status !== 'pending') continue;
      if (task.result_delivered) continue; // 工具结果已发出，等平台确认中，不要重复发
      const out = readJsonSafe(outFile);
      if (!out) continue; // 结果文件还没写完（解析失败），下一轮再试
      deliverResult(task, out);
    }
  }

  function sweepExpired() {
    const now = Date.now();
    for (const task of [...tasks.values()]) {
      if (task.status !== 'pending') continue;
      const sessionGone = task.session_id && !registry.getBySessionId(task.session_id);
      const timeoutMs = task.timeout_ms || defaultTimeoutMs;
      const tooOld = now - Date.parse(task.created_at) > timeoutMs;
      if (sessionGone || tooOld) {
        logger.log(`[delegation] 任务 ${task.id} 过期（${sessionGone ? '会话已断开' : '超时'}）`);
        archiveTask(task, 'expired');
      }
    }
    // function_call 已交结果但平台迟迟不确认的，超时后清掉等待标记（任务文件仍留档）
    // —— awaitingItemCreated 只存 call_id->queueId，任务被归档时上面已同步清理。
  }

  function pollNow() {
    pollOutbox();
    sweepExpired();
  }

  const offs = [
    router.on('session.delegation.created', onDelegationCreated),
    router.on('response.function_call_arguments.done', onFunctionCallDone),
    router.on('session.delegation.cancelled', onDelegationCancelled),
    router.on('response.function_call.cancel_requested', onFunctionCallCancelRequested),
    router.on('conversation.item.created', onConversationItemCreated),
  ];

  const timer = setInterval(pollNow, pollIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  function close() {
    clearInterval(timer);
    offs.forEach((off) => typeof off === 'function' && off());
  }

  return { close, pollNow, tasksDir, inboxDir, outboxDir, archiveDir, tasks };
}

module.exports = { attachDelegationExecutor, truncateForReturn, MAX_CONTENT_CHARS };
