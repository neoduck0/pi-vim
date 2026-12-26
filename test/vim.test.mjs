import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import activate, { VimEditor } from "../src/vim.ts";

const ESC = "\x1b";
const REDO = "\x12";
const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} };
const theme = { borderColor: (text) => text };

function keys(editor, sequence) {
	for (const key of sequence) {
		editor.handleInput(key);
		editor.render(80);
	}
}

// Start in normal mode on the final character, just as after typing a prompt.
function normal(text, sequence = "") {
	const editor = new VimEditor(tui, theme, getKeybindings());
	editor.setText(text);
	keys(editor, ESC + sequence);
	return editor;
}

test("installs in the TUI and /vim toggles the custom editor", async () => {
	assert.equal(VimEditor.isSupported(), true);
	const events = new Map();
	const commands = new Map();
	activate({
		on: (name, handler) => events.set(name, handler),
		registerCommand: (name, command) => commands.set(name, command),
	});
	let factory;
	const ctx = { mode: "tui", ui: { setEditorComponent: (fn) => { factory = fn; }, notify() {} } };
	const start = events.get("session_start");
	const toggle = commands.get("vim").handler;
	start({}, { ...ctx, mode: "rpc" });
	assert.equal(factory, undefined);
	start({}, ctx);
	const editor = factory(tui, theme, getKeybindings());
	assert.equal(editor.mode, "insert");
	assert.match(editor.render(80).at(-1), /INSERT/);
	await toggle("", ctx);
	assert.equal(factory, undefined);
	await toggle("", ctx);
	assert.equal(typeof factory, "function");
});

for (const [text, sequence, expected] of [
	["one two three", "0d2aw", "three"],
	["one two three", "02daw", "three"],
	["one two three", "0d3iw", " three"],
	["one two three", "0v2awd", "three"],
	["one two three four five", "02d2aw", "five"],
	["a\n\nb\n\nc", "ggd2ap", "c"],
	["foo (a(b)c)", "0fbd2i(", "foo ()"],
	["one two three", `0cwfour${ESC}w.`, "four four three"],
	["hello world", "0xvrZl.", "ZZlo world"],
	["abc\ndef\nghi\njkl", "ggVJj.", "abc def\nghi jkl"],
	["a bb cc dd", "0ylwvlpw.", "a a bb dd"],
	["a bb cc dd", "0ylwvlPw.", "a a a dd"],
	["hello world", "0vep", "hello world"],
	["hello world", "0veP", "hello world"],
	["abc", "0yl$p", "abca"],
	["foo 👨‍👩‍👧‍👦!", "0wx", "foo !"],
]) {
	test(`edit ${JSON.stringify(sequence)} on ${JSON.stringify(text)}`, () => {
		assert.equal(normal(text, sequence).getText(), expected);
	});
}

test("arrow keys complete counts and operators without acting as literal replacements", () => {
	const right = "\x1b[C";
	const editor = normal("abcdef", "0d2");
	editor.handleInput(right);
	assert.equal(editor.getText(), "cdef");
	keys(editor, "r");
	editor.handleInput(right);
	assert.equal(editor.getText(), "cdef");
});

for (const sequence of ["gg$djj", "gg4ljdkj", "gg4ljd$j", "gg$d$j"]) {
	test(`${sequence} uses the column after the edit`, () => {
		const editor = normal("abcdef\nghijkl\nmnopqr\nstuvwxyz", sequence.slice(0, -1));
		const { line, col } = editor.getCursor();
		keys(editor, "j");
		assert.deepEqual(editor.getCursor(), { line: line + 1, col });
	});
}

test("plain vertical motion remembers the desired column across short lines", () => {
	assert.equal(normal("abcdef\nx\n1234567", "gg4ljj").getCursor().col, 4);
});

for (const split of [false, true]) {
	test(`bracketed paste ${split ? "in chunks" : "in one event"} appends after the cursor`, () => {
		for (const [text, motion, expected] of [
			["hello", "$", "helloXX"],
			["hello", "0", "hXXello"],
			["a🙂b", "0l", "a🙂XXb"],
			["abc\n\ndef", "ggj", "abc\nXX\ndef"],
		]) {
			const editor = normal(text, motion);
			const before = editor.getCursor();
			const chunks = ["\x1b[200~", "XX", "\x1b[201~"];
			for (const input of split ? chunks : [chunks.join("")]) editor.handleInput(input);
			assert.equal(editor.getText(), expected);
			assert.equal(editor.getCursor().col, expected.split("\n")[before.line].indexOf("XX") + 1);
			keys(editor, "u");
			assert.equal(editor.getText(), text);
			assert.deepEqual(editor.getCursor(), before);
			keys(editor, REDO);
			assert.equal(editor.getText(), expected);
		}
	});
}

test("insert-mode paste stays before the current cell", () => {
	const editor = normal("abc", "0i");
	editor.handleInput("\x1b[200~XX\x1b[201~");
	assert.equal(editor.getText(), "XXabc");
});

test("large pastes remain intact through undo and redo", () => {
	const editor = normal("abc", "0");
	const payload = "line\n".repeat(300);
	editor.handleInput(`\x1b[200~${payload}\x1b[201~`);
	editor.handleInput("\x1b[200~!\x1b[201~");
	assert.equal(editor.getExpandedText(), `a${payload}!bc`);
	keys(editor, "uu");
	assert.equal(editor.getText(), "abc");
	keys(editor, REDO + REDO);
	assert.equal(editor.getExpandedText(), `a${payload}!bc`);
});

test("setText keeps typing before and after an external replacement in undo order", () => {
	const editor = normal("one", "A two");
	editor.setText("one two three");
	keys(editor, ` four${ESC}`);
	const history = ["", "one", "one two", "one two three", "one two three four"];
	for (const expected of history.slice(0, -1).reverse()) {
		keys(editor, "u");
		assert.equal(editor.getText(), expected);
	}
	for (const expected of history.slice(1)) {
		keys(editor, REDO);
		assert.equal(editor.getText(), expected);
	}
});
