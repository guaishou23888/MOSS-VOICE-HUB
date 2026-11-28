package com.moss.voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import java.io.File

/**
 * 离线唤醒词监听：sherpa-onnx KWS（zipformer wenetspeech 3.3M，assets/kws）。
 * AudioRecord 16 kHz 持续采集，命中唤醒词回调 onWakeWord。
 * 唤醒词在 assets/kws/keywords.txt 里定义，当前为「你好小莫」「小莫小莫」。
 */
class WakeWordEngine(
    private val context: Context,
    private val onWakeWord: (String) -> Unit,
    private val onError: (String) -> Unit,
) {
    @Volatile
    private var running = false
    private var thread: Thread? = null
    private var recorder: AudioRecord? = null
    private var spotter: KeywordSpotter? = null
    private var stream: OnlineStream? = null

    val isRunning: Boolean get() = running

    /** 把 assets/kws 模型文件释放到 filesDir（sherpa-onnx 用文件路径加载最稳妥） */
    private fun ensureModelDir(): File {
        val dir = File(context.filesDir, "kws")
        val names = context.assets.list("kws") ?: emptyArray()
        for (name in names) {
            val out = File(dir, name)
            if (!out.exists() || out.length() == 0L) {
                dir.mkdirs()
                context.assets.open("kws/$name").use { input ->
                    out.outputStream().use { input.copyTo(it) }
                }
            }
        }
        return dir
    }

    private fun initSpotter() {
        val dir = ensureModelDir()
        val config = KeywordSpotterConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = File(dir, "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx").absolutePath,
                    decoder = File(dir, "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx").absolutePath,
                    joiner = File(dir, "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx").absolutePath,
                ),
                tokens = File(dir, "tokens.txt").absolutePath,
                numThreads = 2,
                modelType = "zipformer2",
            ),
            maxActivePaths = 4,
            keywordsFile = File(dir, "keywords.txt").absolutePath,
            keywordsScore = 1.0f,
            keywordsThreshold = 0.25f,
            numTrailingBlanks = 1,
        )
        spotter = KeywordSpotter(context.assets, config)
        stream = spotter!!.createStream("")
    }

    @SuppressLint("MissingPermission") // 调用方（Service）已确保 RECORD_AUDIO 已授权
    fun start() {
        if (running) return
        try {
            if (spotter == null) initSpotter()
        } catch (e: Throwable) {
            onError("唤醒词引擎初始化失败：${e.message}")
            return
        }
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) {
            onError("AudioRecord 不支持 16kHz 采集")
            return
        }
        val rec = AudioRecord(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuf, FRAME_SAMPLES * 2 * 4),
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            onError("麦克风初始化失败（可能被占用）")
            rec.release()
            return
        }
        recorder = rec
        running = true
        rec.startRecording()
        thread = Thread({ loop(rec) }, "moss-kws").apply { start() }
        Log.i(TAG, "唤醒词监听已启动")
    }

    private fun loop(rec: AudioRecord) {
        val sp = spotter ?: return
        val st = stream ?: return
        val shorts = ShortArray(FRAME_SAMPLES)
        val floats = FloatArray(FRAME_SAMPLES)
        while (running) {
            val n = rec.read(shorts, 0, shorts.size)
            if (n <= 0) continue
            for (i in 0 until n) floats[i] = shorts[i] / 32768f
            val input = if (n == floats.size) floats else floats.copyOf(n)
            try {
                st.acceptWaveform(input, SAMPLE_RATE)
                while (sp.isReady(st)) {
                    sp.decode(st)
                    val result = sp.getResult(st)
                    if (result.keyword.isNotEmpty()) {
                        val kw = result.keyword
                        sp.reset(st)
                        onWakeWord(kw)
                    }
                }
            } catch (e: Throwable) {
                Log.e(TAG, "KWS 解码异常", e)
                onError("唤醒词解码异常：${e.message}")
                break
            }
        }
    }

    fun stop() {
        running = false
        try {
            recorder?.stop()
        } catch (_: IllegalStateException) {
        }
        recorder?.release()
        recorder = null
        thread?.join(500)
        thread = null
    }

    fun release() {
        stop()
        stream?.release()
        stream = null
        spotter?.release()
        spotter = null
    }

    companion object {
        private const val TAG = "WakeWordEngine"
        const val SAMPLE_RATE = 16000
        private const val FRAME_SAMPLES = 1600 // 100ms @ 16kHz
    }
}
