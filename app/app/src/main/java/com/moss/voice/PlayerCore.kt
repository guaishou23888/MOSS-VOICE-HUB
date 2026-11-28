package com.moss.voice

import org.json.JSONObject

/**
 * 播放队列 + 回执状态机，从 Web 版 client/player-core.js 移植（纯逻辑，与音频设备解耦）。
 *
 * 协议（依 MOSS-Live 官方场景指南 + API reference）：
 *  - response.audio.context 给出下一段二进制音频的 run_id/turn_id/chunk_id，二进制帧紧随其后；
 *  - 音频为 48 kHz 单声道 PCM S16LE，按序播放；
 *  - chunk 真正播完 -> playback.chunk.completed（顶层 run_id/turn_id/chunk_id）；
 *  - 收到 response.audio.done 且该回复全部播完 -> playback.completed；
 *  - response.audio.stop：适配层先停播清队列、补发已播 chunk 回执，再 handleStop 发
 *    playback.stopped，played_audio_ms = 当前未播完 chunk 已播毫秒数（未开始=0）；
 *  - response.interrupted：该回复的最终状态，标记结束并清理。
 */
class PlayerCore(private val send: (JSONObject) -> Unit) {

    data class Chunk(
        val runId: String,
        val turnId: String,
        val chunkId: String,
        val buffer: ByteArray,
        val samples: Int,
        val durationMs: Double,
        var finished: Boolean = false,
    )

    private class Reply(
        val runId: String,
        val turnId: String,
    ) {
        val key: String = "$runId\u0000$turnId"
        val chunks = mutableListOf<Chunk>()
        var doneReceived = false
        var completedSent = false
        var stopped = false
        var ended = false
    }

    private val replies = LinkedHashMap<String, Reply>()
    private val pendingContexts = ArrayDeque<Triple<String, String, String>>() // runId, turnId, chunkId
    private val finishedKeys = HashSet<String>()

    /** 适配层回调：新 chunk 入队时触发，由 AudioPlayer 负责真正播放 */
    var onChunkReady: ((Chunk) -> Unit)? = null

    /** 异常回调（如二进制帧没有对应 context） */
    var onError: ((String) -> Unit)? = null

    private fun keyOf(runId: String, turnId: String) = "$runId\u0000$turnId"

    private fun isFinished(runId: String, turnId: String) = finishedKeys.contains(keyOf(runId, turnId))

    private fun reply(runId: String, turnId: String, create: Boolean = true): Reply? {
        val key = keyOf(runId, turnId)
        replies[key]?.let { return it }
        if (!create) return null
        val r = Reply(runId, turnId)
        replies[key] = r
        return r
    }

    /** response.audio.started */
    fun handleAudioStarted(runId: String, turnId: String) {
        if (isFinished(runId, turnId)) return
        reply(runId, turnId)
    }

    /** response.audio.context：记录下一帧二进制音频的归属 */
    fun handleContext(runId: String, turnId: String, chunkId: String) {
        if (isFinished(runId, turnId)) return
        reply(runId, turnId)
        pendingContexts.addLast(Triple(runId, turnId, chunkId))
    }

    /** 二进制音频帧：与最早的待配对 context 配对并入队 */
    fun handleBinary(buffer: ByteArray): Chunk? {
        val ctx = pendingContexts.removeFirstOrNull()
        if (ctx == null) {
            onError?.invoke("收到没有 context 的二进制音频帧，已丢弃")
            return null
        }
        val (runId, turnId, chunkId) = ctx
        val r = reply(runId, turnId) ?: return null
        if (r.stopped || r.ended) return null
        val samples = buffer.size / 2
        val chunk = Chunk(
            runId = runId,
            turnId = turnId,
            chunkId = chunkId,
            buffer = buffer,
            samples = samples,
            durationMs = samples * 1000.0 / SAMPLE_RATE,
        )
        r.chunks.add(chunk)
        onChunkReady?.invoke(chunk)
        return chunk
    }

    /** 适配层确认某个 chunk 已真正播完时调用 */
    fun chunkFinished(chunk: Chunk) {
        val r = replies[keyOf(chunk.runId, chunk.turnId)] ?: return
        if (r.stopped || r.ended) return
        val target = r.chunks.firstOrNull { it.chunkId == chunk.chunkId } ?: return
        if (target.finished) return
        target.finished = true
        send(
            JSONObject()
                .put("action", "playback.chunk.completed")
                .put("run_id", r.runId)
                .put("turn_id", r.turnId)
                .put("chunk_id", target.chunkId)
        )
        maybeComplete(r)
    }

    /** response.audio.done：该回复音频已全部下发，等本地播完再发 completed */
    fun handleAudioDone(runId: String, turnId: String) {
        if (isFinished(runId, turnId)) return
        val r = reply(runId, turnId) ?: return
        r.doneReceived = true
        maybeComplete(r)
    }

    private fun maybeComplete(r: Reply) {
        if (r.completedSent || r.stopped || r.ended) return
        if (!r.doneReceived) return
        if (!r.chunks.all { it.finished }) return
        r.completedSent = true
        send(
            JSONObject()
                .put("action", "playback.completed")
                .put("run_id", r.runId)
                .put("turn_id", r.turnId)
        )
        retire(r)
    }

    /**
     * response.audio.stop：适配层已停播并清队列、并已逐个 chunkFinished 补发已播回执后调用。
     * 这里只发 playback.stopped；playedAudioMs 为当前未播完 chunk 已播毫秒数（未开始=0）。
     */
    fun handleStop(runId: String, turnId: String, playedAudioMs: Int = 0) {
        pendingContexts.removeAll { it.first == runId && it.second == turnId }
        val r = reply(runId, turnId, create = false)
        if (r != null) {
            if (r.stopped || r.ended) return
            r.stopped = true
            r.chunks.retainAll { it.finished }
        }
        send(
            JSONObject()
                .put("action", "playback.stopped")
                .put("run_id", runId)
                .put("turn_id", turnId)
                .put("played_audio_ms", maxOf(0, playedAudioMs))
        )
    }

    /** response.interrupted：该回复的最终状态，标记结束、清理进行中状态 */
    fun handleInterrupted(runId: String, turnId: String) {
        pendingContexts.removeAll { it.first == runId && it.second == turnId }
        val r = reply(runId, turnId, create = false) ?: return
        r.ended = true
        retire(r)
    }

    /** response.ended：回复结束（正常完成/未开口中止/失败），清理残留状态 */
    fun handleEnded(runId: String, turnId: String) {
        val r = reply(runId, turnId, create = false) ?: return
        retire(r)
    }

    private fun retire(r: Reply) {
        replies.remove(r.key)
        finishedKeys.add(r.key)
    }

    fun activeReplyCount(): Int = replies.size

    companion object {
        const val SAMPLE_RATE = 48000
    }
}
