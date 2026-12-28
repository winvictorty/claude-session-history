# session-history

A Claude Code plugin that keeps your project's past conversations one click away. It opens a docked pane beside the chat that lists every conversation saved for the current project. Click one and the terminal switches to it, using the same mechanism as `/resume`, without quitting or restarting Claude Code.

在 Claude Code 终端里开一个常驻侧栏，列出当前项目保存过的历史对话，点一条就切换过去，不需要退出或重启。

## What you get

- A pane titled "历史对话" with one line per saved conversation of the current project.
- The running conversation is pinned to the top and highlighted; the rest are ordered by last change.
- Titles come from `/rename`, then Claude's automatic title, then the first prompt.
- The list refreshes after every turn and every 20 seconds while the pane is open, and has a refresh button.
- Search every project's conversation titles from the box at the top: press Enter to search, clear it to return to this project's list. A result from another project opens in a new terminal window (`cd` to its directory and `claude --resume`), because the engine only swaps conversations within the current project.
- Delete a conversation with the `×` at the end of its row. It moves to a recycle bin (`~/.claude/session-history-trash/`) together with its sidecar files; the running conversation cannot be deleted. The bin lists every project's deletions, with restore and permanent delete.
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

- Terminal only. The pane is docked by Claude Code beside the conversation, which in the fullscreen layout is the right side; a plugin cannot choose the side.
- It reads transcripts under `~/.claude/projects/<project>/` and never writes to them or sends them anywhere.
- Switching is refused while a turn is running or a dialog is open; the pane tells you why.

## License

MIT
