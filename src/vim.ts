/**
 * Vim editing for the prompt editor. `/vim` toggles it for the session.
 *
 * Modes     insert (default), normal, visual (v), visual line (V)
 * Motions   h j k l  w b e ge W B E gE  0 ^ _ g_ $  gg G  { }  %  f F t T ; ,
 * Operators d c y > < gu gU g~ with motions, text objects, or doubled (dd, guu)
 * Objects   i/a + w W p " ' ` ( ) b { } B [ ] < >
 * Other     i a I A o O  x X s S D C Y  p P  r ~ J  u ctrl+r  .   (counts work)
 *
 * j/k follow wrapped rows; k at the top and j at the bottom browse prompt history.
 * Enter submits from normal mode. Escape in idle normal mode is pi's interrupt.
 *
 * Relies on pi editor internals: if they change, the default editor is kept.
 */
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Mode = "insert" | "normal" | "visual" | "vline";

interface Command {
	name: string; // motion, "i"/"a" + object, "line" for doubled operators, or a plain command
	count?: number;
	op?: string;
	arg?: string; // character for f F t T r
	/** Extent of the selection a visual command was applied to, for "." */
	extent?: { linewise: boolean; lines: number; width: number };
}

/** One grapheme, collapsed paste marker, or newline. Every line ends in a newline cell. */
interface Cell {
	text: string;
	line: number;
	col: number;
	kind: number; // 0 blank, 1 word, 2 punctuation, 3 paste marker
}

interface Doc {
	cells: Cell[];
	starts: number[]; // first cell of each line
	ends: number[]; // newline cell of each line
}

interface Target {
	to: number;
	inclusive?: boolean;
	linewise?: boolean;
}

interface Range {
	from: number;
	to: number; // exclusive
	linewise?: boolean;
}

interface Snapshot {
	lines: string[];
	line: number;
	col: number;
	pastes: Map<number, string>;
	pasteCounter: number;
}

const INDENT = "  ";
const UNDO_LIMIT = 500;
const OPERATORS = new Set(["d", "c", "y", ">", "<", "gu", "gU", "g~"]);
const MOTIONS = new Set([..."hjklwbeWBE0^_$G{}%;,", "gg", "ge", "gE", "g_"]);
const CHAR_MOTIONS = new Set([..."fFtT"]);
const OBJECTS = new Set([..."wWp\"'`()b{}B[]<>"]);
const COMMANDS = new Set([..."iaIAoOxXsSDCYpPJ~uvV."]);
const VISUAL_COMMANDS = new Set([..."dxXDcsSCRyY><~uUJpPovV"]);
const SHORTHANDS: Record<string, [op: string, name: string]> = {
	x: ["d", "l"],
	X: ["d", "h"],
	D: ["d", "$"],
	C: ["c", "$"],
	s: ["c", "l"],
	S: ["c", "line"],
	Y: ["y", "line"],
};
const NOT_REPEATABLE = new Set(["u", ".", "v", "V"]);
const PAIRS: Record<string, [string, string]> = {
	"(": ["(", ")"],
	")": ["(", ")"],
	b: ["(", ")"],
	"{": ["{", "}"],
	"}": ["{", "}"],
	B: ["{", "}"],
	"[": ["[", "]"],
	"]": ["[", "]"],
	"<": ["<", ">"],
	">": ["<", ">"],
};
/** Internals used below. */
const REQUIRED_METHODS = [
	"segment",
	"getVisualLayout",
	"findCurrentVisualLine",
	"layoutRows",
	"setCursorCol",
	"pushUndoSnapshot",
	"cancelAutocomplete",
	"exitHistoryBrowsing",
	"navigateHistory",
	"expandPasteMarkers",
	"submitValue",
	"renderBottomBorder",
];

/** Parses typed keys. Returns undefined while incomplete and null when invalid. */
function parseKeys(keys: string[], visual: boolean): Command | null | undefined {
	let i = 0;
	const readCount = (): number | undefined => {
		let digits = "";
		while (i < keys.length && (digits ? /^[0-9]$/ : /^[1-9]$/).test(keys[i]!)) digits += keys[i++];
		return digits ? Math.min(Number(digits), 9999) : undefined;
	};
	const readKey = (): string | undefined => {
		const key = keys[i++];
		if (key !== "g") return key;
		const next = keys[i++];
		return next === undefined ? undefined : `g${next}`;
	};

	let count = readCount();
	let key = readKey();
	if (key === undefined) return undefined;

	let op: string | undefined;
	if (!visual && OPERATORS.has(key)) {
		op = key;
		const motionCount = readCount();
		if (motionCount !== undefined) count = Math.min((count ?? 1) * motionCount, 9999);
		key = readKey();
		if (key === undefined) return undefined;
		// dd, guu, gUU, g~~ (and gugu etc.)
		if (key === op || (op.length === 2 && key === op[1])) return { name: "line", op, count };
	}

	if ((op || visual) && (key === "i" || key === "a")) {
		const object = keys[i];
		if (object === undefined) return undefined;
		return OBJECTS.has(object) ? { name: key + object, op, count } : null;
	}
	if (CHAR_MOTIONS.has(key) || (key === "r" && !op)) {
		const arg = keys[i];
		return arg === undefined ? undefined : { name: key, op, count, arg };
	}
	if (MOTIONS.has(key)) return { name: key, op, count };
	if (op) return null;
	if (visual) {
		if (key === "gu" || key === "gU" || key === "g~") return { name: key, count };
		return VISUAL_COMMANDS.has(key) ? { name: key, count } : null;
	}
	if (!COMMANDS.has(key)) return null;
	const shorthand = SHORTHANDS[key];
	return shorthand ? { op: shorthand[0], name: shorthand[1], count } : { name: key, count };
}

function kindOf(text: string): number {
	if (/^\s*$/u.test(text)) return 0;
	if (/^\[paste #\d+.*\]$/.test(text)) return 3;
	return /^[\p{L}\p{N}\p{M}_]/u.test(text) ? 1 : 2;
}

function changeCase(op: string, text: string): string {
	if (op === "gu") return text.toLowerCase();
	if (op === "gU") return text.toUpperCase();
	const upper = text.toUpperCase();
	return text === upper ? text.toLowerCase() : upper;
}

// The members used here are private in pi's typings
const BaseEditor = CustomEditor as unknown as new (...args: any[]) => any;

export class VimEditor extends BaseEditor {
	mode: Mode = "insert";
	highlight: (text: string) => string = (text) => `\x1b[4m${text}\x1b[24m`;

	private keys: string[] = [];
	private anchor = { line: 0, col: 0 };
	private goalColumn: number | undefined;
	private register = { raw: "", expanded: "", linewise: false };
	private lastFind: { name: string; arg: string } | undefined;
	private lastChange: { command: Command; inserted: string } | undefined;
	private undoList: Snapshot[] = [];
	private redoList: Snapshot[] = [];
	private commandStart: Snapshot | undefined;
	private insertion: { start: Snapshot; command?: Command; text: string; offset: number } | undefined;

	static isSupported(): boolean {
		return REQUIRED_METHODS.every((name) => typeof (CustomEditor.prototype as any)[name] === "function");
	}

	// ---------------------------------------------------------------- input

	handleInput(data: string): void {
		if (this.isInPaste || data.includes("\x1b[200~")) {
			this.passThrough(data);
			return;
		}
		const escape = matchesKey(data, "escape") || matchesKey(data, "ctrl+[");

		if (this.mode === "insert") {
			if (escape) this.leaveInsert();
			else super.handleInput(data);
			return;
		}

		this.clampCursor();
		if (escape) {
			if (this.keys.length > 0) this.keys = [];
			else if (this.mode !== "normal") this.mode = "normal";
			else super.handleInput(data);
			return;
		}

		const printable = matchesKey(data, "shift+space")
			? " "
			: (decodePrintableKey(data) ?? (data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127 ? data : undefined));
		if (printable !== undefined && !printable.startsWith("\x1b")) {
			const chars = [...printable];
			chars.forEach((char, i) => {
				// A command may switch to insert mode partway through batched input
				if (this.mode === "insert") super.handleInput(chars[i]);
				else this.handleKey(char);
			});
			return;
		}

		const alias = this.aliasFor(data);
		if (alias) {
			// Motions complete operators and counts, but aren't literal arguments to r/f/t.
			const last = this.keys.at(-1);
			if (last && (last === "r" || CHAR_MOTIONS.has(last))) this.keys = [];
			if (alias === "0") {
				// Home means line start, not another digit of a pending count.
				while (/^[0-9]$/.test(this.keys.at(-1) ?? "")) this.keys.pop();
			}
			this.handleKey(alias);
			return;
		}

		const pending = this.keys.length > 0;
		this.keys = [];
		if (matchesKey(data, "enter") && (pending || this.mode !== "normal")) return; // don't submit by accident
		if (matchesKey(data, "tab")) return;
		if (matchesKey(data, "ctrl+r")) {
			this.mode = "normal";
			this.timeTravel(this.redoList, this.undoList);
			return;
		}
		this.passThrough(data);
	}

	private aliasFor(data: string): string | undefined {
		if (matchesKey(data, "left") || matchesKey(data, "backspace")) return "h";
		if (matchesKey(data, "right")) return "l";
		if (matchesKey(data, "up")) return "k";
		if (matchesKey(data, "down")) return "j";
		if (matchesKey(data, "home")) return "0";
		if (matchesKey(data, "end")) return "$";
		if (matchesKey(data, "delete")) return "x";
		return undefined;
	}

	/** Lets pi handle the input, keeping its edits undoable with u. */
	private passThrough(data: string): void {
		if (this.mode === "insert") {
			super.handleInput(data);
			return;
		}
		const before = this.snapshot();
		// Pi buffers bracketed paste until the closing marker, even across input chunks.
		const appendPaste = this.mode === "normal" && data.includes("\x1b[201~");
		if (appendPaste) this.stepOnLine(1);
		super.handleInput(data);
		if (!this.isMode("insert")) {
			if (appendPaste) this.stepOnLine(-1);
			this.recordUndo(before);
			this.goalColumn = undefined;
			this.clampCursor();
		}
	}

	private handleKey(key: string): void {
		this.keys.push(key === " " && this.keys.length === 0 ? "l" : key);
		const visual = this.mode !== "normal";
		const command = parseKeys(this.keys, visual);
		if (command === undefined) return;
		this.keys = [];
		if (command === null) return;

		this.lastAction = null;
		this.commandStart = this.snapshot();
		if (command.op || (command.name !== "j" && command.name !== "k" && command.name !== "$")) {
			this.goalColumn = undefined;
		}
		if (visual) this.runVisual(command);
		else this.runNormal(command);
		if (this.isMode("insert")) return;
		this.recordUndo(this.commandStart);
		this.clampCursor();
	}

	/** Avoids TypeScript narrowing `mode` across calls that change it. */
	private isMode(mode: Mode): boolean {
		return this.mode === mode;
	}

	// ------------------------------------------------------------- document

	private doc(): Doc {
		const doc: Doc = { cells: [], starts: [], ends: [] };
		this.state.lines.forEach((text: string, line: number) => {
			doc.starts.push(doc.cells.length);
			for (const seg of this.segment(text, "grapheme")) {
				doc.cells.push({ text: seg.segment, line, col: seg.index, kind: kindOf(seg.segment) });
			}
			doc.ends.push(doc.cells.length);
			doc.cells.push({ text: "\n", line, col: text.length, kind: 0 });
		});
		return doc;
	}

	private indexAt(doc: Doc, line: number, col: number): number {
		const row = Math.max(0, Math.min(line, doc.starts.length - 1));
		let index = doc.starts[row]!;
		while (index < doc.ends[row]! && doc.cells[index + 1]!.col <= col) index++;
		return index;
	}

	private cursorIndex(doc: Doc): number {
		return this.indexAt(doc, this.state.cursorLine, this.state.cursorCol);
	}

	private moveTo(doc: Doc, index: number): void {
		const cell = doc.cells[Math.max(0, Math.min(index, doc.cells.length - 1))]!;
		this.state.cursorLine = cell.line;
		this.setCursorCol(cell.col);
	}

	/** Switch between a normal-mode cell and the insertion point immediately after it. */
	private stepOnLine(delta: 1 | -1): void {
		const doc = this.doc();
		const line = this.state.cursorLine;
		const next = this.cursorIndex(doc) + delta;
		if (next >= doc.starts[line]! && next <= doc.ends[line]!) this.moveTo(doc, next);
	}

	private textOf(doc: Doc, from: number, to: number): string {
		return doc.cells
			.slice(from, to)
			.map((cell) => cell.text)
			.join("");
	}

	private firstNonBlank(doc: Doc, line: number): number {
		let index = doc.starts[line]!;
		while (index < doc.ends[line]! && doc.cells[index]!.kind === 0) index++;
		return index;
	}

	/** Outside insert mode the cursor sits on a character, not after the last one. */
	private clampCursor(): void {
		if (this.mode === "insert") return;
		const line: string = this.state.lines[this.state.cursorLine] ?? "";
		if (this.state.cursorCol < line.length) return;
		const last = [...this.segment(line, "grapheme")].pop();
		this.setCursorCol(last?.index ?? 0);
	}

	private setLines(lines: string[], line: number, col: number): void {
		this.cancelAutocomplete();
		this.exitHistoryBrowsing();
		this.pushUndoSnapshot(); // keeps pi's own undo key working
		this.state.lines = lines.length > 0 ? lines : [""];
		this.state.cursorLine = Math.max(0, Math.min(line, this.state.lines.length - 1));
		this.setCursorCol(col);
		this.onChange?.(this.getText());
	}

	/** Replaces cells [from, to) and leaves the cursor at the start of the replacement. */
	private replace(doc: Doc, from: number, to: number, text: string): void {
		const end = Math.min(to, doc.cells.length - 1); // the final newline is virtual
		const content = this.textOf(doc, 0, from) + text + this.textOf(doc, end, doc.cells.length - 1);
		const { line, col } = doc.cells[from]!;
		this.setLines(content.split("\n"), line, col);
	}

	// ----------------------------------------------------------------- undo

	private snapshot(): Snapshot {
		return {
			lines: [...this.state.lines],
			line: this.state.cursorLine,
			col: this.state.cursorCol,
			pastes: new Map(this.pastes),
			pasteCounter: this.pasteCounter,
		};
	}

	private recordUndo(before: Snapshot): void {
		const text = before.lines.join("\n");
		if (text === this.getText()) return;
		this.redoList = [];
		if (this.undoList.at(-1)?.lines.join("\n") === text) return;
		this.undoList.push(before);
		if (this.undoList.length > UNDO_LIMIT) this.undoList.shift();
	}

	private timeTravel(from: Snapshot[], to: Snapshot[], count = 1): void {
		for (let i = 0; i < count; i++) {
			const target = from.pop();
			if (!target) break;
			to.push(this.snapshot());
			this.pastes = new Map(target.pastes);
			this.pasteCounter = target.pasteCounter;
			this.setLines([...target.lines], target.line, target.col);
		}
		this.goalColumn = undefined;
		this.clampCursor();
	}

	// --------------------------------------------------------- insert mode

	private enterInsert(command?: Command): void {
		const doc = this.doc();
		this.mode = "insert";
		this.keys = [];
		this.insertion = {
			start: this.commandStart ?? this.snapshot(),
			command,
			text: this.getText(),
			offset: this.textOf(doc, 0, this.cursorIndex(doc)).length,
		};
	}

	private finishInsertUndo(): void {
		// The initial insert session starts with an empty prompt, before enterInsert runs.
		const start = this.insertion?.start ?? { ...this.snapshot(), lines: [""], line: 0, col: 0 };
		this.insertion = undefined;
		this.recordUndo(start);
	}

	private leaveInsert(): void {
		this.cancelAutocomplete();
		this.lastAction = null;
		const insertion = this.insertion;

		if (insertion?.command) {
			const { command, text, offset } = insertion;
			const now = this.getText();
			const suffix = text.slice(offset);
			const simple =
				now.length >= text.length && now.startsWith(text.slice(0, offset)) && now.endsWith(suffix);
			const inserted = simple ? now.slice(offset, now.length - suffix.length) : "";
			const repeat = command.op ? 1 : (command.count ?? 1);
			if (inserted && repeat > 1) {
				const separator = command.name === "o" || command.name === "O" ? "\n" : "";
				this.insertRaw((separator + inserted).repeat(repeat - 1));
			}
			this.lastChange = { command, inserted };
		}

		this.mode = "normal";
		this.keys = [];
		this.goalColumn = undefined;
		this.finishInsertUndo();
		this.stepOnLine(-1);
	}

	/** Inserts at the cursor and leaves the cursor after the text. */
	private insertRaw(text: string): void {
		const line: string = this.state.lines[this.state.cursorLine] ?? "";
		const added = text.split("\n");
		const row = this.state.cursorLine + added.length - 1;
		const col = (added.length === 1 ? this.state.cursorCol : 0) + added.at(-1)!.length;
		const merged = (line.slice(0, this.state.cursorCol) + text + line.slice(this.state.cursorCol)).split("\n");
		const lines = [...this.state.lines];
		lines.splice(this.state.cursorLine, 1, ...merged);
		this.setLines(lines, row, col);
	}

	/** A new prompt starts in insert mode. */
	submitValue(): void {
		super.submitValue();
		this.undoList = [];
		this.redoList = [];
		this.resetToInsert();
	}

	setText(text: string): void {
		const before = this.snapshot();
		// Keep typing before and after an external replacement in separate undo steps.
		const interrupted = this.mode === "insert" && text !== this.getText();
		if (interrupted) this.finishInsertUndo();
		super.setText(text);
		this.recordUndo(before);
		this.goalColumn = undefined;
		if (interrupted || text === "") this.resetToInsert();
		else if (this.mode === "visual" || this.mode === "vline") this.mode = "normal";
	}

	private resetToInsert(): void {
		this.commandStart = undefined;
		this.enterInsert();
	}

	// ------------------------------------------------------------- motions

	private motion(doc: Doc, start: number, command: Command): Target | null {
		const { cells, starts, ends } = doc;
		const { name, op } = command;
		const n = command.count ?? 1;
		const line = cells[start]!.line;
		const lastCell = cells.length - 1;
		const lastLine = starts.length - 1;
		const big = name === "W" || name === "B" || name === "E" || name === "gE";
		const kind = (i: number) => (big && cells[i]!.kind > 0 ? 1 : cells[i]!.kind);
		const emptyLine = (i: number) => starts[cells[i]!.line] === i && ends[cells[i]!.line] === i;
		let i = start;

		const wordEnd = () => {
			i = Math.min(i + 1, lastCell);
			while (i < lastCell && kind(i) === 0) i++;
			while (i < lastCell && kind(i + 1) === kind(i) && kind(i) !== 0) i++;
		};

		switch (name) {
			case "h":
				return start === starts[line] ? null : { to: Math.max(starts[line]!, start - n) };
			case "l":
				return { to: Math.min(ends[line]!, start + n) };
			case "0":
				return { to: starts[line]! };
			case "^":
				return { to: this.firstNonBlank(doc, line) };
			case "_": {
				const row = line + n - 1;
				return row > lastLine ? null : { to: this.firstNonBlank(doc, row), linewise: true };
			}
			case "$":
				return { to: ends[Math.min(line + n - 1, lastLine)]! };
			case "g_": {
				const row = Math.min(line + n - 1, lastLine);
				i = ends[row]!;
				while (i > starts[row]! && kind(i) === 0) i--;
				return { to: i, inclusive: ends[row] !== starts[row] };
			}
			case "j":
			case "k": {
				const row = name === "j" ? line + n : line - n;
				if (row < 0 || row > lastLine) return null;
				return { to: this.indexAt(doc, row, cells[start]!.col), linewise: true };
			}
			case "gg":
			case "G": {
				const row = command.count === undefined ? (name === "gg" ? 0 : lastLine) : Math.min(n - 1, lastLine);
				return { to: this.firstNonBlank(doc, row), linewise: true };
			}
			case "w":
			case "W": {
				if (op === "c" && kind(start) !== 0) {
					// cw keeps the whitespace after the word
					while (kind(i + 1) === kind(i)) i++;
					for (let k = 1; k < n; k++) wordEnd();
					return { to: i, inclusive: true };
				}
				for (let k = 0; k < n && i < lastCell; k++) {
					const from = i;
					const current = kind(i);
					if (current !== 0) while (i < lastCell && kind(i) === current) i++;
					while (i < lastCell && kind(i) === 0 && !(i !== from && emptyLine(i))) i++;
				}
				// An operator over the last word of a line stops at the end of that line
				while (op && cells[i]!.line > line && i <= this.firstNonBlank(doc, cells[i]!.line)) {
					i = ends[cells[i]!.line - 1]!;
				}
				return { to: Math.max(i, start) };
			}
			case "b":
			case "B":
				if (start === 0) return null;
				for (let k = 0; k < n && i > 0; k++) {
					i--;
					while (i > 0 && kind(i) === 0 && !emptyLine(i)) i--;
					while (i > 0 && kind(i) !== 0 && kind(i - 1) === kind(i)) i--;
				}
				return { to: i };
			case "e":
			case "E":
				for (let k = 0; k < n; k++) wordEnd();
				return { to: i, inclusive: true };
			case "ge":
			case "gE":
				if (start === 0) return null;
				for (let k = 0; k < n && i > 0; k++) {
					const current = kind(i);
					if (current !== 0) while (i > 0 && kind(i) === current) i--;
					while (i > 0 && kind(i) === 0 && !(i !== start && emptyLine(i))) i--;
				}
				return { to: i, inclusive: true };
			case "{":
			case "}": {
				const step = name === "}" ? 1 : -1;
				const empty = (row: number) => starts[row] === ends[row];
				let row = line;
				for (let k = 0; k < n; k++) {
					while (row >= 0 && row <= lastLine && empty(row)) row += step;
					while (row >= 0 && row <= lastLine && !empty(row)) row += step;
				}
				if (row < 0) return { to: 0 };
				return { to: row > lastLine ? lastCell : starts[row]! };
			}
			case "%": {
				while (i < ends[line]! && !/^[()[\]{}]$/.test(cells[i]!.text)) i++;
				if (i === ends[line]) return null;
				const [open, close] = PAIRS[cells[i]!.text]!;
				const match = this.matchBracket(doc, i, open, close, cells[i]!.text === open ? 1 : -1);
				return match === undefined ? null : { to: match, inclusive: true };
			}
			case "f":
			case "F":
			case "t":
			case "T":
				this.lastFind = { name, arg: command.arg! };
				return this.find(doc, start, name, command.arg!, n, false);
			case ";":
			case ",": {
				if (!this.lastFind) return null;
				const last = this.lastFind.name;
				const flipped = last === last.toLowerCase() ? last.toUpperCase() : last.toLowerCase();
				return this.find(doc, start, name === ";" ? last : flipped, this.lastFind.arg, n, true);
			}
		}
		return null;
	}

	private find(doc: Doc, start: number, name: string, char: string, n: number, repeat: boolean): Target | null {
		const line = doc.cells[start]!.line;
		const step = name === "f" || name === "t" ? 1 : -1;
		const till = name === "t" || name === "T";
		let i = start;
		// Repeating t/T must get past the character it already stopped at
		if (till && repeat && doc.cells[i + step]?.text === char) i += step;
		for (let k = 0; k < n; k++) {
			i += step;
			while (i >= doc.starts[line]! && i < doc.ends[line]! && doc.cells[i]!.text !== char) i += step;
			if (i < doc.starts[line]! || i >= doc.ends[line]!) return null;
		}
		return { to: till ? i - step : i, inclusive: step === 1 };
	}

	/** Finds the bracket that balances the one at `from` (or encloses it). */
	private matchBracket(doc: Doc, from: number, open: string, close: string, step: 1 | -1): number | undefined {
		let depth = 1;
		for (let i = from + step; i >= 0 && i < doc.cells.length; i += step) {
			const text = doc.cells[i]!.text;
			if (text === (step === 1 ? open : close)) depth++;
			else if (text === (step === 1 ? close : open) && --depth === 0) return i;
		}
		return undefined;
	}

	/** j/k over wrapped rows, remembering the column. Returns false at the edge. */
	private moveRows(delta: number): boolean {
		const layout = this.getVisualLayout(this.lastWidth);
		const current = this.findCurrentVisualLine(layout);
		const target = Math.max(0, Math.min(current + delta, layout.rows.length - 1));
		if (target === current) return false;

		const from = layout.rows[current];
		this.goalColumn ??= visibleWidth(from.text.slice(0, this.state.cursorCol - from.startCol));
		const row = layout.rows[target];
		const doc = this.doc();
		let index = this.indexAt(doc, row.logicalLine, row.startCol);
		let width = visibleWidth(doc.cells[index]!.text);
		while (
			index + 1 < doc.ends[row.logicalLine]! &&
			doc.cells[index + 1]!.col < row.startCol + row.length &&
			width <= this.goalColumn!
		) {
			index++;
			width += visibleWidth(doc.cells[index]!.text);
		}
		this.moveTo(doc, index);
		return true;
	}

	private moveCursorBy(command: Command): void {
		const { name, count } = command;
		if (name === "j" || name === "k") {
			const moved = this.moveRows((name === "j" ? 1 : -1) * (count ?? 1));
			if (!moved && count === undefined && this.mode === "normal") this.browseHistory(name);
			return;
		}
		const doc = this.doc();
		const target = this.motion(doc, this.cursorIndex(doc), command);
		if (!target) return;
		this.moveTo(doc, target.to);
		if (name === "$") this.goalColumn = Number.POSITIVE_INFINITY;
	}

	/** Like pi's up/down keys: k first goes to the line start, then to older prompts. */
	private browseHistory(key: "j" | "k"): void {
		const browsing = this.historyIndex > -1;
		if (key === "j") {
			if (browsing) this.navigateHistory(1);
		} else if (browsing || this.state.cursorCol === 0) {
			this.navigateHistory(-1);
		} else {
			this.setCursorCol(0);
		}
		this.goalColumn = undefined;
	}

	// -------------------------------------------------------- text objects

	private textObject(doc: Doc, at: number, name: string, count = 1): Range | null {
		const { cells, starts, ends } = doc;
		const around = name[0] === "a";
		const object = name[1]!;
		const line = cells[at]!.line;
		const lineStart = starts[line]!;
		const lineEnd = ends[line]!;

		if (object === "w" || object === "W") {
			if (lineStart === lineEnd) return null;
			const kind = (i: number) => (object === "W" && cells[i]!.kind > 0 ? 1 : cells[i]!.kind);
			const runEnd = (start: number) => {
				const end = ends[cells[start]!.line]!;
				let i = start + 1; // An empty line counts as one whitespace run.
				while (i < end && kind(i) === kind(start)) i++;
				return i;
			};
			let from = at;
			while (from > lineStart && kind(from - 1) === kind(at)) from--;
			let to = from;
			// iw counts whitespace runs separately; aw pairs a word with adjacent blanks.
			for (let n = 0; n < count; n++) {
				if (cells[to]?.text === "\n") to++;
				if (to >= cells.length - 1) return null;
				const leadingSpace = kind(to) === 0;
				to = runEnd(to);
				if (around && cells[to]!.text !== "\n" && (leadingSpace || kind(to) === 0)) to = runEnd(to);
			}
			if (around && kind(to - 1) !== 0) {
				let before = from;
				while (before > lineStart && kind(before - 1) === 0) before--;
				if (before > lineStart) from = before; // Don't consume indentation.
			}
			return { from, to };
		}

		if (object === "p") {
			const blank = (row: number) => this.firstNonBlank(doc, row) === ends[row];
			const last = starts.length - 1;
			let first = line;
			const onBlank = blank(line);
			while (first > 0 && blank(first - 1) === onBlank) first--;
			const runEnd = (row: number) => {
				const isBlank = blank(row);
				while (row < last && blank(row + 1) === isBlank) row++;
				return row;
			};
			let end = line - 1;
			for (let n = 0; n < count; n++) {
				if (end === last) return null;
				end = runEnd(end + 1);
				if (!around) continue;
				if (end < last) end = runEnd(end + 1);
				else while (first > 0 && blank(first - 1) !== onBlank) first--;
			}
			return { from: starts[first]!, to: ends[end]! + 1, linewise: true };
		}

		const pair = PAIRS[object];
		if (pair) {
			const [open, close] = pair;
			let from = cells[at]!.text === open ? at : this.matchBracket(doc, at, open, close, -1);
			for (let n = 1; n < count && from !== undefined; n++) {
				from = this.matchBracket(doc, from, open, close, -1);
			}
			if (from === undefined) return null;
			const to = this.matchBracket(doc, from, open, close, 1);
			if (to === undefined) return null;
			if (around) return { from, to: to + 1 };
			// Brackets on their own lines: the lines between them
			const first = cells[from]!.line + 1;
			const last = cells[to]!.line - 1;
			if (cells[from + 1]!.text === "\n" && first <= last && this.firstNonBlank(doc, last + 1) === to) {
				return { from: starts[first]!, to: ends[last]! + 1, linewise: true };
			}
			return { from: from + 1, to };
		}

		const quotes: number[] = [];
		for (let i = lineStart; i < lineEnd; i++) {
			if (cells[i]!.text === "\\") i++;
			else if (cells[i]!.text === object) quotes.push(i);
		}
		for (let q = 0; q + 1 < quotes.length; q += 2) {
			let from = quotes[q]!;
			let to = quotes[q + 1]!;
			if (to < at) continue;
			// A count on i" includes the quotes, but not surrounding whitespace.
			if (!around) return count === 1 ? { from: from + 1, to } : { from, to: to + 1 };
			to++;
			if (to < lineEnd && cells[to]!.kind === 0) while (to < lineEnd && cells[to]!.kind === 0) to++;
			else while (from > lineStart && cells[from - 1]!.kind === 0) from--;
			return { from, to };
		}
		return null;
	}

	// ----------------------------------------------------------- operators

	private linesRange(doc: Doc, a: number, b: number): Range {
		return { from: doc.starts[Math.min(a, b)]!, to: doc.ends[Math.max(a, b)]! + 1, linewise: true };
	}

	private operatorRange(doc: Doc, at: number, command: Command): Range | null {
		const { name, count, extent } = command;
		const { cells, starts, ends } = doc;
		const line = cells[at]!.line;
		if (extent) {
			const last = Math.min(line + extent.lines, starts.length) - 1;
			if (extent.linewise) return this.linesRange(doc, line, last);
			if (line + extent.lines > starts.length) return { from: at, to: ends[last]! };
			const base = extent.lines === 1 ? at : starts[last]!;
			return { from: at, to: Math.min(base + extent.width, ends[last]!) };
		}
		if (name === "line") {
			const last = line + (count ?? 1) - 1;
			return this.linesRange(doc, line, Math.min(last, starts.length - 1));
		}
		if (name.length === 2 && (name[0] === "i" || name[0] === "a")) return this.textObject(doc, at, name, count);

		const target = this.motion(doc, at, command);
		if (!target) return null;
		if (target.linewise) return this.linesRange(doc, line, cells[target.to]!.line);
		const from = Math.min(at, target.to);
		let to = Math.max(at, target.to);
		if (target.inclusive) return { from, to: to + 1 };
		// An exclusive motion ending at a line start stops at the end of the line
		// before, and covers whole lines if it also began at a line start
		const first = cells[from]!.line;
		const last = cells[to]!.line;
		if (last > first && to === starts[last]) {
			if (from <= this.firstNonBlank(doc, first) && (name === "{" || name === "}")) {
				return this.linesRange(doc, first, last - 1);
			}
			to = ends[last - 1]!;
		}
		return { from, to };
	}

	private operate(op: string, doc: Doc, range: Range, command: Command): void {
		const { from, linewise } = range;
		const to = Math.min(range.to, linewise ? doc.cells.length : doc.cells.length - 1);
		const first = doc.cells[from]!.line;
		const last = linewise ? doc.cells[to - 1]!.line : first;

		if (op === "y" || op === "d" || op === "c") {
			// Nothing selected, such as x on an empty line
			if (to > from) {
				const raw = this.textOf(doc, from, linewise ? to - 1 : to);
				this.register = { raw, expanded: this.expandPasteMarkers(raw), linewise: !!linewise };
			}
		}

		switch (op) {
			case "y":
				if (!linewise) this.moveTo(doc, from);
				else if (first < this.state.cursorLine) this.moveTo(doc, this.indexAt(doc, first, this.state.cursorCol));
				return;
			case "d":
				if (linewise) {
					const lines = [...this.state.lines];
					lines.splice(first, last - first + 1);
					this.setLines(lines, first, 0);
					this.moveTo(this.doc(), this.firstNonBlank(this.doc(), this.state.cursorLine));
				} else if (to > from) {
					this.replace(doc, from, to, "");
				}
				return;
			case "c":
				if (to > from) this.replace(doc, from, linewise ? to - 1 : to, "");
				else this.moveTo(doc, from);
				this.enterInsert(command);
				return;
			case ">":
			case "<": {
				const endLine = linewise ? last : doc.cells[Math.max(from, to - 1)]!.line;
				const lines = this.state.lines.map((text: string, row: number) => {
					if (row < first || row > endLine) return text;
					if (op === ">") return text ? INDENT + text : text;
					return text.replace(new RegExp(`^ {1,${INDENT.length}}`), "");
				});
				this.setLines(lines, first, 0);
				this.moveTo(this.doc(), this.firstNonBlank(this.doc(), first));
				return;
			}
			default: {
				const end = linewise ? to - 1 : to;
				const changed = doc.cells.slice(from, end).map((c) => (c.kind === 3 ? c.text : changeCase(op, c.text)));
				this.replace(doc, from, end, changed.join(""));
			}
		}
	}

	// ------------------------------------------------------------ commands

	private runNormal(command: Command): void {
		const { name, op } = command;
		const count = command.count ?? 1;
		const doc = this.doc();
		const at = this.cursorIndex(doc);
		const line = this.state.cursorLine;

		if (op || command.extent) {
			const range = this.operatorRange(doc, at, command);
			if (range) this.applyRange(doc, range, command);
			return;
		}
		if (MOTIONS.has(name) || CHAR_MOTIONS.has(name)) {
			this.moveCursorBy(command);
			return;
		}

		switch (name) {
			case "i":
				this.enterInsert(command);
				return;
			case "a":
				if (at < doc.ends[line]!) this.moveTo(doc, at + 1);
				this.enterInsert(command);
				return;
			case "I":
				this.moveTo(doc, this.firstNonBlank(doc, line));
				this.enterInsert(command);
				return;
			case "A":
				this.moveTo(doc, doc.ends[line]!);
				this.enterInsert(command);
				return;
			case "o":
			case "O": {
				const row = name === "o" ? line + 1 : line;
				const lines = [...this.state.lines];
				lines.splice(row, 0, "");
				this.setLines(lines, row, 0);
				this.enterInsert(command);
				return;
			}
			case "v":
			case "V":
				this.anchor = { line, col: this.state.cursorCol };
				this.mode = name === "v" ? "visual" : "vline";
				return;
			case "u":
				this.timeTravel(this.undoList, this.redoList, count);
				this.commandStart = this.snapshot(); // undoing is not itself a change
				return;
			case ".":
				this.repeatChange(command.count);
				return;
			case "p":
			case "P":
				this.put(name === "p", count);
				break;
			case "J":
				this.join(line, line + Math.max(count, 2) - 1);
				break;
			case "r":
				if (at + count > doc.ends[line]!) return;
				this.replace(doc, at, at + count, command.arg!.repeat(count));
				this.setCursorCol(this.state.cursorCol + command.arg!.length * (count - 1));
				break;
			case "~": {
				const end = Math.min(at + count, doc.ends[line]!);
				if (end === at) return;
				this.operate("g~", doc, { from: at, to: end }, command);
				this.moveTo(this.doc(), end);
				break;
			}
		}
		if (!NOT_REPEATABLE.has(name)) this.lastChange = { command, inserted: "" };
	}

	private repeatChange(count: number | undefined): void {
		const change = this.lastChange;
		if (!change) return;
		const command = count === undefined ? change.command : { ...change.command, count };
		this.runNormal(command);
		if (this.mode === "insert") {
			if (change.inserted) this.insertRaw(change.inserted);
			this.leaveInsert();
		}
	}

	private registerText(): string {
		// Collapsed pastes are only valid while pi still holds their content
		const { raw, expanded } = this.register;
		return this.expandPasteMarkers(raw) === expanded ? raw : expanded;
	}

	private put(after: boolean, count: number): void {
		const text = this.registerText();
		if (!text && !this.register.linewise) return;
		const line = this.state.cursorLine;
		if (this.register.linewise) {
			const row = after ? line + 1 : line;
			const lines = [...this.state.lines];
			lines.splice(row, 0, ...Array.from({ length: count }, () => text.split("\n")).flat());
			this.setLines(lines, row, 0);
			this.moveTo(this.doc(), this.firstNonBlank(this.doc(), row));
			return;
		}
		const doc = this.doc();
		const at = this.cursorIndex(doc);
		const index = after && at < doc.ends[line]! ? at + 1 : at;
		const start = doc.cells[index]!;
		const added = text.repeat(count);
		this.replace(doc, index, index, added);
		if (!added.includes("\n")) {
			const updated = this.doc();
			this.moveTo(updated, this.indexAt(updated, start.line, start.col + added.length) - 1);
		}
	}

	private join(first: number, last: number): void {
		const lines: string[] = [...this.state.lines];
		const end = Math.min(last, lines.length - 1);
		if (end <= first) return;
		let joined = lines[first]!;
		let col = joined.length;
		for (const next of lines.slice(first + 1, end + 1)) {
			const text = next.trimStart();
			col = joined.length;
			const space = text && joined && !/\s$/.test(joined) && !text.startsWith(")") ? " " : "";
			joined += space + text;
		}
		lines.splice(first, end - first + 1, joined);
		this.setLines(lines, first, col);
	}

	// --------------------------------------------------------- visual mode

	private selection(doc: Doc): Range {
		const anchor = this.indexAt(doc, this.anchor.line, this.anchor.col);
		const cursor = this.cursorIndex(doc);
		if (this.mode === "vline") return this.linesRange(doc, doc.cells[anchor]!.line, doc.cells[cursor]!.line);
		return { from: Math.min(anchor, cursor), to: Math.max(anchor, cursor) + 1 };
	}

	private runVisual(command: Command): void {
		const { name } = command;
		const doc = this.doc();

		if (name === "v" || name === "V") {
			const mode = name === "v" ? "visual" : "vline";
			this.mode = this.mode === mode ? "normal" : mode;
			return;
		}
		if (name === "o") {
			const { line, col } = this.anchor;
			this.anchor = { line: this.state.cursorLine, col: this.state.cursorCol };
			this.state.cursorLine = line;
			this.setCursorCol(col);
			return;
		}
		if (MOTIONS.has(name) || CHAR_MOTIONS.has(name)) {
			this.moveCursorBy(command);
			return;
		}
		if (name.length === 2 && (name[0] === "i" || name[0] === "a")) {
			const range = this.textObject(doc, this.cursorIndex(doc), name, command.count);
			if (!range || range.to <= range.from) return;
			const start = doc.cells[range.from]!;
			this.anchor = { line: start.line, col: start.col };
			this.mode = range.linewise ? "vline" : "visual";
			this.moveTo(doc, range.to - 1);
			return;
		}

		let range = this.selection(doc);
		if ("XDSCRY".includes(name)) {
			range = this.linesRange(doc, doc.cells[range.from]!.line, doc.cells[range.to - 1]!.line);
		}
		const firstLine = doc.cells[range.from]!.line;
		const lastLine = doc.cells[range.to - 1]!.line;
		const extent = {
			linewise: !!range.linewise,
			lines: lastLine - firstLine + 1,
			// Multi-line selections end at a column, not a fixed distance from the start.
			width: range.to - (firstLine === lastLine ? range.from : doc.starts[lastLine]!),
		};
		const ops: Record<string, string> = {
			d: "d",
			x: "d",
			X: "d",
			D: "d",
			c: "c",
			s: "c",
			S: "c",
			C: "c",
			R: "c",
			y: "y",
			Y: "y",
			">": ">",
			"<": "<",
			"~": "g~",
			u: "gu",
			U: "gU",
			gu: "gu",
			gU: "gU",
			"g~": "g~",
		};
		this.applyRange(doc, range, { ...command, op: ops[name], extent });
	}

	/** Apply the same edit for a fresh selection and for its dot-repeat. */
	private applyRange(doc: Doc, range: Range, command: Command): void {
		const { name, op } = command;
		// An empty line is valid register content; a never-filled register isn't.
		if ((name === "p" || name === "P") && !this.register.raw && !this.register.linewise) return;
		this.mode = "normal";
		if (op) {
			this.operate(op, doc, range, command);
		} else if (name === "J") {
			const first = doc.cells[range.from]!.line;
			this.join(first, first + Math.max(2, command.extent!.lines) - 1);
		} else if (name === "r") {
			const replaced = doc.cells.slice(range.from, range.to).map((c) => (c.text === "\n" ? "\n" : command.arg!));
			if (range.to === doc.cells.length) replaced.pop(); // virtual final newline
			this.replace(doc, range.from, range.to, replaced.join(""));
		} else if (name === "p" || name === "P") {
			this.putOverSelection(doc, range, command);
		}
		if (op !== "y" && this.isMode("normal")) this.lastChange = { command, inserted: "" };
	}

	private putOverSelection(doc: Doc, range: Range, command: Command): void {
		const linewise = this.register.linewise;
		const text = Array(command.count ?? 1).fill(this.registerText()).join(linewise ? "\n" : "");
		const end = range.linewise ? range.to - 1 : range.to;
		const removed = this.textOf(doc, range.from, end);
		const breaks = linewise && !range.linewise ? "\n" : "";
		this.replace(doc, range.from, end, breaks + text + breaks);
		if (breaks) {
			this.state.cursorLine++;
			this.setCursorCol(0);
		} else if (!text.includes("\n") && text) {
			this.setCursorCol(this.state.cursorCol + text.length);
			const updated = this.doc();
			this.moveTo(updated, this.cursorIndex(updated) - 1);
		}
		if (command.name === "p") {
			this.register = { raw: removed, expanded: this.expandPasteMarkers(removed), linewise: !!range.linewise };
		}
	}

	// ----------------------------------------------------------- rendering

	render(width: number): string[] {
		this.clampCursor();
		return super.render(width);
	}

	renderBottomBorder(width: number, hiddenLineCount: number): string {
		const names: Record<Mode, string> = {
			insert: "INSERT",
			normal: "NORMAL",
			visual: "VISUAL",
			vline: "V-LINE",
		};
		const keys = this.keys.length > 0 ? `${this.keys.join("")} ` : "";
		const label = ` ${keys}${names[this.mode]} `;
		const border: string = super.renderBottomBorder(width, hiddenLineCount);
		const labelWidth = visibleWidth(label);
		if (width < labelWidth + 4) return border;
		return truncateToWidth(border, width - labelWidth - 2, "") + this.borderColor(`${label}──`);
	}

	/** Highlights the selection; the cursor cell is drawn by the base editor. */
	layoutRows(layout: any, start: number, end: number, cursorRow: number): any[] {
		const rows: any[] = super.layoutRows(layout, start, end, cursorRow);
		if (this.mode !== "visual" && this.mode !== "vline") return rows;

		const doc = this.doc();
		const range = this.selection(doc);
		const cursor = this.cursorIndex(doc);
		const paint = (text: string) => (text ? this.highlight(text) : "");
		return rows.map((row, offset) => {
			const { logicalLine, startCol, length } = layout.rows[start + offset];
			const first = doc.cells[range.from]!;
			const last = doc.cells[range.to - 1]!;
			if (logicalLine < first.line || logicalLine > last.line) return row;
			const rowEnd = startCol + length;
			const from = (logicalLine === first.line ? Math.max(first.col, startCol) : startCol) - startCol;
			const selectedTo = logicalLine === last.line ? Math.min(last.col + last.text.length, rowEnd) : rowEnd;
			const to = selectedTo - startCol;
			if (!row.hasCursor) {
				if (row.text === "") return { ...row, text: this.highlight(" ") };
				if (to <= from) return row;
				return { ...row, text: row.text.slice(0, from) + paint(row.text.slice(from, to)) + row.text.slice(to) };
			}
			const under = doc.cells[cursor]!;
			if (under.text === "\n") return row;
			const pos = row.cursorPos;
			const afterCursor = pos + under.text.length;
			const before = row.text.slice(0, Math.min(from, pos)) + paint(row.text.slice(from, pos));
			const after =
				paint(row.text.slice(afterCursor, Math.max(to, afterCursor))) + row.text.slice(Math.max(to, afterCursor));
			return { ...row, text: before + row.text.slice(pos, afterCursor) + after, cursorPos: before.length };
		});
	}
}

export default function (pi: ExtensionAPI) {
	let enabled = true;

	const install = (ctx: ExtensionContext) => {
		if (!VimEditor.isSupported()) {
			ctx.ui.notify("vim: this pi version's editor is not supported; using the default editor", "warning");
			return;
		}
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = new VimEditor(tui, theme, keybindings, { embedWorkingStatus: true });
			editor.highlight = (text) => ctx.ui.theme.bg("selectedBg", text);
			return editor as unknown as CustomEditor;
		});
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui" && enabled) install(ctx);
	});

	pi.registerCommand("vim", {
		description: "Toggle vim editing in the prompt",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") return;
			enabled = !enabled;
			if (enabled) install(ctx);
			else ctx.ui.setEditorComponent(undefined);
			ctx.ui.notify(`Vim mode ${enabled ? "on" : "off"}`, "info");
		},
	});
}
