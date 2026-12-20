import java.awt.Color
import java.awt.Font
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import javax.imageio.ImageIO

plugins {
    id("com.android.application") version "8.13.2"
}

// Build.ps1 supplies the release identity, the bundled web shell and an
// out-of-tree build directory. Defaults keep `gradle test` usable on its own.
val velocityVersion = providers.gradleProperty("velocity.versionName").orElse("0.0.0").get()
val velocityCode = providers.gradleProperty("velocity.versionCode").orElse("1").get().toInt()
val webAssets = providers.gradleProperty("velocity.webAssets").orNull
providers.gradleProperty("velocity.buildDir").orNull?.let { layout.buildDirectory.set(file(it)) }

val generatedRes = layout.buildDirectory.dir("generated/velocity/res")
val velocityIcon = tasks.register<Copy>("velocityIcon") {
    from(rootDir.resolve("../frontend/public/icon-512.png")) { rename { "velocity.png" } }
    into(generatedRes.map { it.dir("drawable-nodpi") })
}
val tvBanner = tasks.register("tvBanner") {
    val icon = rootDir.resolve("../frontend/public/icon-512.png")
    val banner = generatedRes.map { it.file("drawable-xhdpi/tv_banner.png") }
    inputs.file(icon)
    outputs.file(banner)
    doLast {
        val image = BufferedImage(320, 180, BufferedImage.TYPE_INT_RGB)
        val g = image.createGraphics()
        g.color = Color(6, 13, 19)
        g.fillRect(0, 0, 320, 180)
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC)
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON)
        g.drawImage(ImageIO.read(icon), 116, 23, 88, 88, null)
        g.font = Font("SansSerif", Font.BOLD, 24)
        g.color = Color.WHITE
        val label = "Velocity Music"
        g.drawString(label, (320 - g.fontMetrics.stringWidth(label)) / 2, 144)
        g.dispose()
        val out = banner.get().asFile
        out.parentFile.mkdirs()
        ImageIO.write(image, "png", out)
    }
}

android {
    namespace = "uk.velocitymusic.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "uk.velocitymusic.app"
        minSdk = 26
        targetSdk = 36
        versionCode = velocityCode
        versionName = velocityVersion
    }

    flavorDimensions += "channel"
    productFlavors {
        create("prod") { dimension = "channel" }
        create("qa") {
            dimension = "channel"
            applicationIdSuffix = ".qa"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    sourceSets["main"].res.srcDir(generatedRes)
    if (webAssets != null) sourceSets["main"].assets.srcDir(webAssets)

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { buildConfig = true }
    testOptions { unitTests.isReturnDefaultValues = true }
    lint { checkReleaseBuilds = false }
    // Build.ps1 signs with apksigner; keep the APK free of Play-only metadata.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
    packaging {
        resources.excludes += setOf("META-INF/*.version", "META-INF/*.kotlin_module", "kotlin/**", "DebugProbesKt.bin")
    }
}

tasks.named("preBuild") { dependsOn(velocityIcon, tvBanner) }

dependencies {
    implementation("androidx.media3:media3-exoplayer:1.10.1")
    implementation("androidx.media3:media3-session:1.10.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
