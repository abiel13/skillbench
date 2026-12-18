---
name: boundary-testing
description: Use when repairing validation or state transitions that may behave differently at a boundary.
---

Identify the smallest input that reproduces the failure. State the invariant before editing.
Exercise values just below, at and above each boundary, including unsuitable types.
Snapshot observable state before rejected operations and check that it survives unchanged.
Trace the normal entry point, make the smallest correction and repeat the observations.
Check unaffected callers and leave a regression test when the task permits it.
