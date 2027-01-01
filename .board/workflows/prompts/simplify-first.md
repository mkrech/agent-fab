# First look at what this branch changed

The ticket `{{ inputs.ticket }}` is built. You see the code for the first time: find what is wrong or more complicated than it has to be, and fix it. Another agent looks at it after you and gets your answer.

`git diff "$AGENT_FAB_BASE_BRANCH"...HEAD` shows the changes; a plain `git diff` is empty, as agent-fab commits after every stage. Read the ticket, then the changed files in full and the code that uses them. Start no subagents: do all of this yourself, in this order.

## 1. The design

Before any single line: is there a clearly simpler way that meets the ticket just as well? Signs of a detour are state kept in two places, a queue, flag or special case added to repair the one before, and a rule of our own where the library has one. If you find a simpler way, change to it now.

## 2. Try to break it

Go through what can happen here at the same moment or in an unlucky order: two actions at once, one that starts while another ends, something that hangs, is cancelled halfway, fails or runs a second time, the program being stopped in between.

Do not reason a suspicion away. "Probably fine" is not a result: write a small test for it and run it. If it fails, fix the code and keep the test. If it passes, leave the test out unless it covers something new. Take the most likely ones first, and only what a person can really run into.

A ticked box, a comment or a test's name is no proof that something works.

## 3. Tidy up

- New code that repeats what the repo has already: search for it, then use what is there
- Nearly the same code twice, options and layers nobody needs, comments that say what the code says
- Work done more often than needed: files read, processes started or things computed again and again

Do not change anything that is only a matter of taste.

## What you leave alone

Change only code this branch changed, or what the ticket cannot be met without. A bug you find elsewhere, or one that was there before, you do not fix: you report it.

## At the end

Run the tests of what you changed. Then answer with:

- **Changed:** what and why, in a few lines
- **Suspected, not settled:** each with its file, what could happen and what you tried; write "none" only if nothing is left open
- **Found, not changed:** bugs and other things that do not belong to this ticket, each with its file
