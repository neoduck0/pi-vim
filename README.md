# pi-vim

Vim-style editing for the [Pi coding agent](https://pi.dev/) prompt. Start typing in Insert mode, press `Esc` to edit the prompt in Normal mode, and press `Enter` to send it. The bottom border shows the current mode and any pending command.

## Install

```sh
pi install git:github.com/neoduck0/pi-vim
```

Run `/reload` in an open Pi session. The extension is enabled by default in the interactive terminal. Use `/vim` to switch between Vim editing and Pi's default editor for the session.

If you previously copied `vim.ts` into `~/.pi/agent/extensions/`, move that copy out of the extensions directory before installing the package. Use only one installation method at a time.

## Editing a prompt

For example, type `review the last two commits` and press `Esc`. Type `0w`, then `d2aw` to get `review two commits`. Press `u` to undo, or `A` to continue typing at the end.

| Action | Keys |
| --- | --- |
| Enter Insert mode | `i` `a` `I` `A` `o` `O` |
| Select characters or lines | `v` `V` · `o` swaps selection ends |
| Move | `h` `j` `k` `l` or arrow keys |
| Move by word | `w` `b` `e` `ge` `W` `B` `E` `gE` |
| Move within a line | `0` `^` `_` `g_` `$` |
| Move between lines, paragraphs, or brackets | `gg` `G` `{` `}` `%` |
| Find a character | `f` `F` `t` `T` · repeat with `;` or `,` |
| Delete, change, yank | `d` `c` `y` with a motion or text object · `dd` `cc` `yy` for lines |
| Indent or change case | `>` `<` `gu` `gU` `g~` |
| Edit characters and lines | `x` `X` `s` `S` `D` `C` `Y` `r` `~` `J` |
| Put from the editor register | `p` `P` |
| Undo, redo, repeat a change | `u` `Ctrl+r` `.` |

Text objects use `i` (inside) or `a` (around) with words (`w`, `W`), paragraphs (`p`), quotes, backticks, parentheses, braces, square brackets, or angle brackets. Try `ci"` to change the contents of a quoted string, `di(` to delete inside parentheses, or `2dd` to delete two lines.

### Pi-specific behavior

- `j` and `k` move by wrapped screen rows. At the top, `k` moves to the start of the line before browsing older prompts. At the bottom, `j` moves toward newer prompts while browsing history.
- `Esc` cancels a pending command or exits Insert or Visual mode. In idle Normal mode it passes through to Pi, so you can interrupt the agent.
- Terminal paste and `p` are different. In Normal mode a bracketed terminal paste inserts after the cursor. `p` and `P` use the extension's own register, not the system clipboard.
- This is a subset of Vim, not an embedded Vim process. It does not require Vim or Neovim. It uses Pi editor internals and checks for the required methods at startup. Tested with Pi 1.11.0.

## Development

Try the checkout for one session, without loading other extensions:

```sh
pi -ne -e ./src/vim.ts
```

To install from a local checkout instead, run `pi install .` in the repository root. Pi loads the TypeScript source directly; no build is required. After editing `src/vim.ts`, run `/reload`.

For type checking and tests, use Node.js 24 and npm:

```sh
npm ci
npm run check
npm test
```

The tests run against Pi's editor with a minimal terminal stub. They don't need a model, API key, or interactive session.

## Uninstall

```sh
pi remove git:github.com/neoduck0/pi-vim
```

For a local checkout, use `pi remove .` from its root instead. Run `/reload` to apply the change.

## License

[MIT](LICENSE).
