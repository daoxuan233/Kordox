// companion-shell —— 路径 B 单槽待决状态机的 JVM 单测（M4-M02·FIX-1 MAJOR-1）。
//
// 以纯 Java 替身代替 CancellationSignal / PluginCall：FakeSignal 记录被取消次数，FakeCall 记录被完结的方式。
// 取消动作与 KordoxPlatformPlugin.cancelPendingCredential 相同（signal.cancel() 后以 CANCELLED 拒绝原调用）。
// 覆盖：取消后立即清槽、后续请求可立即开始、迟到回调不影响新请求、每个调用恰被完结一次、取消与回调并发时互斥。

package com.daoxuan233.kordox.companion;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class PendingCredentialSlotTest {

    private static final class FakeSignal {

        private int cancels;

        synchronized void cancel() {
            cancels++;
        }

        synchronized int cancels() {
            return cancels;
        }
    }

    private static final class FakeCall {

        private final List<String> settlements = Collections.synchronizedList(new ArrayList<>());

        void resolve() {
            settlements.add("resolve");
        }

        void reject(String code) {
            settlements.add("reject:" + code);
        }

        List<String> settlements() {
            synchronized (settlements) {
                return new ArrayList<>(settlements);
            }
        }
    }

    private final PendingCredentialSlot<FakeSignal, FakeCall> slot = new PendingCredentialSlot<>();

    /** 与 KordoxPlatformPlugin.cancelPendingCredential 相同的取消动作。 */
    private boolean cancel() {
        return slot.cancel(signal -> signal.cancel(), call -> call.reject(KordoxPlatformPlugin.CANCELLED));
    }

    @Test
    public void secondRequestIsRefusedWhileOneIsPending() {
        FakeSignal first = new FakeSignal();
        FakeCall firstCall = new FakeCall();
        assertTrue(slot.isIdle());
        assertTrue(slot.begin(first, firstCall));
        assertFalse(slot.begin(new FakeSignal(), new FakeCall()));
        assertFalse(slot.isIdle());
        assertSame(firstCall, slot.claim(first));
        assertTrue(slot.isIdle());
    }

    @Test
    public void cancelClearsTheSlotAtOnceAndSettlesTheCallAsCancelled() {
        FakeSignal signal = new FakeSignal();
        FakeCall call = new FakeCall();
        assertTrue(slot.begin(signal, call));

        assertTrue(cancel());

        assertTrue("the slot is cleared without waiting for any system callback", slot.isIdle());
        assertEquals(1, signal.cancels());
        assertEquals(List.of("reject:CANCELLED"), call.settlements());
        assertFalse("cancelling twice is a no-op", cancel());
        assertEquals(1, signal.cancels());
        assertEquals(List.of("reject:CANCELLED"), call.settlements());
    }

    @Test
    public void slotIsClearedBeforeTheCancelCallbacksRun() {
        FakeSignal first = new FakeSignal();
        FakeSignal second = new FakeSignal();
        FakeCall secondCall = new FakeCall();
        List<String> observed = new ArrayList<>();
        assertTrue(slot.begin(first, new FakeCall()));

        // 回调在锁外执行：此时槽位已空，页面收到 CANCELLED 后立刻发起的新请求可以直接入账（且不会死锁）。
        slot.cancel(
            signal -> observed.add("cancel:idle=" + slot.isIdle()),
            call -> observed.add("settle:begin=" + slot.begin(second, secondCall))
        );

        assertEquals(List.of("cancel:idle=true", "settle:begin=true"), observed);
        assertSame(secondCall, slot.claim(second));
    }

    @Test
    public void nextRequestCanStartImmediatelyAfterCancel() {
        assertTrue(slot.begin(new FakeSignal(), new FakeCall()));
        assertTrue(cancel());

        FakeSignal next = new FakeSignal();
        FakeCall nextCall = new FakeCall();
        assertTrue("a new request must not be refused with NOT_ALLOWED after cancel", slot.begin(next, nextCall));
        assertSame(nextCall, slot.claim(next));
    }

    @Test
    public void lateCallbackAfterCancelDoesNotTouchTheNextRequest() {
        FakeSignal cancelled = new FakeSignal();
        FakeCall cancelledCall = new FakeCall();
        assertTrue(slot.begin(cancelled, cancelledCall));
        assertTrue(cancel());

        FakeSignal next = new FakeSignal();
        FakeCall nextCall = new FakeCall();
        assertTrue(slot.begin(next, nextCall));

        // 被取消请求的 onResult / onError 迟到：认领失败，新请求仍在槽内且未被完结。
        assertNull(slot.claim(cancelled));
        assertFalse(slot.isIdle());
        assertEquals(List.of("reject:CANCELLED"), cancelledCall.settlements());
        assertEquals(List.of(), nextCall.settlements());
        assertEquals(0, next.cancels());

        assertSame(nextCall, slot.claim(next));
        assertTrue(slot.isIdle());
    }

    @Test
    public void lateCallbackWithoutNewRequestIsIgnored() {
        FakeSignal cancelled = new FakeSignal();
        assertTrue(slot.begin(cancelled, new FakeCall()));
        assertTrue(cancel());
        assertNull(slot.claim(cancelled));
        assertTrue(slot.isIdle());
    }

    @Test
    public void callbackClaimsAtMostOnceAndBlocksALaterCancel() {
        FakeSignal signal = new FakeSignal();
        FakeCall call = new FakeCall();
        assertTrue(slot.begin(signal, call));

        assertSame(call, slot.claim(signal));
        assertNull("onResult followed by onError must not settle twice", slot.claim(signal));
        assertFalse("cancel after the result arrived is a no-op", cancel());
        assertEquals(0, signal.cancels());
        assertEquals(List.of(), call.settlements());
    }

    @Test
    public void claimWithAForeignSignalLeavesThePendingRequestAlone() {
        FakeSignal signal = new FakeSignal();
        FakeCall call = new FakeCall();
        assertTrue(slot.begin(signal, call));
        assertNull(slot.claim(new FakeSignal()));
        assertFalse(slot.isIdle());
        assertSame(call, slot.claim(signal));
    }

    @Test
    public void cancelWithoutPendingRequestIsANoOp() {
        assertFalse(cancel());
        assertTrue(slot.isIdle());
    }

    @Test
    public void callIsSettledEvenIfCancellingTheSignalThrows() {
        FakeCall call = new FakeCall();
        assertTrue(slot.begin(new FakeSignal(), call));

        assertThrows(
            IllegalStateException.class,
            () ->
                slot.cancel(
                    signal -> {
                        throw new IllegalStateException("cancel listener failed");
                    },
                    pending -> pending.reject(KordoxPlatformPlugin.CANCELLED)
                )
        );

        assertEquals(List.of("reject:CANCELLED"), call.settlements());
        assertTrue(slot.isIdle());
    }

    @Test
    public void nullSignalOrCallIsRejected() {
        assertThrows(NullPointerException.class, () -> slot.begin(null, new FakeCall()));
        assertThrows(NullPointerException.class, () -> slot.begin(new FakeSignal(), null));
        assertTrue(slot.isIdle());
    }

    @Test
    public void concurrentCancelAndCallbackSettleTheCallExactlyOnce() throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            int cancelWins = 0;
            int callbackWins = 0;
            for (int round = 0; round < 2_000; round++) {
                FakeSignal signal = new FakeSignal();
                FakeCall call = new FakeCall();
                assertTrue(slot.begin(signal, call));
                CyclicBarrier start = new CyclicBarrier(2);
                Future<Boolean> canceller = pool.submit(() -> {
                    start.await();
                    return cancel();
                });
                Future<Boolean> callback = pool.submit(() -> {
                    start.await();
                    FakeCall claimed = slot.claim(signal);
                    if (claimed == null) {
                        return false;
                    }
                    claimed.resolve();
                    return true;
                });
                boolean cancelled = canceller.get(5, TimeUnit.SECONDS);
                boolean resolved = callback.get(5, TimeUnit.SECONDS);

                assertTrue("exactly one exit wins (round " + round + ")", cancelled ^ resolved);
                assertEquals(1, call.settlements().size());
                assertEquals(cancelled ? 1 : 0, signal.cancels());
                assertTrue(slot.isIdle());
                if (cancelled) {
                    cancelWins++;
                } else {
                    callbackWins++;
                }
            }
            assertEquals(2_000, cancelWins + callbackWins);
        } finally {
            pool.shutdownNow();
        }
    }
}
