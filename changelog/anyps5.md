# AnyPS5

## MCLv14

Updates AnyPS5 to v0.1.6. The update adds PS5 system libraries built on bundled jemalloc, Cairo, pixman, libpng, libwpe and libyuv, and implements pipe flags, thread CPU time, shared-memory objects and the current processor number on macOS directly, in place of the earlier MacLauncher adaptations. The converter reports PRX conversion progress at every module.

Compute-emulated mesh shading, flip overlap and storage image write-back follow v0.1.6's draw, pipeline and recorder code. The shader cache format changes, so shaders compile again on first use.

## MCLv12

Updates AnyPS5 and incorporates runtime compatibility fixes from AnyPS5-ARM for memory allocation, file streams, error handling, locale imports and Darwin exceptions. Conversion supports additional homebrew image layouts and reports unresolved function imports.

Reduces repeated Vulkan fence polling and viewport, scissor and blend-state commands. KosmicKrisp uses ordinary pixel-shader interpolation for inputs that do not require per-vertex values. Queued presentation preserves frame overlap while retaining completion ordering.

Shows the game's title in native application and window names.
