plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
}

android {
    namespace = "com.woodarddigital.soundbucket.core.download"

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

// A3: the download engine (one WorkManager worker per file), the download records' manager, the auto-download rules and
// the lookup the player uses to play a downloaded file.
dependencies {
    api(project(":core:model"))
    api(project(":core:network"))
    api(project(":core:data"))
    api(project(":core:database"))
    api(libs.work.runtime.ktx)
    api(libs.androidx.hilt.work)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.coil.network.okhttp)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)
    ksp(libs.hilt.work.compiler)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core.ktx)
    testImplementation(libs.androidx.test.ext.junit)
    testImplementation(libs.work.testing)
    testImplementation(libs.turbine)
}
