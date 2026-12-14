# Entwurf: Automodus für Tickets (0.10.0)

Stand: 14.12.2026, bezogen auf 0.9.0. Entwurf zur Abnahme, noch nicht im Repo.

## Ziel

Abends ein Feature starten, morgens einen Branch vorfinden, der so viele Tickets wie möglich gelöst hat, jedes mit grünen Checks und bestandener Review. Nichts davon landet ohne dich in `main`.

## Ablauf eines Durchgangs

1. **Start:** `A` auf einem Ticket im Backlog (das Feature dieses Tickets) oder das Tool `board_auto_start(feature)`. Ein Dialog zeigt die Tickets in der Reihenfolge, in der sie laufen würden, und die Grenzen (Anzahl, Zeit); erst nach Bestätigung geht es los.
2. **Sammel-Branch:** agent-fab legt `auto/<feature>-<datum>` an, vom Branch, der im Repo gerade ausgecheckt ist (wie bei normalen Runs). Der Checkout des Repos bleibt unverändert.
3. **Ticket für Ticket:** das nächste bereite Ticket (Regeln unten) startet als normaler Run mit `implement-ticket`, aber mit dem Sammel-Branch als Basis. Es erscheint wie jeder Run auf dem Board, mit einer Markierung `auto`.
4. **Erfolg:** endet der Run mit `succeeded` (Checks grün, Review „Approve“, Ticket auf `done` gesetzt), merged agent-fab ihn in den Sammel-Branch und startet das nächste Ticket von dort.
5. **Anhalten:** bei `failed`, `cancelled`, `interrupted` oder einem Merge-Konflikt endet der Durchgang. Der Run bleibt auf dem Board, zum Ansehen, Fortsetzen oder Verwerfen. Nichts wird übersprungen.
6. **Rückfrage:** steht ein Run auf `waiting`, wartet der Durchgang mit. Beantwortest du sie, läuft er weiter. agent-fab beantwortet nichts selbst.
7. **Grenzen:** höchstens N Tickets (Vorgabe 10) und ein Zeitbudget (Vorgabe 8 h). Danach startet kein neues Ticket mehr; ein laufendes darf zu Ende laufen.
8. **Morgens:** das Board zeigt oben eine Zeile zum Durchgang (z. B. `auto aoc2026: 4/7 gemergt, angehalten bei 05: Checks rot`). `Enter` darauf öffnet die Übersicht: gemergte Tickets mit Commit, der Run, an dem es hängt, und warum, übersprungene Tickets mit Grund.
9. **Übernehmen:** aus der Übersicht
   - `m`: den Sammel-Branch in den Ausgangsbranch mergen (wie `m` bei einem Run, `--no-ff`, gleiche Prüfungen),
   - `p`: als PR/MR zustellen (wie `p` bei einem Run, über `lib/deliver.dot`),
   - `d`: den Sammel-Branch verwerfen.

## Welches Ticket als Nächstes

- Nur Tickets des gewählten Features, aufsteigend nach Nummer.
- Ein Ticket ist dran, wenn es `ready-for-agent` ist, im Repo committet ist, noch keinen Run hat und jeder Blocker entweder im Ausgangsbranch erledigt ist oder in diesem Durchgang gemergt wurde.
- Tickets mit anderem Status (`ready-for-human`, `needs-info`, …) werden übersprungen und in der Übersicht genannt. Tickets, die von einem übersprungenen abhängen, laufen ebenfalls nicht.
- Gibt es kein bereites Ticket mehr, endet der Durchgang als `fertig`.

Der Backlog liest die Tickets weiter nur aus dem Checkout. Welche Tickets der Durchgang erledigt hat, merkt er sich selbst; ein erneutes Einlesen aus dem Sammel-Branch ist nicht nötig, weil `resolve.sh` den Status nur auf dem Run-Branch ändert und der mit dem Merge mitkommt.

## Technik

### Merge in einen Branch, der nicht ausgecheckt ist

Heute merged `mergeRun` im Checkout des Repos und verlangt, dass dort die Basis ausgecheckt und sauber ist. Für den Sammel-Branch geht das nicht. Neu: `mergeIntoRef(repo, ref, branch, message)` mit `git merge-tree --write-tree` (git ≥ 2.38 ist schon Voraussetzung), `git commit-tree -p <ref> -p <branch>` und `git update-ref <ref> <neu> <alt>`. Ohne Checkout, ohne Worktree, atomar über den alten Wert. Verweigert, wenn der Ref in irgendeinem Worktree ausgecheckt ist.

Das nützt auch außerhalb des Automodus: `m` auf einem Run, dessen Basis nicht ausgecheckt ist.

### Basis eines Runs

`createRun` bekommt eine optionale Basis (`{ base: "auto/…" }`). Ohne sie bleibt es beim ausgecheckten Branch. Update (`u`), Diff, Log und Merge-Ziel richten sich schon heute nach `baseBranch` des Runs.

### Der Durchgang im Daemon

Ein `AutoPass` im Daemon (neben `RunManager`), kein allgemeines Run-Ketten-System:

- hört auf Statuswechsel der Runs (wie das Board), startet, merged, hält an;
- speichert seinen Zustand in `.board/auto/<id>.json` (Feature, Sammel-Branch, Grenzen, Tickets mit Ergebnis, aktueller Run). Nach einem Neustart des Daemons ist ein laufender Durchgang `unterbrochen`, wie Runs heute, und lässt sich fortsetzen;
- höchstens ein Durchgang pro Repo; normale Runs laufen daneben weiter;
- zählt für den Leerlauf-Stopp des Daemons als aktiv.

Protokoll: neue Anfragen `auto_start`, `auto_stop`, `auto_resume`, `auto_list`, und ein `auto`-Teil im Board-Event. Protokollversion bleibt 2 (nur Ergänzungen).

### Bedienung

- **Board:** `A` startet, Kopfzeile und Übersicht wie oben, `x` in der Übersicht hält an (der laufende Run wird abgebrochen und bleibt fortsetzbar).
- **Tools** (pi und opencode, mit Bestätigung): `board_auto_start(feature, maxTickets?, hours?)`, `board_auto_stop`, `board_auto_merge`, `board_auto_deliver`, `board_auto_discard`; `board_status` zeigt den Durchgang.
- **CLI:** `agent-fab status` zeigt den Durchgang.

### Nacht auf dem Mac

Schläft der Mac, stehen die Runs. Während eines Durchgangs startet agent-fab auf macOS `caffeinate -i -w <pid des Daemons>`, das verhindert nur das Einschlafen bei Leerlauf und endet mit dem Durchgang. Abschaltbar mit `AGENT_FAB_CAFFEINATE=0`.

## Schnitte (je ein PR)

1. `mergeIntoRef` und die Basis für `createRun`, mit Tests. Noch keine sichtbare Änderung, außer dass `m` auch auf nicht ausgecheckte Basen merged.
2. `AutoPass` im Daemon: Auswahl, Merge, Anhalten, Grenzen, Speichern und Fortsetzen; Protokoll; Tests mit einem Fake-Workflow.
3. Board (`A`, Kopfzeile, Übersicht, Übernehmen), Tools, `agent-fab status`, `caffeinate`.
4. Doku (`docs/automode.md`, Board-Tasten, Tools), CHANGELOG, Release 0.10.0.

## Entschieden

- **Nacheinander, nie parallel:** jedes Ticket startet vom Sammel-Branch mit allen vorher gemergten Tickets. Parallel (z. B. höchstens 2, nur ohne gegenseitige Blocker) vielleicht später als Option.
- **Feature** = ein Ordner unter `.scratch/` (z. B. `aoc2026`), wie der Backlog die Tickets gruppiert.
- **Nicht bereite Tickets** werden übersprungen und in der Übersicht genannt; Tickets, die von ihnen abhängen, laufen auch nicht.
- **Zeitbudget abgelaufen:** das laufende Ticket läuft zu Ende, danach startet keins mehr.
- **Workflow:** fest `implement-ticket`.
- **Ein Feature pro Durchgang**, mit eigenem Sammel-Branch.
- **`caffeinate`** standardmäßig an, abschaltbar mit `AGENT_FAB_CAFFEINATE=0`.

## Stand

- Schnitt 1 (Merge ohne Checkout, Basis für `createRun`): gemergt in #52
- Schnitt 2 (AutoPilot im Daemon, `auto_*`-Anfragen): gemergt in #53
- Schnitt 3a (Übernehmen, Tools, `agent-fab status`, `caffeinate`, `docs/autopilot.md`): gemergt in #54
- Schnitt 3b (Board: `A`, Kopfzeile, Übersicht): gemergt in #55
- Zustellen eines Durchgangs als PR: gemergt in #56
