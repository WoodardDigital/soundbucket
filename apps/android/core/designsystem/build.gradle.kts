plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.woodarddigital.soundbucket.core.designsystem"
    buildFeatures { compose = true }
}

dependencies {
    val bom = platform(libs.compose.bom)
    api(bom)
    api(libs.compose.ui)
    api(libs.compose.ui.graphics)
    api(libs.compose.foundation)
    api(libs.compose.material3)
    api(libs.compose.material3.window.size)
    api(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)

    // SbCover takes core:network's CoverSize and builds the cover URL; Coil draws it.
    implementation(project(":core:network"))
    implementation(libs.coil.compose)

    testImplementation(libs.junit)
}
