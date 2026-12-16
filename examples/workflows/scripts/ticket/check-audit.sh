# Checks the audit of an audit-ticket run: every point of the spec is there with a verdict and its proof,
# every gap has a ticket, and nothing else changed. Whether the verdicts are true is the review's part.
# The path comes from the ticket field (agent-fab quotes the value itself).
ticket={{ inputs.ticket }}
base=${AGENT_FAB_BASE_BRANCH:-main}
issues=$(dirname "$ticket")
dir=$issues
[ "$(basename "$dir")" = issues ] && dir=$(dirname "$dir")
spec="$dir/spec.md"
audit="$dir/audit.md"
bad=0
fail() {
  echo "FAIL: $*"
  bad=1
}
if [ ! -f "$audit" ]; then
  echo "FAIL: the audit is missing: $audit"
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# only the audit, the ticket, and new tickets next to it
start=$(git merge-base "$base" HEAD)
{
  git -c core.quotepath=off diff --no-renames --name-status "$start"
  git -c core.quotepath=off ls-files --others --exclude-standard | sed 's/^/A	/'
} | sort -u >"$tmp/changed"
: >"$tmp/new"
while IFS='	' read -r how file; do
  case "$file" in
    "$ticket" | "$audit") ;;
    "$issues"/[0-9]*.md)
      if [ "$how" = A ]; then echo "$file" >>"$tmp/new"; else fail "an audit does not change other tickets: restore $file"; fi
      ;;
    *) fail "an audit changes no code, only $audit, and adds tickets, not $file: restore it" ;;
  esac
done <"$tmp/changed"

# the audit's points as lines: number, verdict, proof or reason there (1/0), tickets; and all quotes
awk -v quotes="$tmp/quotes" '
  function flush() { if (n) print n "\t" verdict "\t" quote "\t" proof "\t" reason "\t" tickets }
  /^[ \t]*(```|~~~)/ { fence = !fence; next }
  fence { next }
  /^## / { flush(); n = 0; on = ($0 ~ /^## Points/); next }
  !on { next }
  /^### / { flush(); n = ++count; verdict = tolower($2); gsub(/[^a-z]/, "", verdict); if (verdict == "") verdict = "missing"; quote = proof = reason = 0; tickets = ""; next }
  !n { next }
  /^[ \t]*>/ { line = $0; sub(/^[ \t]*>[ \t]*/, "", line); if (line != "") { quote = 1; print line > quotes }; next }
  /^\**Proof:/ { if ($0 ~ /`[^`]+`/) proof = 1 }
  /^\**Reason:/ { line = $0; sub(/^\**Reason:\**[ \t]*/, "", line); if (line != "") reason = 1 }
  /^\**Tickets?:/ { line = $0; gsub(/[^0-9]+/, " ", line); tickets = line }
  END { flush() }' "$audit" >"$tmp/points"
touch "$tmp/quotes"
[ -s "$tmp/points" ] || fail "no point under \"## Points\" in $audit"

: >"$tmp/named"
# the file of a ticket number, 7 or 07
file_of() {
  for f in "$issues"/[0-9]*.md; do
    [ "$(basename "$f" | sed -E 's/^0*([0-9]+).*/\1/')" = "$(echo "$1" | sed -E 's/^0*([0-9])/\1/')" ] && echo "$f"
  done | head -1
}
while IFS='	' read -r n verdict quote proof reason tickets; do
  at="point $n ($verdict)"
  [ "$quote" = 1 ] || fail "$at does not quote the spec (> the point, word for word)"
  case "$verdict" in
    met | gap) [ "$proof" = 1 ] || fail "$at has no line \"Proof:\" with the command, test or file in backticks" ;;
    unchecked | none) [ "$reason" = 1 ] || fail "$at has no line \"Reason:\"" ;;
    open) ;;
    *) fail "point $n has the verdict \"$verdict\", not met, gap, open, unchecked or none" ;;
  esac
  case "$verdict" in
    gap | open)
      [ -n "$(echo "$tickets" | tr -d ' ')" ] || fail "$at names no ticket (Ticket: 07)"
      for number in $tickets; do
        file=$(file_of "$number")
        if [ -z "$file" ]; then
          fail "$at names ticket $number, which is not in $issues"
        elif [ "$file" = "$ticket" ]; then
          fail "$at names the audit's own ticket"
        elif [ "$verdict" = gap ]; then
          grep -qxF "$file" "$tmp/new" || fail "$at names $file, which was there before: write a new ticket for the gap, or use the verdict open if that ticket is still open and covers it"
          echo "$file" >>"$tmp/named"
        elif grep -qiE '^[[:space:]>*_-]*\**status\**[[:space:]]*:[[:space:]*]*(resolved|done|closed|wontfix)' "$file"; then
          fail "$at names $file, which is done: then the point is met or a gap"
        fi
      done
      ;;
  esac
done <"$tmp/points"

# every list item of the spec is quoted word for word
flat() { tr -d '*`' | tr -s '[:space:]' ' '; }
quoted=$(flat <"$tmp/quotes")
awk '/^[ \t]*(```|~~~)/ { fence = !fence; next } !fence' "$spec" |
  sed -nE 's/^[[:space:]]*([-*+]|[0-9]+[.)])[[:space:]]+(\[[ xX]\][[:space:]]+)?//p' >"$tmp/items"
missing=0
while IFS= read -r item; do
  item=$(printf '%s' "$item" | flat | sed -E 's/^ //; s/ $//')
  [ -n "$item" ] || continue
  if ! printf '%s' "$quoted" | grep -qF -- "$item"; then
    fail "this point of the spec is not in the audit, word for word: $item"
    missing=$((missing + 1))
  fi
done <"$tmp/items"

# the new tickets: named by a gap, and in the form the board reads
while IFS= read -r file; do
  grep -qxF "$file" "$tmp/named" || fail "$file belongs to no gap in the audit"
  number=$(basename "$file" | sed -E 's/^([0-9]+).*/\1/')
  grep -qE "^# $number: ." "$file" || fail "$file does not begin with \"# $number: <title>\""
  grep -qE '^\*\*Status:\*\* ready-for-agent[[:space:]]*$' "$file" || fail "$file has no line \"**Status:** ready-for-agent\""
  grep -qE '^\*\*Blocked by:\*\* .' "$file" || fail "$file has no line \"**Blocked by:** None\" (or the numbers)"
  grep -qE '^- \[ \] .' "$file" || fail "$file has no acceptance criterion (- [ ] …)"
done <"$tmp/new"

[ "$bad" = 0 ] || exit 1
count() { cut -f2 "$tmp/points" | grep -cx "$1"; }
echo "$audit: $(wc -l <"$tmp/points" | tr -d ' ') points: $(count met) met, $(count gap) gap, $(count open) open, $(count unchecked) unchecked, $(count none) none; $(wc -l <"$tmp/new" | tr -d ' ') new ticket(s)"
