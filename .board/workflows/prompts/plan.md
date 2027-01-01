# Plan a ticket

Plan the ticket `{{ inputs.ticket }}`. Another agent, with a weaker model, builds it after you and gets your answer. It codes well, but it tends to build around a problem instead of finding its cause, and to build more than needed. Your plan decides the way, so that it does not have to.

1. Read the ticket, the feature's spec (`../spec.md` next to its folder) if there is one, and the documents they name.
2. Read the code the ticket touches, and what is there already that can be used.
3. Settle what the way depends on. If it hangs on how a library, a command or the system behaves, try it in a temporary folder outside the repo instead of assuming it, and stop what you started.

Your answer is the plan. The builder gets no more than 4000 characters of it, so stay below 3500, and write nothing before or after it:

- **Way:** the simplest one that meets every criterion, in a few sentences, and which obvious other way is wrong and why
- **Steps:** in order, each with its files and the functions, types and test helpers to use
- **Traps:** what goes wrong easily here, and what you found when you tried it
- **Tests:** for each criterion the one that proves it, and in which file
- **Do not build:** what one could be tempted to add

Name places instead of writing code. If the ticket contradicts itself or the code, decide and say so. Change nothing in the repo.
