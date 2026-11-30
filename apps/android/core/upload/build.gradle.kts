plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
}

android {
    namespace = "com.woodarddigital.soundbucket.core.upload"

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

// A5: uploads. A foreground WorkManager worker (dataSync) sends sized part PUTs, resumable from GET /api/uploads/:id.
dependencies {
    api(project(":core:model"))
    api(project(":core:network"))
    api(project(":core:data"))
    api(project(":core:database"))
    api(libs.work.runtime.ktx)
    api(libs.androidx.hilt.work)
    implementation(libs.androidx.datastore.preferences)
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
