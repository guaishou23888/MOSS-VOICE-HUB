#!/usr/bin/env bash
# 在本机（沙箱 VM）构建 debug APK 的一键脚本。
# 处理三件本机特有的事：
#  1) 工具链都在 ~/workspace/android-dev 下（JDK17 / SDK / GRADLE_USER_HOME）；
#  2) 出口代理会重置 Java 的直连 CONNECT，需经本地 proxy-shim（预置认证）转发，
#     shim 没在跑时本脚本会拉起它（凭据读环境变量 https_proxy）；
#  3) Gradle daemon 进程在本沙箱里回环网络会被 reset，必须 in-process 构建：
#     不设 org.gradle.jvmargs，改用 GRADLE_OPTS 给客户端 JVM 堆与 IPv4 栈。
set -euo pipefail
cd "$(dirname "$0")"

export JAVA_HOME="${JAVA_HOME:-$HOME/workspace/android-dev/jdk17}"
export PATH="$JAVA_HOME/bin:$PATH"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/workspace/android-dev/gradle-home}"
export GRADLE_OPTS="-Xmx1536m -Dfile.encoding=UTF-8 -Djava.net.preferIPv4Stack=true"

if ! curl -s -o /dev/null --max-time 3 -x http://127.0.0.1:18080 https://dl.google.com/; then
  echo "启动 proxy-shim…"
  (nohup python3 "$HOME/workspace/android-dev/proxy-shim.py" >/tmp/proxy-shim.log 2>&1 &)
  sleep 1
fi

./gradlew --no-daemon assembleDebug "$@"

# 16KB 页对齐：AGP 8.2 的 zipalign 只做 4KB 对齐，Android 15+ 16KB 页设备
# 打开时会报「应用不符合 16KB 对齐要求」。原生 .so 本身段对齐已是 16KB，
# 这里把 APK 内未压缩 .so 的数据偏移重排到 16KB 边界，再用 debug keystore 重签。
APK="app/build/outputs/apk/debug/app-debug.apk"
SDK="${ANDROID_HOME:-$HOME/workspace/android-dev/sdk}"
APKSIGNER="$(ls "$SDK"/build-tools/*/apksigner 2>/dev/null | sort -V | tail -1)"
KS="$(dirname "$0")/debug.keystore"
if [ -n "$APKSIGNER" ] && command -v python3 >/dev/null; then
  if [ ! -f "$KS" ]; then
    "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KS" -storepass android -keypass android \
      -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
      -dname 'C=US,O=Android,CN=Android Debug' >/dev/null 2>&1
  fi
  python3 "$(dirname "$0")/realign16k.py" "$APK" "$APK.unsigned"
  "$APKSIGNER" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
    --out "$APK.signed" "$APK.unsigned"
  mv "$APK.signed" "$APK"
  rm -f "$APK.unsigned"
  echo "16KB 对齐重签完成: $APK"
fi
