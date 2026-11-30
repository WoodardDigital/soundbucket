plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
}

android {
    namespace = "com.woodarddigital.soundbucket.core.network"
    buildFeatures { buildConfig = true }
    defaultConfig {
        // The server the login screen suggests. Empty unless the build sets SB_DEFAULT_SERVER_URL (the release workflow
        // takes it from a repository variable), so a self-built app suggests nothing.
        val defaultServer = providers.environmentVariable("SB_DEFAULT_SERVER_URL").orElse("").get()
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"" + defaultServer.replace("\"", "") + "\"")
    }
}

dependencies {
    api(project(":core:model"))
    api(libs.okhttp)
    api(libs.retrofit)
    api(libs.retrofit.kotlinx.serialization)
    api(libs.androidx.datastore.preferences)
    api(libs.kotlinx.coroutines.android)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}
