'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseDeviceCommand, attachDeviceCommands } = require('../server/device-commands');
const { EventRouter } = require('../server/event-router');

const quiet = { log() {}, warn() {}, error() {} };

test('解析：打电话/发短信为 send 级，需确认', () => {
  const call = parseDeviceCommand('给张三打电话');
  assert.equal(call.action, 'call_contact');
  assert.equal(call.params.name, '张三');
  assert.equal(call.risk, 'send');

  const sms = parseDeviceCommand('给妈妈发短信说今晚回家吃饭');
  assert.equal(sms.action, 'send_sms');
  assert.deepEqual(sms.params, { name: '妈妈', text: '今晚回家吃饭' });

  const num = parseDeviceCommand('拨打13800138000');
  assert.equal(num.action, 'call_number');
  assert.equal(num.params.number, '13800138000');
});

test('解析：闹钟/提醒/手电筒/音量/电量/打开App 为本机级', () => {
  const alarm = parseDeviceCommand('明天早上七点叫我起床');
  assert.deepEqual(alarm.params, { hour: 7, minute: 0, dayOffset: 1, label: '起床' });

  const alarm2 = parseDeviceCommand('定个晚上十点半的闹钟');
  assert.equal(alarm2.params.hour, 22);
  assert.equal(alarm2.params.minute, 30);

  const reminder = parseDeviceCommand('20分钟后提醒我关火');
  assert.deepEqual(reminder.params, { delayMinutes: 20, label: '关火' });

  // 定点提醒：以固定 now 验证延迟计算（上午 10:00 说下午三点 -> 300 分钟）
  const now = new Date(2026, 11, 21, 10, 0, 0).getTime();
  const timed = parseDeviceCommand('下午三点提醒我开会', now);
  assert.equal(timed.action, 'set_reminder');
  assert.equal(timed.params.delayMinutes, 300);
  assert.equal(timed.params.label, '开会');

  assert.equal(parseDeviceCommand('打开手电筒').params.on, true);
  assert.equal(parseDeviceCommand('关闭闪光灯').params.on, false);
  assert.equal(parseDeviceCommand('还剩多少电').action, 'battery');
  assert.equal(parseDeviceCommand('音量调到50%').params.levelPercent, 50);
  assert.equal(parseDeviceCommand('打开微信').params.name, '微信');
});

test('解析：非指令文本不命中，付款类永不命中', () => {
  assert.equal(parseDeviceCommand('今天天气怎么样'), null);
  assert.equal(parseDeviceCommand('帮我写一首诗'), null);
  assert.equal(parseDeviceCommand('给张三转账一百块'), null);
  assert.equal(parseDeviceCommand(''), null);
});

function makeHarness() {
  const router = new EventRouter({ logger: quiet });
  const auditLogPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-device-')), 'audit.jsonl');
  const device = attachDeviceCommands({ router, logger: quiet, auditLogPath });
  const sent = [];
  const sendDown = (obj) => sent.push(obj);
  const session = { connId: 'conn-test' };
  return { router, device, sent, sendDown, session, auditLogPath };
}

test('流程：本机指令直接派发，结果回播并写审计', () => {
  const { router, device, sent, sendDown, session, auditLogPath } = makeHarness();
  router.dispatch({
    direction: 'down', action: 'input.transcript.done',
    data: { text: '打开手电筒' }, session, sendDown, sendUp() {},
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'device.command');
  assert.equal(sent[0].data.action, 'flashlight');

  router.dispatch({
    direction: 'up', action: 'device.command.result',
    raw: { action: 'device.command.result', data: { id: sent[0].data.id, ok: true, text: '手电筒已打开' } },
    session, sendDown, sendUp() {},
  });
  assert.equal(sent[1].action, 'device.speak');
  assert.equal(sent[1].data.text, '手电筒已打开');

  const audit = fs.readFileSync(auditLogPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(audit.map((a) => a.event), ['dispatch', 'result']);
  device.close();
});

test('流程：send 类先确认，确认后才派发；取消则不派发', () => {
  const { router, device, sent, sendDown, session } = makeHarness();
  const say = (text) => router.dispatch({
    direction: 'down', action: 'input.transcript.done', data: { text }, session, sendDown, sendUp() {},
  });

  say('给张三打电话');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'device.speak'); // 只复述确认，未派发
  assert.match(sent[0].data.text, /张三/);

  say('确认');
  assert.equal(sent[1].action, 'device.command');
  assert.equal(sent[1].data.action, 'call_contact');

  say('给李四发短信说明天见');
  assert.equal(sent[2].action, 'device.speak');
  say('算了');
  assert.equal(sent[3].action, 'device.speak');
  assert.match(sent[3].data.text, /取消/);
  assert.equal(sent.filter((s) => s.action === 'device.command').length, 1);
  device.close();
});

test('流程：委派 objective 命中时标记 deviceHandled 且与字幕去重', () => {
  const { router, device, sent, sendDown, session } = makeHarness();
  router.dispatch({
    direction: 'down', action: 'input.transcript.done',
    data: { text: '打开淘宝' }, session, sendDown, sendUp() {},
  });
  const ctx = {
    direction: 'down', action: 'session.delegation.created',
    data: { delegation: { id: 'd1', objective: '打开淘宝' } }, session, sendDown, sendUp() {},
  };
  router.dispatch(ctx);
  assert.equal(ctx.deviceHandled, true);
  // 同一指令只派发一次
  assert.equal(sent.filter((s) => s.action === 'device.command').length, 1);
  device.close();
});
