# Keep JavaScript bridge methods exposed to WebView
-keepclassmembers class com.looma.remote.LoomaJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
