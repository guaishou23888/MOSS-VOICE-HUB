package com.moss.voice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * 48 kHz PCM 播放适配层：把 PlayerCore 入队的 chunk 按序写入 AudioTrack，
 * 用 playbackHeadPosition 跟踪真实播放进度，chunk 真播完才回调 core.chunkFinished。
 *
 * 简化说明：单条 AudioTrack 流，stopReply 时 pause+flush 会清掉硬件缓冲里
 * 尚未播出的全部音频（同一时刻实际只有一个回复在播，与 Web 版语义一致）。
 */
class AudioPlayer(private val core: PlayerCore) {

    private data class Written(
        val chunk: PlayerCore.Chunk,
        val startFrame: Long,
        val endFrame: Long,
        var reported: Boolean = false,
    )

    private val queue = LinkedBlockingQueue<PlayerCore.Chunk>()
    private val written = mutableListOf<Written>()
    private val lock = Object()

    @Volatile
    private var running = false
    private var thread: Thread? = null
    private var track: AudioTrack? = null
    private var framesWritten: Long = 0

    fun start() {
        if (running) return
        running = true
        thread = Thread({ loop() }, "moss-player").apply { start() }
    }

    fun enqueue(chunk: PlayerCore.Chunk) {
        queue.offer(chunk)
    }

    private fun ensureTrack(): AudioTrack {
        track?.let { if (it.state == AudioTrack.STATE_INITIALIZED) return it }
        val minBuf = AudioTrack.getMinBufferSize(
            PlayerCore.SAMPLE_RATE,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val t = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(PlayerCore.SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build()
            )
            .setBufferSizeInBytes(maxOf(minBuf, PlayerCore.SAMPLE_RATE * 2)) // ≥1 秒缓冲
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        t.play()
        track = t
        framesWritten = 0
        return t
    }

    private fun headFrames(t: AudioTrack): Long =
        t.playbackHeadPosition.toLong() and 0xFFFFFFFFL

    /** 把已写入且确实播完的 chunk 逐个报告给 core（补发回执也走这里） */
    private fun reportFinished(t: AudioTrack) {
        val head = headFrames(t)
        val done = mutableListOf<Written>()
        synchronized(lock) {
            for (w in written) {
                if (!w.reported && w.endFrame <= head) {
                    w.reported = true
                    done.add(w)
                }
            }
        }
        for (w in done) core.chunkFinished(w.chunk)
    }

    private fun loop() {
        while (running) {
            val chunk = try {
                queue.poll(50, TimeUnit.MILLISECONDS)
            } catch (e: InterruptedException) {
                break
            }
            val t = track
            if (chunk == null) {
                if (t != null && t.state == AudioTrack.STATE_INITIALIZED) reportFinished(t)
                continue
            }
            val tr = ensureTrack()
            val start = framesWritten
            var off = 0
            while (off < chunk.buffer.size && running) {
                val n = tr.write(chunk.buffer, off, chunk.buffer.size - off)
                if (n < 0) break
                off += n
            }
            framesWritten += chunk.samples
            synchronized(lock) { written.add(Written(chunk, start, framesWritten)) }
            reportFinished(tr)
        }
    }

    /**
     * 停掉某个回复：清掉未写入的排队 chunk；已写入的先补发播完回执；
     * 返回当前未播完 chunk 已播出的毫秒数（没开始播为 0）。
     */
    fun stopReply(runId: String, turnId: String): Int {
        queue.removeIf { it.runId == runId && it.turnId == turnId }
        val t = track ?: return 0
        if (t.state != AudioTrack.STATE_INITIALIZED) return 0
        reportFinished(t)
        val head = headFrames(t)
        var playedMs = 0
        synchronized(lock) {
            val current = written.firstOrNull {
                it.chunk.runId == runId && it.chunk.turnId == turnId && !it.reported
            }
            if (current != null && head > current.startFrame) {
                val ms = (head - current.startFrame) * 1000.0 / PlayerCore.SAMPLE_RATE
                playedMs = minOf(current.chunk.durationMs, ms).toInt()
            }
        }
        try {
            t.pause()
            t.flush()
        } catch (_: IllegalStateException) {
        }
        synchronized(lock) { written.clear() }
        framesWritten = 0
        try {
            t.play()
        } catch (_: IllegalStateException) {
        }
        return playedMs
    }

    fun stopAll() {
        queue.clear()
        val t = track
        if (t != null) {
            try {
                t.pause()
                t.flush()
                t.release()
            } catch (_: IllegalStateException) {
            }
            track = null
        }
        synchronized(lock) { written.clear() }
        framesWritten = 0
    }

    fun release() {
        running = false
        thread?.interrupt()
        thread = null
        stopAll()
    }
}
