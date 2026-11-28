'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { PlayerCore } = require('../client/player-core.js');

function makeCore() {
  const sent = [];
  const core = new PlayerCore({ send: (obj) => sent.push(obj) });
  return { core, sent };
}

function pcmBuffer(samples) {
  return new ArrayBuffer(samples * 2);
}

function feedChunk(core, runId, turnId, chunkId, samples = 480) {
  core.handleContext({ run_id: runId, turn_id: turnId, chunk_id: chunkId });
  return core.handleBinary(pcmBuffer(samples));
}

test('正常播完：逐 chunk 回执 + 全部播完后 playback.completed', () => {
  const { core, sent } = makeCore();
  core.handleAudioStarted({ run_id: 'r1', turn_id: 't1' });
  const c1 = feedChunk(core, 'r1', 't1', 'c1');
  assert.equal(c1.durationMs, 10); // 480 采样 @48kHz = 10ms
  core.chunkFinished(c1);
  const c2 = feedChunk(core, 'r1', 't1', 'c2');
  core.handleAudioDone({ run_id: 'r1', turn_id: 't1' });
  // c2 还没播完，不应发 completed
  assert.deepEqual(
    sent.map((s) => s.action),
    ['playback.chunk.completed']
  );
  core.chunkFinished(c2);
  assert.deepEqual(sent, [
    { action: 'playback.chunk.completed', run_id: 'r1', turn_id: 't1', chunk_id: 'c1' },
    { action: 'playback.chunk.completed', run_id: 'r1', turn_id: 't1', chunk_id: 'c2' },
    { action: 'playback.completed', run_id: 'r1', turn_id: 't1' },
  ]);
  assert.equal(core.activeReplyCount(), 0);
});

test('done 先到、播完后才发 completed；无 chunk 的空回复也发 completed', () => {
  const { core, sent } = makeCore();
  core.handleAudioStarted({ run_id: 'r1', turn_id: 't1' });
  core.handleAudioDone({ run_id: 'r1', turn_id: 't1' });
  assert.deepEqual(sent, [{ action: 'playback.completed', run_id: 'r1', turn_id: 't1' }]);
});

test('打断：已播完 chunk 先回执，再发 playback.stopped 带 played_audio_ms', () => {
  const { core, sent } = makeCore();
  core.handleAudioStarted({ run_id: 'r1', turn_id: 't1' });
  const c1 = feedChunk(core, 'r1', 't1', 'c1');
  const c2 = feedChunk(core, 'r1', 't1', 'c2');
  // 适配层行为：c1 真正播完先补回执，然后停播并以 c2 已播 120ms 调 handleStop
  core.chunkFinished(c1);
  core.handleStop({ run_id: 'r1', turn_id: 't1' }, 120);
  assert.deepEqual(sent, [
    { action: 'playback.chunk.completed', run_id: 'r1', turn_id: 't1', chunk_id: 'c1' },
    { action: 'playback.stopped', run_id: 'r1', turn_id: 't1', played_audio_ms: 120 },
  ]);
  // stop 后 c2 的迟到播完回调不再发任何回执
  core.chunkFinished(c2);
  assert.equal(sent.length, 2);
  // interrupted 作为最终状态清理该回复，且不重复发 stopped
  core.handleInterrupted({ run_id: 'r1', turn_id: 't1' });
  assert.equal(sent.length, 2);
  assert.equal(core.activeReplyCount(), 0);
});

test('打断时还没开始播：played_audio_ms 为 0', () => {
  const { core, sent } = makeCore();
  core.handleAudioStarted({ run_id: 'r1', turn_id: 't1' });
  core.handleStop({ run_id: 'r1', turn_id: 't1' }, 0);
  assert.deepEqual(sent, [
    { action: 'playback.stopped', run_id: 'r1', turn_id: 't1', played_audio_ms: 0 },
  ]);
});

test('stop 后迟到的 context/二进制不再入队', () => {
  const { core, sent } = makeCore();
  core.handleAudioStarted({ run_id: 'r1', turn_id: 't1' });
  feedChunk(core, 'r1', 't1', 'c1');
  core.handleStop({ run_id: 'r1', turn_id: 't1' }, 5);
  const late = feedChunk(core, 'r1', 't1', 'c2');
  assert.equal(late, null);
  assert.equal(sent.filter((s) => s.action === 'playback.stopped').length, 1);
});

test('没有 context 的二进制帧被丢弃并触发 onError', () => {
  const { core } = makeCore();
  let error = null;
  core.onError = (err) => (error = err);
  const chunk = core.handleBinary(pcmBuffer(480));
  assert.equal(chunk, null);
  assert.ok(error instanceof Error);
});
