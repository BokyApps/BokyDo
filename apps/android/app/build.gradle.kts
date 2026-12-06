plugins {
    alias(libs.plugins.android.application)
    // AGP 9 compiles Kotlin itself (built-in Kotlin): no org.jetbrains.kotlin.android plugin.
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.bokyapps.bokydo"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.bokyapps.bokydo"
        minSdk = 26
        targetSdk = 36
        versionCode = providers.gradleProperty("bokydoVersionCode").orElse("8").get().toInt().also { require(it > 0) }
        versionName = providers.gradleProperty("bokydoVersionName").orElse("0.1.6").get()
        testInstrumentationRunner = if (providers.gradleProperty("releaseMatrixSmoke").orNull == "true") {
            "com.bokyapps.bokydo.ReleaseMatrixInstrumentation"
        } else if (providers.gradleProperty("releaseConstructorSmoke").orNull == "true") {
            "com.bokyapps.bokydo.ReleaseConstructorInstrumentation"
        } else {
            "androidx.test.runner.AndroidJUnitRunner"
        }
    }

    buildTypes {
        release {
            // Signing is set up in A7 (release); a local release build is unsigned.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = false
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }

    // F-Droid's scanner flags Google's encrypted dependency-metadata block (A7a).
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

dependencies {
    implementation(project(":core"))
    androidTestImplementation("androidx.test:runner:1.5.0")
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.work.runtime)
    // Quick add runs the web's parser in the WebView's isolated V8 (ADR 0016).
    implementation(libs.androidx.javascriptengine)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    // Keep icon dependencies minimal (only core icons + local vector drawables).
    implementation(libs.androidx.compose.material.icons.core)
    // Home-screen widgets (A4b) use Glance; the list/theme logic itself is in :core.
    implementation(libs.androidx.glance.appwidget)
}
