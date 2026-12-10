package com.etebase.client;

import androidx.annotation.NonNull;

/**
 * The Java side of the CollectionCrypto binding that android/scripts/etebase-java-collection-mac.patch
 * adds to the rebuilt Etebase library. The repacked AAR keeps the upstream classes.jar, which has no
 * such class, so the app carries it here, in the binding's package so it can read the collection's
 * native handle. build-etebase-client-16kb.sh fails if the native method below differs from the one
 * flapigen generates.
 */
public final class CollectionCrypto {
    private CollectionCrypto() {}

    /** The MAC of {@code message} under the collection's key. The key never leaves the library. */
    @NonNull
    public static byte[] calculateMac(@NonNull Collection col, @NonNull byte[] message) {
        long a0 = col.mNativeObj;
        byte[] ret = do_calculateMac(a0, message);
        JNIReachabilityFence.reachabilityFence1(col);
        return ret;
    }

    private static native byte[] do_calculateMac(long col, byte[] message);
}
