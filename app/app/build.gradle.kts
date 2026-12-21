plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.moss.voice"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.moss.voice"
        minSdk = 28
        targetSdk = 34
        versionCode = 2
        versionName = "0.2.0"
        // 目标机 Redmi Note 7 为 arm64，只打 arm64-v8a 减小体积
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += setOf("META-INF/INDEX.LIST", "META-INF/io.netty.versions.properties")
        }
    }
}

dependencies {
    implementation(files("libs/sherpa-onnx-2.0.3.aar"))
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
