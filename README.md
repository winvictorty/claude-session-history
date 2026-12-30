# session-history

A Claude Code plugin that keeps your project's past conversations one click away. It opens a docked pane beside the chat that lists every conversation saved for the current project. Click one and the terminal switches to it, using the same mechanism as `/resume`, without quitting or restarting Claude Code.

在 Claude Code 终端里开一个常驻侧栏，列出当前项目保存过的历史对话，点一条就切换过去，不需要退出或重启。

## What you get

- A pane titled "历史对话" with one line per saved conversation of the current project.
- The running conversation is pinned to the top and highlighted; the rest are ordered by last change.
- Titles come from `/rename`, then Claude's automatic title, then the first prompt.
- The list refreshes after every turn and every 20 seconds while the pane is open, and has a refresh button.
- Delete a conversation with the `×` at the end of its row. It moves to a recycle bin (`~/.claude/session-history-trash/`) together with its sidecar files; the running conversation cannot be deleted. The bin lists every project's deletions, with restore and permanent delete.
- Delete several at once: tick the checkbox at the start of each row (or "全选"), then "删除所选(N)". The running conversation is skipped automatically.
- A failed switch shows its reason in the pane and writes it to the transcript.
- The model in use is kept across a switch: the engine restores the model a resumed conversation ran with, and the pane switches it back afterwards.

## Install

```
/plugin install session-history --marketplace winvictorty/claude-session-history
```

Type it at the prompt of a Claude Code 2.1.275 or later session, answer `y` to add the marketplace, then pick a scope. Restart the session if the pane does not appear.

## Use

The pane opens by itself when a session starts. If it does not appear (for example the terminal is narrower than the dock threshold), run `/session-history`.

## Notes

- Terminal only. The pane is docked by Claude Code beside the conversation, which in the fullscreen layout is the right side; a plugin cannot choose the side. On other surfaces (desktop, VS Code) or in hosted/remote sessions there is no local transcript to switch into, so the pane lists nothing and shows the reason instead of offering a broken switch.
- It reads transcripts under `~/.claude/projects/<project>/` and never modifies their contents or sends them anywhere. Deleting a conversation only moves its files to the recycle bin.
- Switching is refused while a turn is running or a dialog is open; the pane tells you why.

## Develop

```sh
claude plugin test .        # runs hooks/*.test.ts
claude plugin validate .    # type-checks and reports engine refusals
tsc -p .                    # after the mod has loaded once (.claude-plugin/types/ is generated)
```

CI (`.github/workflows/ci.yml`) runs the tests and validation on every push and pull request.

## License

MIT
