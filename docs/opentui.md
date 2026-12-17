# The OpenTUI board

A second board, drawn with [OpenTUI](https://opentui.com). It shows the same list as [the board](board.md), which stays the default, and opens what is behind a line with `⏎`: the live log of its run, the ticket, or the autopilot's pass or plan. `v` puts list and details side by side, and `D` shows diffs in colour. It is smaller than the default board and works on the same runs: both can be open at once.

```bash
npm install -g agent-fab-opentui     # the same version as agent-fab
agent-fab --ui opentui               # or AGENT_FAB_UI=opentui; with --demo to try it
```

OpenTUI needs [Bun](https://bun.sh). The package brings it along (about 160 MB in all), so nothing else has to be installed; `AGENT_FAB_BUN` names another one. agent-fab itself, its daemon and the runs stay on Node.

| Key | Effect |
|---|---|
| `↑↓`, wheel, click | select a line; a second click opens it |
| `⏎` | its details on the full screen; `esc` or `q` goes back |
| `v` | list and details side by side (from 110 columns), or the list alone |
| `tab` | the next line that waits for you |
| `/` | search; `⏎` keeps it, `esc` clears it |
| `a` | answer the run's open question |
| `s` | steer the run's agent; on a feature's line, or with checked tickets, start the autopilot (`y` confirms) |
| `space` | check a ticket for the autopilot; on a feature's line fold or unfold it |
| `*` | check every ticket of the feature a pass would run, or none |
| `t` | show or hide the done tickets |
| `D` | the run's diff against the base |
| `PgUp` `PgDn` | a page in the list, or of the details |
| `q` | close the board; the runs keep going |

- **Checking tickets:** once one is checked, the line above the keys shows what the [autopilot](autopilot.md) would run, in which order, and what not and why. It follows every check. A pass goes over one feature.
- **Answering:** the option's letter or `↑↓` selects, `tab` goes to the note, `⏎` sends, `esc` goes back.
- **Steering:** `tab` switches between now (steer) and after this turn (follow-up).
- **Diff:** `n`/`p` next and previous file, `v` side by side or unified (side by side from 120 columns), `g`/`G` top and end. Files over 2000 lines are only named.

**Only on the default board so far:** starting a single ticket, creating one, stopping or taking over an autopilot pass, merge, discard, deliver, update, resume and cancel. In the demo the autopilot only plans.

It needs the daemon, so it does not open with `--no-daemon`. Like agent-fab, it runs on macOS and Linux.

## Working on it

```bash
npm ci && npm ci --prefix opentui-board
node bin/agent-fab.ts --demo --ui opentui
npm test --prefix opentui-board
```

The board is in `opentui-board/`, a package of its own, and gets its data from `src/control/remote-board.ts` and draws its list with `renderList` of `src/tui/list-view.ts`, the default board's. `src/opentui.ts` finds and starts it. Both packages are released with the same version.
