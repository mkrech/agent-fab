# Audit a feature against its spec

Ticket: `{{ inputs.ticket }}` (a Markdown file in this repo). The feature's tickets were built and reviewed one by one. You find out whether all of them together do what the spec promises. The output above names the spec, the place of your audit, the tickets that are still open and those a person declined. You change no code.

1. Read the spec, `spec.md` of the feature, and its tickets. Read `GLOSSARY.md` and ADRs under `docs/adr/` if they exist.
2. Run the checks (`.board/check.sh`) and get the program to run.
3. Take the points of the spec one after another and try each on the running program, as the person would whom the spec speaks of. A point is every list item, and every promise in the text between them. If a point names several things ("add, change and delete"), try each. Then look where tickets meet: what one ticket writes, does the other read it? Are messages, names and errors the same everywhere?
4. Work in a temporary folder outside the repo where a trial writes files; leave nothing behind in the repo.
5. Write the audit, then a ticket for each gap.

The audit is `audit.md` next to the spec. If one is there, it is from an earlier audit: replace it, and try everything again. It is in the language of the spec, with exactly these headings and words, as a script reads them:

```
# Audit of <feature>

## Result
Does the feature do what the spec promises? Two or three sentences, the most important gap first.

## Points

### met
> <the point of the spec, copied word for word>

Proof: `<the command you ran>` → what came out

### gap
> <the point, word for word>

Proof: `<the command you ran>` → what came out, and what the spec asks for
Ticket: 07
```

The verdicts:

- `met`: you tried it and it does what the point says, all of it. That a ticket is resolved or a test exists proves nothing by itself. For a point that cannot be run, such as a decision about the structure, the proof is the place in the code (`src/app.py:12`)
- `gap`: something of it is missing or does something else. Partly met is a gap. `Ticket:` names the ticket you write for it
- `open`: missing, but an open ticket covers it already. `Ticket:` names that one; write no new one
- `declined`: missing, and a ticket for exactly this is in the list of declined ones above: a person decided against it. `Ticket:` names that one; write no new one
- `unchecked`: you could not find out here. `Reason:` says why and what it would take
- `none`: nothing to check, such as background or what the spec leaves out of scope. `Reason:` in a few words

Every point has its own block, also if two are alike. Only the spec counts: what you would do better or what the spec does not mention is no gap.

The ticket for a gap is a new file next to the other tickets, at the next free number, `<number>-<short-title>.md`. Gaps with one cause share a ticket; each ticket is small enough for one run. Do not change the other tickets.

```
# 07: <title>

**What to build:** <what the feature shall do, what it does now, and how to see it: the command and its output>

**Blocked by:** None

**Status:** ready-for-agent

- [ ] <criterion that can be checked>
```

In your own ticket, tick the criteria you met (`- [ ]` → `- [x]`); change nothing else in it, the workflow sets its Status.

If a review above asked for changes, the audit exists already: try again what it names and correct the audit and its tickets; delete a new ticket whose gap turned out to be none.

At the end, give the result and the gaps with their tickets.
