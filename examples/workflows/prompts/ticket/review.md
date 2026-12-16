Review this branch's changes against the ticket `{{ inputs.ticket }}`. They are shown by `git diff "$AGENT_FAB_BASE_BRANCH"...HEAD`; a plain `git diff` is empty, as agent-fab commits after every stage.

1. Read the ticket and the feature's other files next to it, if they exist (`../spec.md`, the tickets it is blocked by).
2. Go through the acceptance criteria one by one. For each, find the code that meets it and the test that proves it, and run what you need to see it work. A ticked box or a claim in an earlier answer is no proof. Without proof the criterion is not met.
3. Read the changed files in full, not only the changed lines. Look for bugs, unhandled errors and edge cases, missing tests, and anything that breaks code which uses them.
4. Check that only this ticket was built.

Change nothing yourself.

Choose the label Approve only if every criterion is met and proven and you found nothing that must change. Otherwise choose Changes and list the required changes in context_updates.review_notes, each with its file and what is wrong.
