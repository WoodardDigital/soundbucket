import com.android.build.api.dsl.ApplicationExtension

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
    alias(libs.plugins.roborazzi)
}

// CI passes -PversionCode and -PversionName (from the android-v* tag). Local builds get 1 and a dev name.
val appVersionCode = (findProperty("versionCode") as String?)?.toInt() ?: 1
val appVersionName = (findProperty("versionName") as String?) ?: "0.1.0-dev"

// Release signing comes from the environment (see .github/workflows/android.yml). Without it, release builds are unsigned.
val keystorePath: String? = System.getenv("SB_KEYSTORE_FILE")

extensions.configure<ApplicationExtension> {
    namespace = "com.woodarddigital.soundbucket"

    defaultConfig {
        applicationId = "com.woodarddigital.soundbucket"
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
        // App Links (invite, reset, Drive return) verify against the default server's host. Without one the filter
        // names a reserved .invalid host that never verifies, and links open in the browser instead.
        val defaultServer = providers.environmentVariable("SB_DEFAULT_SERVER_URL").orElse("").get()
        manifestPlaceholders["appLinkHost"] =
            defaultServer.substringAfter("://").substringBefore('/').substringBefore(':').ifBlank { "app-links.invalid" }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("SB_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("SB_KEY_ALIAS")
                keyPassword = System.getenv("SB_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (keystorePath != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }

    // Robolectric needs the merged resources and manifest to start the Compose screenshot tests.
    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

// Roborazzi: baselines are committed under app/src/test/screenshots (recordRoborazziDebug / verifyRoborazziDebug).
roborazzi {
    outputDir.set(layout.projectDirectory.dir("src/test/screenshots"))
}

dependencies {
    implementation(project(":core:model"))
    implementation(project(":core:network"))
    implementation(project(":core:data"))
    implementation(project(":core:designsystem"))
    // Placeholders for later phases; they are part of the graph so the module layout is built and checked from day one.
    implementation(project(":core:database"))
    implementation(project(":core:player"))
    implementation(project(":core:download"))
    implementation(project(":core:upload"))
    implementation(project(":widget"))

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.hilt.navigation.compose)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)
    // WorkManager is initialised on demand through SoundBucketApp (Configuration.Provider + HiltWorkerFactory).
    implementation(libs.androidx.hilt.work)
    ksp(libs.hilt.work.compiler)
    implementation(libs.work.runtime.ktx)
    implementation(libs.coil.compose)
    implementation(libs.coil.network.okhttp)
    implementation(libs.zxing.core)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)

    // Compose screenshot tests (Robolectric native graphics + Roborazzi). No Hilt, no emulator.
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core.ktx)
    testImplementation(libs.compose.ui.test.junit4)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.roborazzi.junit.rule)
    debugImplementation(libs.compose.ui.test.manifest)
}
