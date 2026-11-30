# kotlinx.serialization: keep the generated serializers of our model classes.
-keepclassmembers class com.woodarddigital.soundbucket.core.model.** {
    *** Companion;
}
-keepclasseswithmembers class com.woodarddigital.soundbucket.core.model.** {
    kotlinx.serialization.KSerializer serializer(...);
}
# Retrofit reads generic return types of the service interface at runtime.
-keep,allowobfuscation,allowshrinking interface com.woodarddigital.soundbucket.core.network.SoundBucketApi
-keep,allowobfuscation,allowshrinking class kotlin.coroutines.Continuation

# --- A6 additions ---------------------------------------------------------------------------------------------------
# kotlinx.serialization: every @Serializable class of ours (model, plus the few kept in data, player and the widget)
# keeps its generated serializer, not only core.model.
-keepclassmembers @kotlinx.serialization.Serializable class com.woodarddigital.soundbucket.** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}
-keepclasseswithmembers class com.woodarddigital.soundbucket.** {
    kotlinx.serialization.KSerializer serializer(...);
}
# Retrofit: every service interface (SoundBucketApi and the per-feature ones) is read by reflection.
-keep,allowobfuscation,allowshrinking interface com.woodarddigital.soundbucket.core.network.*Api
-keepattributes Signature, InnerClasses, EnclosingMethod, RuntimeVisibleAnnotations, RuntimeVisibleParameterAnnotations, AnnotationDefault
# The Android Auto cover provider, the widget receivers and the media service are named in manifests (kept by AAPT rules);
# the Hilt entry point interfaces are looked up by class.
-keep interface com.woodarddigital.soundbucket.core.player.auto.CoverEntryPoint
-keep interface com.woodarddigital.soundbucket.widget.WidgetEntryPoint
# Room, Hilt, Media3, WorkManager, Coil and OkHttp ship consumer rules in their AARs.
