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
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/workspace/android-dev/gradle-home}"
export GRADLE_OPTS="-Xmx1536m -Dfile.encoding=UTF-8 -Djava.net.preferIPv4Stack=true"

if ! curl -s -o /dev/null --max-time 3 -x http://127.0.0.1:18080 https://dl.google.com/; then
  echo "启动 proxy-shim…"
  (nohup python3 "$HOME/workspace/android-dev/proxy-shim.py" >/tmp/proxy-shim.log 2>&1 &)
  sleep 1
fi

exec ./gradlew --no-daemon assembleDebug "$@"
