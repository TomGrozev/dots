---
models: "**/deepseek-*"
at: specialized_tools
---
Policy blocks these bash commands, so each attempt wastes a turn. Make the tool call first:

- Search file contents: `grep` tool, never `grep` or `rg` in bash.
- Read a file or part of one: `read` tool with a line range, never `cat`, `head`, `tail` or `less` in bash.
- Find files by name: `glob` tool, never `find` in bash.
- Create a file: `write` tool, never `echo` with a redirect. Change a file: `edit` tool, never `sed -i`.
