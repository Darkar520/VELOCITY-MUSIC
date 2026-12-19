# Media3 ships its own consumer rules. Keep only what reflection reaches here.

# WebMessagePort callbacks and the lifecycle entry points are referenced from
# the manifest; R8 keeps those automatically. Strip debug logging in release.
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
}

# Guava (transitive from Media3) references annotations that are not on the
# Android runtime classpath.
-dontwarn com.google.errorprone.annotations.**
-dontwarn com.google.j2objc.annotations.**
-dontwarn javax.annotation.**
-dontwarn org.checkerframework.**
-dontwarn afu.org.checkerframework.**
