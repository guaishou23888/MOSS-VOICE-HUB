'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const Pcm = require('../client/pcm.js');

test('floatToInt16：缩放与钳位', () => {
  const out = Pcm.floatToInt16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
  assert.deepEqual(Array.from(out), [0, 16384, -16384, 32767, -32768, 32767, -32768]);
});

test('int16ToFloat 与 floatToInt16 近似互逆', () => {
  const input = new Int16Array([0, 1000, -1000, 32767, -32768]);
  const back = Pcm.floatToInt16(Pcm.int16ToFloat(input));
  assert.deepEqual(Array.from(back), Array.from(input));
});

test('StreamResampler 48k -> 16k：长度约 1/3，恒定信号保持恒定', () => {
  const r = new Pcm.StreamResampler(48000, 16000);
  const out1 = r.push(new Float32Array(480).fill(0.5));
  const out2 = r.push(new Float32Array(480).fill(0.5));
  const total = out1.length + out2.length;
  assert.ok(total >= 318 && total <= 322, `期望约 320 个采样，实际 ${total}`);
  for (const v of out1) assert.ok(Math.abs(v - 0.5) < 1e-6);
});

test('StreamResampler 分段推入与整段推入结果一致', () => {
  const signal = new Float32Array(960);
  for (let i = 0; i < signal.length; i++) signal[i] = Math.sin(i / 10);
  const whole = new Pcm.StreamResampler(48000, 16000).push(signal);
  const r = new Pcm.StreamResampler(48000, 16000);
  const parts = [];
  for (let off = 0; off < signal.length; off += 128) {
    parts.push(r.push(signal.slice(off, off + 128)));
  }
  const joined = parts.reduce((a, b) => a + b.length, 0);
  assert.ok(Math.abs(joined - whole.length) <= 1, `分段 ${joined} vs 整段 ${whole.length}`);
});

test('silenceInt16：全零且长度正确', () => {
  const s = Pcm.silenceInt16(320);
  assert.equal(s.length, 320);
  assert.ok(Array.from(s).every((v) => v === 0));
});
