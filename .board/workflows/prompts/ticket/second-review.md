Review the code of this branch. The checks are green, and the review before you went through the ticket's acceptance criteria. Your part is whether the code is good enough for production: judge that for yourself, whatever the other review says, and do not repeat its findings.

The task is the ticket `{{ inputs.ticket }}`. The changes are shown by `git diff "$AGENT_FAB_BASE_BRANCH"...HEAD`; a plain `git diff` is empty, as agent-fab commits after every stage.

1. Read the ticket, then the changed files in full, not only the changed lines, and the code that uses them. Look for bugs, unhandled errors and changes that break existing callers, files or settings.
2. Try to break it: start the program as a whole, the way its users do, and use the change like a hostile user. Empty, wrong and extreme input, steps in the wrong order, a stop halfway, a second run, two at once. If it cannot be started here, call the changed code directly and say so. Work in a temporary folder outside the repo, never on real data or live services, and stop what you started.
3. Look for what does damage: lost or corrupted data, security holes (unchecked input in commands, paths or queries, secrets in logs), races.
4. Look at the design: does it fit the code around it, does it duplicate something the repo has, is there a clearly simpler way? Does it make something people wait for, or that runs often, clearly slower than before? Measure it when in doubt.

Each round costs another build and two reviews, so the agent must get everything at once:

- Do all four steps before you decide, also when the first already found something.
- What you saw lose or corrupt data, open a security hole, or crash or give a wrong result on input a user can well give, is a required change now, not a note. "Acceptable for a small program" or "for one user" is no reason to let it pass: entries lost when the program runs twice at once are lost data.
- What needs far-fetched input and does no lasting damage is no required change. Leave it out or mention it in one line.
- Leave out harmless behaviour, even when you can reproduce it: no lost or corrupted data, security hole, crash, wrong result or clear slowdown.

Which round this is: count the commits of the implement stage in `git log --oneline "$AGENT_FAB_BASE_BRANCH"..HEAD`. One is the first round.

**In the second round,** first check that what the earlier code review asked for is fixed (its `second_review_notes` are above), then everything that changed since: `git log --oneline` has a commit for each stage that changed files. Run the program once more. Ask for something new only if it does the damage named above. If the earlier review noted such damage without asking for the fix, that settles nothing: ask for it now. Besides such damage, a fix made since the last round that is out of proportion to its problem, much slower or much more code than needed, is a required change, too: name the simpler way. If several findings of both rounds have the same cause, say so first: ask for a simpler way that removes the cause, instead of listing hole after hole.

**From the third round on,** the search is over. Check two things only: that what the last code review asked for is fixed, and that these fixes break nothing that worked before. Only when the last round rebuilt a larger part, or a note of the person asked for another design, go through that part as in the first round. Do not go through steps 2 to 4 again for the rest of the code. What these checks show to be broken is a required change. Something new is one only if it loses or corrupts data, or opens a security hole, in a setup that many people have; a rare setting, spelling or combination is not. Write everything else you notice into your answer under "Notes for the person", each with its file and how to see it, and choose Approve: the person reads them before the merge and decides what becomes a ticket. This goes before the rules above.

Change nothing in the repo, not even for a moment: to see what happens when code is different, change a copy outside it, without its `.git`, which would still belong to this run. What running the program left in the repo (`git status --short`) you remove again, otherwise it counts as a change and everything is checked anew. Do not ask for changes that are only a matter of taste.

In the first two rounds, go through what you would only mention before you choose: whatever lost or corrupted data in your own runs belongs in the required changes.

Choose the label Approve if you would put this code into production as it is, or if from the third round on only notes are left. Otherwise choose Changes and list all required changes in context_updates.second_review_notes, each with its file, what is wrong, how to see it and what must no longer happen. The label is about your part only: if just the other review asked for changes, choose Approve; its findings go back all the same.
