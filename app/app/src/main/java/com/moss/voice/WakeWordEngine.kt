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

    /**
     * 模型直接从 assets 加载：传 AssetManager 时 sherpa-onnx 把配置里的路径
     * 当作 asset 相对路径解析。旧版传绝对文件路径 + AssetManager，native 层
     * 会去 assets 里找 /data/user/0/... 直接 FATAL 闪退（v0.2.0/v0.2.1 缺陷）。
     * 构造前逐个校验 asset 存在且非空，缺失时走 onError 而不是进 native 崩溃。
     */
    private fun assetPath(name: String): String {
        val path = "kws/$name"
        context.assets.open(path).use { input ->
            require(input.available() > 0) { "模型文件为空: $path" }
        }
        return path
    }

    private fun initSpotter() {
        val config = KeywordSpotterConfig(
            featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = assetPath("encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                    decoder = assetPath("decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                    joiner = assetPath("joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                ),
                tokens = assetPath("tokens.txt"),
                numThreads = 2,
                modelType = "zipformer2",
            ),
            maxActivePaths = 4,
            keywordsFile = assetPath("keywords.txt"),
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
