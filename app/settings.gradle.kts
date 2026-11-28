pluginManagement {
    repositories {
        gradlePluginPortal()
        google()
        mavenCentral()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        // 本地预置仓库（curl 预下载）：沙箱的 other_tcp 权限会拦截 Gradle 自身的
        // TCP 下载（响应被注入权限提示），故应用依赖先从这里取，远程仅作兜底。
        maven { url = uri("file:///home/hatch/workspace/android-dev/local-maven-repo") }
        google()
        mavenCentral()
    }
}
rootProject.name = "MossVoice"
include(":app")
