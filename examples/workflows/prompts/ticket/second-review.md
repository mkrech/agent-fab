Review the code of this branch. The checks are green, and the review before you went through the ticket's acceptance criteria. Your part is whether the code is good enough for production: judge that for yourself, whatever the other review says, and do not repeat its findings.

The task is the ticket `{{ inputs.ticket }}`. The changes are shown by `git diff "$AGENT_FAB_BASE_BRANCH"...HEAD`; a plain `git diff` is empty, as agent-fab commits after every stage.

1. Read the ticket, then the changed files in full, not only the changed lines, and the code that uses them. Look for bugs, unhandled errors and changes that break existing callers, files or settings.
2. Try to break it: start the program as a whole, the way its users do, and use the change like a hostile user. Empty, wrong and extreme input, steps in the wrong order, a stop halfway, a second run, two at once. If it cannot be started here, call the changed code directly and say so. Work on temporary copies outside the repo, never on real data or live services, and stop what you started.
3. Look for what does damage: lost or corrupted data, security holes (unchecked input in commands, paths or queries, secrets in logs), races.
4. Look at the design: does it fit the code around it, does it duplicate something the repo has, is there a clearly simpler way?

Change nothing yourself. What running the program left in the repo (`git status --short`) you remove again, otherwise it counts as a change and everything is checked anew. Do not ask for changes that are only a matter of taste.

Choose the label Approve if you would put this code into production as it is. Otherwise choose Changes and list all required changes in context_updates.second_review_notes, each with its file, what is wrong and how to see it. The label is about your part only: if just the other review asked for changes, choose Approve; its findings go back all the same.
