# Is this ticket ready to be built?

Check the ticket `{{ inputs.ticket }}` before anyone builds it. A wrong way costs hours; you have a few minutes. Build nothing and change nothing.

Read the ticket, the feature's spec (`../spec.md` next to its folder) and the documents and tickets it names, then the code it touches. Then answer briefly, in at most 3000 characters:

- **Way:** how you would build it, in three sentences. Is there a clearly different way?
- **Against the code:** where does the code of today, or a library it relies on, contradict the ticket or one of its criteria? Look at the code for this, do not guess.
- **Undecided or untried:** what does the ticket leave open, or take for granted, that decides the way?
- **Could break:** which setup that works today is at risk?
- **Criteria:** which one cannot be proven by a test or a trial as it is written?

Then choose. The person is asked only when it is worth stopping the work for:

- **Ask**, if there are clearly different ways and the ticket does not choose; if the way depends on something nobody has tried and a wrong guess would mean building it again; or if a criterion cannot be met as it is written. End with **Questions**: at most three, each with the choices and the one you would take, so that the person can answer in one line.
- **Ready** in every other case. Size, wording, small gaps and what the builder can settle alone are no reason to stop. The builder gets your answer as a hint.
