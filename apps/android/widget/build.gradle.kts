plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
    alias(libs.plugins.roborazzi)
}

android {
    namespace = "com.woodarddigital.soundbucket.widget"
    buildFeatures { compose = true }

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

// Roborazzi: baselines are committed under widget/src/test/screenshots (recordRoborazziDebug / verifyRoborazziDebug).
roborazzi {
    outputDir.set(layout.projectDirectory.dir("src/test/screenshots"))
}

// A6: the Glance home-screen widget (4x1 and 4x2). The player service pushes state to it; it never polls.
dependencies {
    implementation(project(":core:model"))
    implementation(project(":core:network"))
    implementation(project(":core:data"))
    implementation(project(":core:designsystem"))
    implementation(project(":core:player"))
    implementation(libs.glance.appwidget)
    implementation(libs.media3.session)
    implementation(libs.androidx.core.ktx)
    implementation(libs.coil.network.okhttp)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core.ktx)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.junit.rule)
}
