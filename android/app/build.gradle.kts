plugins {
    id("com.android.application")
}

// Release builds are signed with your key when these are set (GitHub Actions takes them from
// the repository's secrets); otherwise with the debug key, which is fine for trying it out.
val keystore = System.getenv("AW_KEYSTORE")

android {
    namespace = "dev.agentwatch.phone"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.agentwatch.phone"
        minSdk = 29
        targetSdk = 36
        // Release builds take these from the version tag; each must be higher than the last.
        versionCode = System.getenv("AW_VERSION_CODE")?.toInt() ?: 1
        versionName = System.getenv("AW_VERSION") ?: "0.1.1"
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("AW_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("AW_KEY_ALIAS")
                keyPassword = System.getenv("AW_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
}

dependencies {
    // Google's QR scanner: it runs in Google Play services, so the app needs no camera permission.
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
}
