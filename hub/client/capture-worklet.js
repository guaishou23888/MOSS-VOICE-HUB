/**
 * 麦克风采集 AudioWorklet 处理器：把输入声道 0 的 Float32 采样
 * 逐块（128 帧）发回主线程，由主线程重采样到 16 kHz 并发送。
 */
class MossCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0]) {
      const copy = new Float32Array(input[0].length);
      copy.set(input[0]);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}

registerProcessor('moss-capture', MossCaptureProcessor);
