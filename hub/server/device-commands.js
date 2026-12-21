'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * P0 原生直达：把语音指令确定性解析成本机动作，派发给专用手机 App 执行。
 *
 * 为什么在 Hub 解析而不是等模型委派：打电话/发短信/闹钟这类指令不需要
 * 大模型判断，规则解析更快、更稳、可测；模型只负责自然对话。两条入口：
 *  1) input.transcript.done —— 用户说完一句话，Hub 立刻解析；
 *  2) session.delegation.created —— 模型把任务委派出来时，objective 再解析
 *     一次（模型可能改写措辞）。同一指令 15 秒内只执行一次（指纹去重）。
 *
 * 风险分级：
 *  - read/local（查电量、手电筒、音量、闹钟、提醒、打开 App）：直接执行；
 *  - send（打电话、发短信）：先语音复述确认，用户下一句说「确认/发吧/
 *    打吧」才真正派发，说「取消/算了」放弃，90 秒无确认自动过期。
 * 付款类动作不在 P0 指令集内，永远不会被解析出来。
 *
 * 与 App 的协议（经 relay 的 sendDown/sendUp，不进 MOSS 上游）：
 *  - Hub -> App：{ action:'device.command', data:{ id, action, params } }
 *  - Hub -> App：{ action:'device.speak',   data:{ text } }  本地 TTS 播报
 *  - App -> Hub：{ action:'device.command.result', data:{ id, ok, text } }
 * 每条指令与结果追加写审计日志（jsonl），可回放。
 */

const CONFIRM_TTL_MS = 90 * 1000;
const DEDUPE_WINDOW_MS = 15 * 1000;

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文小数字（0-99）转整数，解析不了返回 null。 */
function cnNumber(s) {
  if (s == null) return null;
  const str = String(s).trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  if (str === '十') return 10;
  const m = str.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? CN_DIGITS[m[1]] : 1) * 10 + (m[2] ? CN_DIGITS[m[2]] : 0);
  if (str.length === 1 && str in CN_DIGITS) return CN_DIGITS[str];
  return null;
}

const NUM = '(\\d+|[一二两三四五六七八九十]+)';

/** 去掉口头禅与标点，保留短信正文需要的原文另行处理。 */
function normalize(text) {
  return String(text || '')
    .replace(/^(你好小莫|小莫小莫|小莫|贾维斯)[，,、\s]*/, '')
    .replace(/^(请|麻烦你?|帮我|给我|帮忙)\s*/, '')
    .trim();
}

function stripTail(s) {
  return String(s || '').replace(/[。！？!?，,\s]+$/g, '').trim();
}

/**
 * 解析一条语音指令。命中返回 { action, params, risk, label, confirmText? }，
 * 不命中返回 null（交给模型正常对话/委派）。
 */
function parseDeviceCommand(rawText, nowMs = Date.now()) {
  const text = normalize(rawText);
  if (!text) return null;
  const compact = text.replace(/[\s，。！？!?、]/g, '');
  let m;

  // 手电筒
  if (/(打开|开启|开一下|开)(手电筒|闪光灯)/.test(compact)) {
    return { action: 'flashlight', params: { on: true }, risk: 'local', label: '打开手电筒' };
  }
  if (/(关闭|关掉|关一下|关)(手电筒|闪光灯)/.test(compact)) {
    return { action: 'flashlight', params: { on: false }, risk: 'local', label: '关闭手电筒' };
  }

  // 电量
  if (/(电量|电池).*(多少|几|剩余|还剩)|还剩多少电|查.*电量/.test(compact)) {
    return { action: 'battery', params: {}, risk: 'read', label: '查电量' };
  }

  // 音量
  if (/静音/.test(compact) && !/取消|解除|关掉静音/.test(compact)) {
    return { action: 'volume', params: { mute: true }, risk: 'local', label: '静音' };
  }
  if (/(取消|解除)静音/.test(compact)) {
    return { action: 'volume', params: { mute: false }, risk: 'local', label: '取消静音' };
  }
  m = compact.match(new RegExp(`音量.*(?:调到|设为|设置到)${NUM}%?`));
  if (m) {
    const level = cnNumber(m[1]);
    if (level != null) {
      return { action: 'volume', params: { levelPercent: Math.max(0, Math.min(100, level)) }, risk: 'local', label: `音量调到 ${level}%` };
    }
  }
  if (/音量.*(调大|大一点|大点|加大)|大声一点/.test(compact)) {
    return { action: 'volume', params: { delta: 1 }, risk: 'local', label: '音量调大' };
  }
  if (/音量.*(调小|小一点|小点|减小)|小声一点/.test(compact)) {
    return { action: 'volume', params: { delta: -1 }, risk: 'local', label: '音量调小' };
  }

  // 发短信（先于打电话/打开，避免「给X发短信」被其它规则吞掉）
  m = text.match(/^给(.+?)(?:发|发送)(?:一条|个)?短信[，,：:、\s]*(?:说|内容是)?[，,：:\s]*(.*)$/);
  if (!m) m = text.match(/^(?:发|发送)(?:一条|个)?短信给(.+?)[，,：:、\s]*(?:说|内容是)[，,：:\s]*(.+)$/);
  if (m) {
    const name = stripTail(m[1]);
    const body = stripTail(m[2] || '');
    if (name && body) {
      return {
        action: 'send_sms', params: { name, text: body }, risk: 'send',
        label: `发短信给${name}`,
        confirmText: `准备发短信给${name}，内容是：${body}。确认发送吗？`,
      };
    }
  }

  // 打电话
  m = compact.match(/^(?:拨打|打给|呼叫)(1[3-9]\d{9}|\d{3,4}-?\d{7,8})$/);
  if (m) {
    const number = m[1].replace(/-/g, '');
    return {
      action: 'call_number', params: { number }, risk: 'send',
      label: `拨打 ${number}`,
      confirmText: `准备拨打 ${number}，确认吗？`,
    };
  }
  m = text.match(/^给(.+?)打(?:个)?电话[。！？\s]*$/)
    || text.match(/^打(?:个)?电话给(.+?)[。！？\s]*$/)
    || text.match(/^(?:呼叫|联系)(.+?)[。！？\s]*$/);
  if (m) {
    const name = stripTail(m[1]);
    if (name && name.length <= 20) {
      return {
        action: 'call_contact', params: { name }, risk: 'send',
        label: `给${name}打电话`,
        confirmText: `准备给${name}打电话，确认吗？`,
      };
    }
  }

  // 提醒（X 分钟/小时后提醒我 Y）
  m = text.match(new RegExp(`^${NUM}\\s*(分钟|小时)后提醒我[，,：:\\s]*(.+)$`));
  if (m) {
    const n = cnNumber(m[1]);
    if (n != null && n > 0) {
      const delayMinutes = m[2] === '小时' ? n * 60 : n;
      const label = stripTail(m[3]);
      return {
        action: 'set_reminder', params: { delayMinutes, label }, risk: 'local',
        label: `${delayMinutes} 分钟后提醒：${label}`,
      };
    }
  }

  // 定点提醒（下午三点提醒我开会 / 明天上午九点提醒我交报告）
  m = text.match(new RegExp(`^(明天|今天)?(凌晨|早上|上午|中午|下午|晚上)?${NUM}点(?:${NUM}分?|(半))?提醒我[，,：:\\s]*(.+)$`));
  if (m) {
    let hour = cnNumber(m[3]);
    const minute = m[5] === '半' ? 30 : (m[4] ? cnNumber(m[4]) : 0);
    if (hour != null && minute != null) {
      const period = m[2] || '';
      if ((period === '下午' || period === '晚上') && hour < 12) hour += 12;
      if (period === '中午' && hour < 12) hour = 12;
      const target = new Date(nowMs);
      target.setHours(hour, minute, 0, 0);
      if (m[1] === '明天') target.setDate(target.getDate() + 1);
      else if (target.getTime() <= nowMs) target.setDate(target.getDate() + 1); // 今天已过则顺延明天
      const delayMinutes = Math.max(1, Math.round((target.getTime() - nowMs) / 60000));
      const label = stripTail(m[6]);
      return {
        action: 'set_reminder', params: { delayMinutes, label }, risk: 'local',
        label: `${hour}:${String(minute).padStart(2, '0')} 提醒：${label}`,
      };
    }
  }

  // 闹钟（明天早上七点叫我起床 / 定个七点半的闹钟）
  if (/闹钟|叫我起床|叫醒我|喊我起床/.test(compact)) {
    const tm = compact.match(new RegExp(`(明天|今天)?(凌晨|早上|上午|中午|下午|晚上)?${NUM}点(?:${NUM}分?|(半))?`));
    if (tm) {
      let hour = cnNumber(tm[3]);
      const minute = tm[5] === '半' ? 30 : (tm[4] ? cnNumber(tm[4]) : 0);
      if (hour != null && minute != null) {
        const period = tm[2] || '';
        if ((period === '下午' || period === '晚上') && hour < 12) hour += 12;
        if (period === '中午' && hour < 12) hour = 12;
        if (period === '凌晨' && hour === 12) hour = 0;
        const dayOffset = tm[1] === '明天' ? 1 : 0;
        return {
          action: 'set_alarm', params: { hour, minute, dayOffset, label: '起床' }, risk: 'local',
          label: `${dayOffset ? '明天' : ''}${hour}:${String(minute).padStart(2, '0')} 闹钟`,
        };
      }
    }
  }

  // 打开 App（放最后，避免吞掉上面的指令）
  m = text.match(/^(?:打开|启动|进入|开启)(.+?)(?:应用|软件|app|App)?[。！？\s]*$/);
  if (m) {
    const name = stripTail(m[1]);
    if (name && name.length <= 20 && !/手电筒|闪光灯/.test(name)) {
      return { action: 'open_app', params: { name }, risk: 'local', label: `打开${name}` };
    }
  }

  return null;
}

const CONFIRM_RE = /^(确认|确定|发吧|发送|打吧|拨吧|好的?|行|可以|嗯|对|是的?)[。！\s]*$/;
const CANCEL_RE = /^(取消|算了|不要|别发|别打|不用了?|停止)[。！\s]*$/;

function fingerprint(cmd) {
  return `${cmd.action}:${JSON.stringify(cmd.params)}`;
}

function attachDeviceCommands({ router, logger = console, auditLogPath = null } = {}) {
  if (!router) throw new Error('attachDeviceCommands: 需要 router');

  /** connId -> { cmd, expiresAt, sendDown } 待确认的 send 类指令 */
  const pendingConfirm = new Map();
  /** connId -> Map<fingerprint, ts> 去重 */
  const recentByConn = new Map();
  /** commandId -> { cmd, connId, ts } 等 App 回结果 */
  const awaitingResult = new Map();

  function audit(entry) {
    if (!auditLogPath) return;
    try {
      fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
      fs.appendFileSync(auditLogPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    } catch (err) {
      logger.error('[device] 审计日志写入失败:', err.message);
    }
  }

  function speak(sendDown, text) {
    if (typeof sendDown === 'function') sendDown({ action: 'device.speak', data: { text } });
  }

  function dispatch(connId, cmd, sendDown, source) {
    const id = `dc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    awaitingResult.set(id, { cmd, connId, ts: Date.now() });
    audit({ event: 'dispatch', id, connId, source, action: cmd.action, params: cmd.params, risk: cmd.risk });
    logger.log(`[device] 派发 ${cmd.label}（${cmd.action}，来源 ${source}）`);
    sendDown({ action: 'device.command', data: { id, action: cmd.action, params: cmd.params } });
    return id;
  }

  function isDuplicate(connId, cmd) {
    const now = Date.now();
    let recent = recentByConn.get(connId);
    if (!recent) {
      recent = new Map();
      recentByConn.set(connId, recent);
    }
    for (const [fp, ts] of recent) if (now - ts > DEDUPE_WINDOW_MS) recent.delete(fp);
    const fp = fingerprint(cmd);
    if (recent.has(fp)) return true;
    recent.set(fp, now);
    return false;
  }

  /**
   * 处理一条候选指令文本。返回 true 表示已被 P0 接管（委派队列不要再入队）。
   */
  function handleUtterance(connId, text, sendDown, source) {
    const trimmed = String(text || '').trim();
    if (!trimmed || typeof sendDown !== 'function') return false;

    // 待确认状态下，先看是不是确认/取消
    const pending = pendingConfirm.get(connId);
    if (pending) {
      if (Date.now() > pending.expiresAt) {
        pendingConfirm.delete(connId);
      } else if (CONFIRM_RE.test(trimmed)) {
        pendingConfirm.delete(connId);
        audit({ event: 'confirm', connId, action: pending.cmd.action, params: pending.cmd.params });
        dispatch(connId, pending.cmd, sendDown, `${source}:confirmed`);
        return true;
      } else if (CANCEL_RE.test(trimmed)) {
        pendingConfirm.delete(connId);
        audit({ event: 'cancel', connId, action: pending.cmd.action, params: pending.cmd.params });
        speak(sendDown, '好，已取消。');
        return true;
      }
      // 说了别的：旧待确认作废，继续解析新指令
      pendingConfirm.delete(connId);
      audit({ event: 'confirm_superseded', connId, action: pending.cmd.action });
    }

    const cmd = parseDeviceCommand(trimmed);
    if (!cmd) return false;
    if (isDuplicate(connId, cmd)) {
      audit({ event: 'dedupe_skip', connId, source, action: cmd.action, params: cmd.params });
      return true;
    }

    if (cmd.risk === 'send') {
      pendingConfirm.set(connId, { cmd, expiresAt: Date.now() + CONFIRM_TTL_MS, sendDown });
      audit({ event: 'await_confirm', connId, source, action: cmd.action, params: cmd.params });
      speak(sendDown, cmd.confirmText || `准备${cmd.label}，确认吗？`);
      return true;
    }

    dispatch(connId, cmd, sendDown, source);
    return true;
  }

  function onTranscriptDone(ctx) {
    if (ctx.direction !== 'down') return;
    const text = ctx.data?.text || '';
    handleUtterance(ctx.session?.connId || 'unknown', text, ctx.sendDown, 'transcript');
  }

  function onDelegationCreated(ctx) {
    const data = ctx.data || {};
    const d = data.delegation && typeof data.delegation === 'object' ? data.delegation : data;
    const objective = d.objective || '';
    if (!objective) return;
    const handled = handleUtterance(ctx.session?.connId || 'unknown', objective, ctx.sendDown, 'delegation');
    if (handled) ctx.deviceHandled = true; // delegation.js 见此标记不再入队，避免双执行
  }

  function onCommandResult(ctx) {
    if (ctx.direction !== 'up') return;
    const data = ctx.raw?.data || {};
    const entry = awaitingResult.get(data.id);
    if (entry) awaitingResult.delete(data.id);
    audit({
      event: 'result', id: data.id || null, ok: !!data.ok,
      action: entry?.cmd?.action || null, text: data.text || '',
    });
    logger.log(`[device] 结果 ${data.ok ? 'ok' : 'fail'}：${data.text || ''}`);
    if (data.text) speak(ctx.sendDown, data.text);
  }

  const offs = [
    router.on('input.transcript.done', onTranscriptDone),
    router.on('session.delegation.created', onDelegationCreated),
    router.on('device.command.result', onCommandResult),
  ];

  function close() {
    offs.forEach((off) => typeof off === 'function' && off());
  }

  return { close, handleUtterance, pendingConfirm, awaitingResult };
}

module.exports = { parseDeviceCommand, attachDeviceCommands, cnNumber, CONFIRM_TTL_MS };
