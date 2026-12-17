// Keys as the views get them: the text of a printable key, else the sequence a terminal sends for
// it. The screen (src/ui/) turns its key events into these; the tests send them directly.

const ESC = "\u001b";
const SEQUENCES: Record<string, readonly string[]> = {
  escape: [ESC],
  enter: ["\r", "\n"],
  tab: ["\t"],
  "shift+tab": [`${ESC}[Z`],
  backspace: ["\u007f", "\b"],
  "alt+backspace": [`${ESC}\u007f`, `${ESC}\b`],
  delete: [`${ESC}[3~`],
  up: [`${ESC}[A`, `${ESC}OA`],
  down: [`${ESC}[B`, `${ESC}OB`],
  right: [`${ESC}[C`, `${ESC}OC`],
  left: [`${ESC}[D`, `${ESC}OD`],
  "shift+up": [`${ESC}[1;2A`],
  "shift+down": [`${ESC}[1;2B`],
  "alt+left": [`${ESC}[1;3D`, `${ESC}b`],
  "alt+right": [`${ESC}[1;3C`, `${ESC}f`],
  "ctrl+left": [`${ESC}[1;5D`],
  "ctrl+right": [`${ESC}[1;5C`],
  home: [`${ESC}[H`, `${ESC}[1~`, `${ESC}OH`],
  end: [`${ESC}[F`, `${ESC}[4~`, `${ESC}OF`],
  pageUp: [`${ESC}[5~`],
  pageDown: [`${ESC}[6~`],
};

/** Whether the data is this key: "enter", "shift+up", "ctrl+x" */
export function matchesKey(data: string, key: string): boolean {
  const known = SEQUENCES[key];
  if (known) return known.includes(data);
  const letter = /^ctrl\+([a-z])$/.exec(key)?.[1];
  return letter !== undefined && data === String.fromCharCode(letter.charCodeAt(0) - 96);
}

/** The data of a key by its name; undefined for one the views do not know */
export function keyData(key: string): string | undefined {
  const known = SEQUENCES[key]?.[0];
  if (known) return known;
  const letter = /^ctrl\+([a-z])$/.exec(key)?.[1];
  return letter && String.fromCharCode(letter.charCodeAt(0) - 96);
}
