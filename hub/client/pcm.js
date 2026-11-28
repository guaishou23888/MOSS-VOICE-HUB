/**
 * PCM 工具（纯逻辑，浏览器与 Node 测试共用）。
 * 协议约定：上行 16 kHz 单声道 PCM S16LE 无头；下行 48 kHz 单声道 PCM S16LE。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PcmUtils = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Float32 [-1,1] -> Int16 S16LE 采样 */
  function floatToInt16(floatSamples) {
    const out = new Int16Array(floatSamples.length);
    for (let i = 0; i < floatSamples.length; i++) {
      let s = Math.max(-1, Math.min(1, floatSamples[i]));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }

  /** Int16 -> Float32 [-1,1]（播放解码用） */
  function int16ToFloat(intSamples) {
    const out = new Float32Array(intSamples.length);
    for (let i = 0; i < intSamples.length; i++) {
      out[i] = intSamples[i] < 0 ? intSamples[i] / 0x8000 : intSamples[i] / 0x7fff;
    }
    return out;
  }

  /** ArrayBuffer -> Int16Array（注意字节序：S16LE 与平台字节序在主流设备上一致） */
  function bufferToInt16(buffer) {
    return new Int16Array(buffer);
  }

  /** 生成指定采样数的静音帧（Int16 全零） */
  function silenceInt16(sampleCount) {
    return new Int16Array(sampleCount);
  }

  /**
   * 流式重采样器（线性插值）：把任意采样率的 Float32 流持续转成目标采样率。
   * 内部保留未消费完的输入采样与分数读位置，跨 push 调用保持连续。
   */
  class StreamResampler {
    constructor(inputRate, outputRate) {
      this.ratio = inputRate / outputRate;
      this.buffer = new Float32Array(0); // 尚未消费的输入采样
      this.pos = 0; // 相对 buffer 起点的分数读位置
    }

    push(input) {
      if (input.length === 0) return new Float32Array(0);
      const buf = new Float32Array(this.buffer.length + input.length);
      buf.set(this.buffer, 0);
      buf.set(input, this.buffer.length);
      const out = [];
      let p = this.pos;
      while (Math.floor(p) + 1 < buf.length) {
        const idx = Math.floor(p);
        const frac = p - idx;
        out.push(buf[idx] * (1 - frac) + buf[idx + 1] * frac);
        p += this.ratio;
      }
      const dropped = Math.min(Math.floor(p), buf.length);
      this.buffer = buf.slice(dropped);
      this.pos = p - dropped;
      return Float32Array.from(out);
    }
  }

  return { floatToInt16, int16ToFloat, bufferToInt16, silenceInt16, StreamResampler };
});
