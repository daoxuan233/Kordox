// companion-shell —— 路径 B 的单槽待决状态机（M4-M02·FIX-1 MAJOR-1；纯 Java，无 Android / Capacitor 依赖，JVM 单测直接覆盖）。
//
// 同一时刻至多一个进行中的 Credential Manager 调用（与浏览器“已有挂起请求即拒绝”一致）。槽位只在 credentialLock 内读写；
// 三种出口互斥，且都是“锁内原子取出并清槽”，因此每个调用恰被完结一次：
//   - 系统回调（onResult / onError）或启动失败：claim(signal)——仅当槽内仍是这一 signal 时才取出。被取消或槽位已被新请求
//     占用之后迟到的回调拿到 null：既不会再次完结原调用，也不会误清、误完结之后发起的新请求；
//   - credentialsCancel 与宿主销毁：cancel(...)——锁内取出并清槽，释放锁后先取消系统 UI，再以 CANCELLED 主动完结原调用
//     （Android 14 的程序化取消可能根本不回调应用，不能等回调来清槽）。清槽先于这两步，后续请求可立即开始。
// S 为取消句柄（运行期为 android.os.CancellationSignal），C 为待完结的 JS 调用（运行期为 com.getcapacitor.PluginCall）。

package com.daoxuan233.kordox.companion;

import java.util.Objects;
import java.util.function.Consumer;

final class PendingCredentialSlot<S, C> {

    /** 一个进行中的路径 B 调用：取消句柄与待完结的 JS 调用（以 signal 的对象身份识别）。 */
    static final class PendingCredential<S, C> {

        private final S signal;
        private final C call;

        PendingCredential(S signal, C call) {
            this.signal = Objects.requireNonNull(signal, "signal");
            this.call = Objects.requireNonNull(call, "call");
        }

        S signal() {
            return signal;
        }

        C call() {
            return call;
        }
    }

    private final Object credentialLock = new Object();

    /** 进行中的调用；null 表示空闲。只在 credentialLock 内读写。 */
    private PendingCredential<S, C> pendingCredential;

    /** 空闲时原子入账并返回 true；已有进行中调用时返回 false，槽位不变（调用方以 NOT_ALLOWED 拒绝新调用）。 */
    boolean begin(S signal, C call) {
        PendingCredential<S, C> entry = new PendingCredential<>(signal, call);
        synchronized (credentialLock) {
            if (pendingCredential != null) {
                return false;
            }
            pendingCredential = entry;
            return true;
        }
    }

    /**
     * 认领 signal 对应的调用：仅当槽内仍是它时取出并清槽，返回其调用（由调用方完结）；已被取消、已被认领或槽内已是新请求时
     * 返回 null，槽位不变（调用方不得再完结任何调用）。
     */
    C claim(S signal) {
        synchronized (credentialLock) {
            if (pendingCredential == null || pendingCredential.signal() != signal) {
                return null;
            }
            C call = pendingCredential.call();
            pendingCredential = null;
            return call;
        }
    }

    /**
     * 取消进行中的调用：锁内原子取出并清槽；释放锁后依次执行 cancelSignal（取消系统 UI）与 settleCancelled（以 CANCELLED
     * 完结原调用；即使 cancelSignal 抛错也照样执行）。无进行中调用时为空操作并返回 false。
     */
    boolean cancel(Consumer<? super S> cancelSignal, Consumer<? super C> settleCancelled) {
        PendingCredential<S, C> taken;
        synchronized (credentialLock) {
            taken = pendingCredential;
            pendingCredential = null;
        }
        if (taken == null) {
            return false;
        }
        try {
            cancelSignal.accept(taken.signal());
        } finally {
            settleCancelled.accept(taken.call());
        }
        return true;
    }

    /** 当前是否空闲（单测与诊断用）。 */
    boolean isIdle() {
        synchronized (credentialLock) {
            return pendingCredential == null;
        }
    }
}
