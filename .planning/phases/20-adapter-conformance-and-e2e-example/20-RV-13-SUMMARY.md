# 20-RV-13 Summary

Step 7 no longer closes the sink under a checkpoint append that a lost or resigned drain duty gave up waiting for: `quiet` also waits for `slot.checkpointAppends`, and step 8's single deadline still cancels the close at `closeBy`. Tests: `test/duties.test.ts` (lost and resigned). The 20-RV-10 CHANGELOG line still covers it.
