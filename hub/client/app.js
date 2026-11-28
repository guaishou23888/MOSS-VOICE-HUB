'use strict';
/* MOSS-Live 手机网页客户端
 * 流程（依官方文档）：连中转 WS -> attach_session -> session_attached 后开麦 ->
 * 麦克风音频转 16kHz PCM S16LE 持续以二进制帧发送（播放期间不停） ->
 * 下行 48kHz PCM 按 context 顺序播放，并按真实播放进度发回执 ->
 * response.audio.stop 时停播清队列并回 playback.stopped。
 */

const TOKEN = document.querySelector('meta[name="access-token"]').content;
const SAMPLE_RATE_DOWN = 48000;
const FRAME_SAMPLES_UP = 640; // 40ms @ 16kHz

const statusEl = document.getElementById('status');
const toggleBtn = document.getElementById('toggleBtn');
const userCaptionEl = document.getElementById('userCaption');
const modelCaptionEl = document.getElementById('modelCaption');
const logEl = document.getElementById('log');
const wakeToggle = document.getElementById('wakeToggle');
const wakeNote = document.getElementById('wakeNote');

function setStatus(text) {
  statusEl.textContent = text;
}

function appendLog(who, text, cls) {
  if (!text) return;
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const b = document.createElement('b');
  b.textContent = who + '：';
  li.appendChild(b);
  li.appendChild(document.createTextNode(text));
  logEl.appendChild(li);
  li.scrollIntoView({ block: 'nearest' });
}

/* ---------------- 播放适配层：WebAudio 调度 + 向 PlayerCore 报告真实进度 ---------------- */

class WebAudioPlayer {
  constructor(ctx, core) {
    this.ctx = ctx;
    this.core = core;
    this.entries = []; // 已排期条目（按播放顺序）
    this.nextStartTime = 0;
    core.onChunkReady = (chunk) => this.schedule(chunk);
  }

  schedule(chunk) {
    const ab = chunk.buffer;
    const int16 = new Int16Array(ab, 0, Math.floor(ab.byteLength / 2));
    const floats = PcmUtils.int16ToFloat(int16);
    const buffer = this.ctx.createBuffer(1, floats.length, SAMPLE_RATE_DOWN);
    buffer.copyToChannel(floats, 0);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    const startAt = Math.max(this.ctx.currentTime + 0.03, this.nextStartTime);
    const entry = { chunk, source, startAt, durationMs: chunk.durationMs, ended: false, cancelled: false };
    source.onended = () => {
      entry.ended = true;
      if (!entry.cancelled) this.core.chunkFinished(chunk);
    };
    source.start(startAt);
    this.nextStartTime = startAt + buffer.duration;
    this.entries.push(entry);
  }

  /**
   * 停掉某个回复：先给已真正播完的 chunk 补发回执，
   * 返回当前未播完 chunk 已播出的毫秒数（没开始播为 0）。
   */
  stopReply(runId, turnId) {
    const now = this.ctx.currentTime;
    let playedMs = 0;
    let currentSeen = false;
    for (const entry of this.entries) {
      if (entry.chunk.runId !== runId || entry.chunk.turnId !== turnId || entry.cancelled) continue;
      const endAt = entry.startAt + entry.durationMs / 1000;
      if (!entry.ended && endAt <= now) {
        entry.ended = true;
        this.core.chunkFinished(entry.chunk);
      }
      if (!entry.ended && !currentSeen) {
        currentSeen = true;
        playedMs = entry.startAt <= now
          ? Math.min(entry.durationMs, Math.max(0, (now - entry.startAt) * 1000))
          : 0;
      }
      entry.cancelled = true;
      entry.source.onended = null;
      try { entry.source.stop(); } catch { /* 已结束 */ }
      try { entry.source.disconnect(); } catch { /* 已断开 */ }
    }
    this.entries = this.entries.filter((e) => !(e.chunk.runId === runId && e.chunk.turnId === turnId));
    this.nextStartTime = this.entries.length
      ? Math.max(...this.entries.map((e) => e.startAt + e.durationMs / 1000))
      : 0;
    return playedMs;
  }

  stopAll() {
    for (const entry of this.entries) {
      entry.cancelled = true;
      entry.source.onended = null;
      try { entry.source.stop(); } catch { /* 已结束 */ }
      try { entry.source.disconnect(); } catch { /* 已断开 */ }
    }
    this.entries = [];
    this.nextStartTime = 0;
  }
}

/* ---------------- 会话状态 ---------------- */

let ws = null;
let audioCtx = null;
let player = null;
let core = null;
let mediaStream = null;
let captureNodes = [];
let resampler = null;
let outAcc = new Float32Array(0);
let pingTimer = null;
let live = false;
let sessionId = null;

function sendEvent(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function onCaptureSamples(float32) {
  if (!live || !resampler) return;
  const out = resampler.push(float32);
  if (out.length) {
    const merged = new Float32Array(outAcc.length + out.length);
    merged.set(outAcc, 0);
    merged.set(out, outAcc.length);
    outAcc = merged;
  }
  while (outAcc.length >= FRAME_SAMPLES_UP) {
    const frame = outAcc.slice(0, FRAME_SAMPLES_UP);
    outAcc = outAcc.slice(FRAME_SAMPLES_UP);
    const pcm = PcmUtils.floatToInt16(frame);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(pcm.buffer);
  }
}

async function startCapture() {
  const source = audioCtx.createMediaStreamSource(mediaStream);
  captureNodes.push(source);
  resampler = new PcmUtils.StreamResampler(audioCtx.sampleRate, 16000);
  if (audioCtx.audioWorklet) {
    try {
      await audioCtx.audioWorklet.addModule('capture-worklet.js');
      const node = new AudioWorkletNode(audioCtx, 'moss-capture');
      node.port.onmessage = (e) => onCaptureSamples(e.data);
      source.connect(node);
      captureNodes.push(node);
      return;
    } catch (err) {
      console.warn('AudioWorklet 不可用，降级 ScriptProcessor:', err);
    }
  }
  // 降级：ScriptProcessor（老浏览器）
  const proc = audioCtx.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = (e) => onCaptureSamples(e.inputBuffer.getChannelData(0).slice());
  source.connect(proc);
  proc.connect(audioCtx.destination);
  captureNodes.push(proc);
}

function stopCapture() {
  for (const node of captureNodes) {
    try { node.disconnect(); } catch { /* 已断开 */ }
  }
  captureNodes = [];
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  resampler = null;
  outAcc = new Float32Array(0);
}

async function start() {
  toggleBtn.disabled = true;
  setStatus('正在连接…');
  try {
    audioCtx = new AudioContext();
    await audioCtx.resume();
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    setStatus('无法使用麦克风/音频：' + err.message);
    toggleBtn.disabled = false;
    return;
  }

  core = new PlayerCore.PlayerCore({ send: sendEvent });
  core.onError = (err) => console.warn(err.message);
  player = new WebAudioPlayer(audioCtx, core);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?t=${encodeURIComponent(TOKEN)}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    setStatus('已连中转，正在创建会话…');
    sendEvent({ action: 'attach_session', session_id: null, delegation: { type: 'client' } });
    pingTimer = setInterval(() => sendEvent({ action: 'ping' }), 25000);
  };

  ws.onmessage = async (e) => {
    if (e.data instanceof ArrayBuffer) {
      core.handleBinary(e.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    const data = msg.data || {};
    switch (msg.action) {
      case 'session_attached':
        sessionId = data.session_id || null;
        live = true;
        setStatus('已连接，可以说话了（会话 ' + (sessionId || '?') + (data.delegation === 'client' ? '，委派已启用' : '，委派未启用') + '）');
        sendEvent({ action: 'mic_state', enabled: true });
        await startCapture();
        toggleBtn.textContent = '结束对话';
        toggleBtn.classList.add('live');
        toggleBtn.disabled = false;
        break;
      case 'input.speech.started':
        setStatus('正在听你说…');
        break;
      case 'input.speech.stopped':
        setStatus('它在想…');
        break;
      case 'input.transcript.updated':
      case 'input.transcript.revised':
        if (data.text) userCaptionEl.textContent = data.text;
        break;
      case 'input.transcript.done':
        if (data.text) {
          userCaptionEl.textContent = data.text;
          appendLog('你', data.text, 'user');
        }
        break;
      case 'output.transcript.updated':
        if (data.text) modelCaptionEl.textContent = data.text;
        break;
      case 'output.transcript.done':
        if (data.text) {
          modelCaptionEl.textContent = data.text;
          appendLog('它', data.text, 'model');
        }
        break;
      case 'response.audio.started':
        core.handleAudioStarted(data);
        setStatus('它正在回答…');
        break;
      case 'response.audio.context':
        core.handleContext(data);
        break;
      case 'response.audio.done':
        core.handleAudioDone(data);
        break;
      case 'response.audio.stop': {
        const playedMs = player.stopReply(data.run_id, data.turn_id);
        core.handleStop(data, playedMs);
        break;
      }
      case 'response.interrupted': {
        const playedMs = player.stopReply(data.run_id, data.turn_id);
        core.handleStop(data, playedMs);
        core.handleInterrupted(data);
        setStatus('已被打断，继续说吧');
        break;
      }
      case 'response.ended':
        core.handleEnded(data);
        if (live) setStatus('已连接，可以说话了');
        break;
      case 'relay.error':
        setStatus('中转错误：' + (data.message || data.code || '未知'));
        break;
      case 'error':
        setStatus('服务错误：' + [data.code, data.message].filter(Boolean).join(' '));
        break;
      case 'session.closing':
        setStatus('服务即将断开…');
        break;
      default:
        break;
    }
  };

  ws.onclose = () => {
    if (live) setStatus('连接已断开');
    cleanup();
  };
  ws.onerror = () => {
    setStatus('连接出错');
  };
}

function cleanup() {
  live = false;
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  stopCapture();
  if (player) { player.stopAll(); player = null; }
  core = null;
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  ws = null;
  sessionId = null;
  toggleBtn.textContent = '开始对话';
  toggleBtn.classList.remove('live');
  toggleBtn.disabled = false;
}

function end() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    sendEvent({ action: 'mic_state', enabled: false });
    ws.close();
  }
  cleanup();
  setStatus('已结束');
}

toggleBtn.addEventListener('click', () => {
  if (live || ws) end();
  else start();
});

/* ---------------- 保持屏幕常亮（Wake Lock） ---------------- */

let wakeLock = null;

async function applyWakeLock(on) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (on) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* 系统拒绝/页面不可见时忽略，切回前台会重试 */
  }
}

if (!('wakeLock' in navigator)) {
  wakeToggle.disabled = true;
  wakeNote.hidden = false;
}
wakeToggle.addEventListener('change', () => applyWakeLock(wakeToggle.checked));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wakeToggle.checked) applyWakeLock(true);
});
