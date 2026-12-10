package io.silentsuite.sync.notes

import io.silentsuite.sync.notes.NotesSyncPolicy.Decision
import io.silentsuite.sync.notes.NotesSyncPolicy.State
import io.silentsuite.sync.notes.NotesSyncPolicy.Trigger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotesSyncPolicyTest {
    private val policy = NotesSyncPolicy()

    @Test fun `an idle account starts one pending run that carries the request id and manual flag`() {
        val (manual, decision) = policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "request-1")
        assertEquals(Decision.START, decision)
        assertEquals(State.PENDING, manual.state)
        assertEquals("request-1", manual.queuedRequestId)
        assertTrue(manual.manual)

        val (piggyback, piggybackDecision) = policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null)
        assertEquals(Decision.START, piggybackDecision)
        assertNull(piggyback.queuedRequestId)
        assertFalse("a run after an adapter sync is automatic", piggyback.manual)

        val (screenOpen, _) = policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN_OPEN, null)
        assertFalse("opening the screen is automatic, not a sync gesture", screenOpen.manual)
        assertTrue("pull to refresh is a sync gesture", policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN, null).first.manual)
    }

    @Test fun `adapters finishing together collapse into the pending run and adopt the newest request`() {
        val pending = policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null).first
        val (afterSecondAdapter, first) = policy.request(pending, Trigger.PIGGYBACK, null)
        assertEquals(Decision.COALESCED, first)
        assertEquals(State.PENDING, afterSecondAdapter.state)
        assertFalse(afterSecondAdapter.manual)

        val (afterManual, second) = policy.request(afterSecondAdapter, Trigger.MANUAL, "manual-request")
        assertEquals(Decision.COALESCED, second)
        assertEquals("manual-request", afterManual.queuedRequestId)
        assertTrue("a user request upgrades the pending run to manual", afterManual.manual)

        val (afterScreen, third) = policy.request(afterManual, Trigger.SCREEN, null)
        assertEquals(Decision.COALESCED, third)
        assertEquals("a request without an id never drops the queued request evidence", "manual-request", afterScreen.queuedRequestId)
    }

    @Test fun `a running sync drops piggybacks and queues exactly one user follow-up`() {
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN, null).first)
        assertEquals(State.RUNNING, running.state)

        val (afterPiggyback, dropped) = policy.request(running, Trigger.PIGGYBACK, null)
        assertEquals(Decision.DROPPED, dropped)
        assertFalse(afterPiggyback.rerun)
        assertEquals(Decision.DROPPED, policy.request(running, Trigger.SCREEN_OPEN, null).second)

        val (afterManual, coalesced) = policy.request(afterPiggyback, Trigger.MANUAL, "manual-request")
        assertEquals(Decision.COALESCED, coalesced)
        assertTrue(afterManual.rerun)
        val (afterSecondManual, again) = policy.request(afterManual, Trigger.TOGGLE, "toggle-request")
        assertEquals(Decision.COALESCED, again)
        assertTrue("two user requests still queue one rerun", afterSecondManual.rerun)
        assertEquals("toggle-request", afterSecondManual.queuedRequestId)

        val (next, runAgain) = policy.finished(afterSecondManual)
        assertTrue(runAgain)
        assertEquals(State.PENDING, next.state)
        assertEquals("toggle-request", next.queuedRequestId)
        assertTrue(next.manual)
        assertFalse(next.rerun)
    }

    @Test fun `finishing without a rerun and cancelling both return to idle`() {
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "request").first)
        val (idle, runAgain) = policy.finished(running)
        assertFalse(runAgain)
        assertEquals(NotesSyncPolicy.Slot(), idle)
        assertEquals(NotesSyncPolicy.Slot(), policy.cancelled())
        assertEquals("finishing a slot that never ran is a no-op", NotesSyncPolicy.Slot() to false, policy.finished(NotesSyncPolicy.Slot()))
    }

    @Test fun `only a pending slot can start`() {
        val result = runCatching { policy.started(NotesSyncPolicy.Slot()) }
        assertTrue(result.exceptionOrNull() is IllegalStateException)
    }

    @Test fun `a canceled run is asked for again as the same kind of run, also behind a run in progress`() {
        assertNull("nothing canceled, nothing asked", NotesSyncPolicy.resume(null))
        assertNull("an idle slot that owes nothing held no run", NotesSyncPolicy.resume(NotesSyncPolicy.Slot()))
        for (trigger in Trigger.values()) {
            val pending = policy.request(NotesSyncPolicy.Slot(), trigger, null).first
            for (canceled in listOf(pending, policy.started(pending))) {
                val resume = NotesSyncPolicy.resume(canceled)!!
                assertFalse("$trigger: $canceled", resume.forceRefresh)
                val (again, decision) = policy.request(NotesSyncPolicy.Slot(), resume.trigger, null,
                    resume.forceRefresh)
                assertEquals("$trigger: $canceled", Decision.START, decision)
                assertEquals("$trigger: $canceled", canceled.manual, again.manual)
            }
        }
        // A user request queued behind an automatic run makes the slot one the user started.
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null).first)
        assertEquals(Trigger.SAVE, NotesSyncPolicy.resume(running)?.trigger)
        assertEquals(Trigger.MANUAL,
            NotesSyncPolicy.resume(policy.request(running, Trigger.MANUAL, "r").first)?.trigger)
        // An automatic resume that meets a run started meanwhile queues one automatic run behind it.
        val (behind, queued) = policy.request(running, NotesSyncPolicy.resume(running)!!.trigger, null)
        assertEquals(Decision.COALESCED, queued)
        assertTrue(behind.rerun)
        assertFalse(behind.manual)
    }

    @Test fun `a canceled Sync now is asked for again as Sync now, also with an automatic run queued behind it`() {
        // Sync now runs, and a note saved meanwhile queues an automatic follow-up behind it.
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "sync-now").first)
        val (saved, decision) = policy.request(running, Trigger.SAVE, null)
        assertEquals(Decision.COALESCED, decision)
        assertFalse("the follow-up the save queued is automatic", saved.manual)
        assertTrue("the run in progress is still one the user started", saved.runningManual)
        assertEquals(NotesSyncPolicy.Resume(Trigger.MANUAL, forceRefresh = false), NotesSyncPolicy.resume(saved))
        // The same behind an automatic forced refresh, which the resume keeps.
        val forced = policy.request(running, Trigger.PIGGYBACK, null, forceRefresh = true).first
        assertFalse(forced.manual)
        assertEquals(NotesSyncPolicy.Resume(Trigger.MANUAL, forceRefresh = true), NotesSyncPolicy.resume(forced))
        // An automatic run with an automatic follow-up stays automatic.
        val automatic = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null).first)
        assertEquals(Trigger.SAVE, NotesSyncPolicy.resume(policy.request(automatic, Trigger.SAVE, null).first)?.trigger)
        // The running run's own flag stays with it: the follow-up it queued starts as automatic.
        val (next, runAgain) = policy.finished(saved)
        assertTrue(runAgain)
        assertFalse(next.manual)
        assertFalse(next.runningManual)
        assertEquals(Trigger.SAVE, NotesSyncPolicy.resume(next)?.trigger)
        assertFalse(policy.started(next).runningManual)
        assertEquals(Trigger.SAVE, NotesSyncPolicy.resume(policy.started(next))?.trigger)
    }

    @Test fun `a canceled run is asked for again with the forced refresh it owed`() {
        // A queued run that owes one, as after an accepted invitation, from a user request or an automatic one.
        val pending = policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "accept", forceRefresh = true).first
        assertEquals(NotesSyncPolicy.Resume(Trigger.MANUAL, forceRefresh = true), NotesSyncPolicy.resume(pending))
        val automatic = policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null, forceRefresh = true).first
        assertEquals(NotesSyncPolicy.Resume(Trigger.SAVE, forceRefresh = true), NotesSyncPolicy.resume(automatic))
        // A run that started forced may be canceled before its listing: the slot keeps that it started forced.
        val running = policy.started(pending)
        assertFalse(running.forceRefresh)
        assertTrue(running.runningForced)
        assertEquals(NotesSyncPolicy.Resume(Trigger.MANUAL, forceRefresh = true), NotesSyncPolicy.resume(running))
        // A forced follow-up queued behind a plain run.
        val plain = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN_OPEN, null).first)
        assertEquals(NotesSyncPolicy.Resume(Trigger.SAVE, forceRefresh = false), NotesSyncPolicy.resume(plain))
        assertEquals(NotesSyncPolicy.Resume(Trigger.SAVE, forceRefresh = true),
            NotesSyncPolicy.resume(policy.request(plain, Trigger.PIGGYBACK, null, forceRefresh = true).first))
        // An idle slot that still owes one: a forced run that ended, without its listing, as the cancel came.
        val owed = policy.finished(running, forcedRefreshOwed = true).first
        assertEquals(State.IDLE, owed.state)
        assertEquals(NotesSyncPolicy.Resume(Trigger.SAVE, forceRefresh = true), NotesSyncPolicy.resume(owed))
        // The resume starts a forced run, and the bit stays with the run that took it.
        val (again, decision) = policy.request(NotesSyncPolicy.Slot(), Trigger.SAVE, null, forceRefresh = true)
        assertEquals(Decision.START, decision)
        assertTrue(again.forceRefresh)
        assertEquals("a run that finished its listing leaves nothing behind", NotesSyncPolicy.Slot(),
            policy.finished(running).first)
        assertFalse("nor does it carry into a follow-up",
            policy.finished(policy.request(running, Trigger.SCREEN, null).first).first.runningForced)
    }

    // ---- a forced collection refresh (after an invitation is accepted) ----

    @Test fun `a forced refresh starts a forced run and survives every merge into a pending run`() {
        val (forced, decision) = policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "accept", forceRefresh = true)
        assertEquals(Decision.START, decision)
        assertTrue(forced.forceRefresh)
        val (afterPiggyback, _) = policy.request(forced, Trigger.PIGGYBACK, null)
        assertTrue("a later automatic request never clears it", afterPiggyback.forceRefresh)

        val pending = policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN_OPEN, null).first
        assertFalse(pending.forceRefresh)
        val (merged, mergedDecision) = policy.request(pending, Trigger.MANUAL, "accept", forceRefresh = true)
        assertEquals(Decision.COALESCED, mergedDecision)
        assertTrue("a forced request upgrades the pending run", merged.forceRefresh)
        assertEquals("accept", merged.queuedRequestId)
    }

    @Test fun `a forced refresh during a run always queues a forced follow-up, even from an automatic trigger`() {
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN_OPEN, null).first)
        val (afterUser, userDecision) = policy.request(running, Trigger.MANUAL, "accept", forceRefresh = true)
        assertEquals(Decision.COALESCED, userDecision)
        assertTrue(afterUser.rerun)
        assertTrue(afterUser.forceRefresh)
        val (next, runAgain) = policy.finished(afterUser)
        assertTrue(runAgain)
        assertEquals(State.PENDING, next.state)
        assertTrue("the follow-up run lists from scratch", next.forceRefresh)

        // The running run may already be past its listing, so a forced request is never dropped.
        val (afterAutomatic, automaticDecision) = policy.request(running, Trigger.PIGGYBACK, null, forceRefresh = true)
        assertEquals(Decision.COALESCED, automaticDecision)
        assertTrue(afterAutomatic.rerun)
        assertTrue(afterAutomatic.forceRefresh)
        assertFalse("an automatic request does not become a run the user started", afterAutomatic.manual)

        // The same while a user's run is in progress: the follow-up is still automatic.
        val runningManual = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "sync-now").first)
        val (automaticFollowUp, _) = policy.finished(policy.request(runningManual, Trigger.PIGGYBACK, null, forceRefresh = true).first)
        assertTrue(automaticFollowUp.forceRefresh)
        assertFalse("it does not inherit that the running run was started by the user", automaticFollowUp.manual)
        assertNull("nor its request id, which that run closes", automaticFollowUp.queuedRequestId)

        // A user follow-up that was already queued keeps its request id and stays a run the user started.
        val queued = policy.request(runningManual, Trigger.TOGGLE, "toggle").first
        val (userFollowUp, _) = policy.finished(policy.request(queued, Trigger.PIGGYBACK, null, forceRefresh = true).first)
        assertTrue(userFollowUp.forceRefresh)
        assertTrue(userFollowUp.manual)
        assertEquals("toggle", userFollowUp.queuedRequestId)
    }

    @Test fun `a run takes its forced refresh when it starts, so only a later one reaches the follow-up`() {
        val forced = policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "accept", forceRefresh = true).first
        val running = policy.started(forced)
        assertFalse("the running run took it; the slot now collects for a follow-up", running.forceRefresh)
        val (afterScreen, _) = policy.request(running, Trigger.SCREEN, null)
        val (next, _) = policy.finished(afterScreen)
        assertFalse("a plain follow-up is not forced", next.forceRefresh)
    }

    @Test fun `a forced run that did not finish its listing leaves the force owed to the next run`() {
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "accept", forceRefresh = true).first)
        val (idle, runAgain) = policy.finished(running, forcedRefreshOwed = true)
        assertFalse("nothing is scheduled by itself, so a failure cannot loop", runAgain)
        assertEquals(State.IDLE, idle.state)
        assertTrue(idle.forceRefresh)
        val (next, decision) = policy.request(idle, Trigger.SCREEN_OPEN, null)
        assertEquals(Decision.START, decision)
        assertTrue("the next run of any kind lists from scratch", next.forceRefresh)

        val withFollowUp = policy.request(running, Trigger.SCREEN, null).first
        assertTrue("an owed force also joins a follow-up already queued",
            policy.finished(withFollowUp, forcedRefreshOwed = true).first.forceRefresh)
        assertEquals("a run that finished its listing owes nothing", NotesSyncPolicy.Slot(), policy.finished(running).first)
    }

    @Test fun `a save is automatic, so its run follows the automatic network setting`() {
        val (idle, decision) = policy.request(NotesSyncPolicy.Slot(), Trigger.SAVE, null)
        assertEquals(Decision.START, decision)
        assertFalse("a save is not a run the user started", idle.manual)
        val (pending, _) = policy.request(idle, Trigger.SAVE, null)
        assertFalse("nor are two of them", pending.manual)
    }

    @Test fun `a save during a run queues one automatic follow-up and leaves the forced refresh as it was`() {
        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.SCREEN_OPEN, null).first)
        val (queued, decision) = policy.request(running, Trigger.SAVE, null)
        assertEquals("not dropped: the running run may have pushed before the save", Decision.COALESCED, decision)
        assertTrue(queued.rerun)
        assertFalse(queued.manual)
        assertFalse("a save forces no refresh", queued.forceRefresh)
        val (again, _) = policy.request(queued, Trigger.SAVE, null)
        assertEquals("a second save queues nothing more", queued, again)
        val (next, runAgain) = policy.finished(again)
        assertTrue(runAgain)
        assertEquals(State.PENDING, next.state)
        assertFalse(next.manual)

        val forced = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.MANUAL, "accept", forceRefresh = true).first)
        val owed = policy.request(forced, Trigger.PIGGYBACK, null, forceRefresh = true).first
        assertTrue("a save keeps a forced refresh already queued", policy.request(owed, Trigger.SAVE, null).first.forceRefresh)
    }

    @Test fun `a save then Sync now makes the queued run one the user started`() {
        val (pending, _) = policy.request(NotesSyncPolicy.Slot(), Trigger.SAVE, null)
        val (manual, _) = policy.request(pending, Trigger.MANUAL, "sync-now")
        assertTrue(manual.manual)
        assertEquals("sync-now", manual.queuedRequestId)

        val running = policy.started(policy.request(NotesSyncPolicy.Slot(), Trigger.PIGGYBACK, null).first)
        val followUp = policy.request(policy.request(running, Trigger.SAVE, null).first, Trigger.MANUAL, "sync-now").first
        assertTrue(followUp.manual)
        assertEquals("sync-now", followUp.queuedRequestId)
    }
}
