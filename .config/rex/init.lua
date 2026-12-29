-- Same keys as the Zellij config: Alt+hjkl moves between panes and
-- Alt+Shift+h/l between tabs. Rex has no focus-or-tab action, so h/l stop at
-- the window edge instead of crossing into the next tab.
rex.bind("alt+h", "pane.focus.left")
rex.bind("alt+j", "pane.focus.down")
rex.bind("alt+k", "pane.focus.up")
rex.bind("alt+l", "pane.focus.right")
rex.bind("alt+shift+h", "client.tab.previous")
rex.bind("alt+shift+l", "client.tab.next")

-- Rex's own session picker, also on its default Cmd+K.
rex.bind("alt+t", "session.switch")

-- Rex ships no rule for omp. The wrapper starts omp with --resume-prefix so
-- omp reports `$HOME/.local/bin/omp <real omp> --restore <session file>
-- [launch flags]`. The first word is the exact launcher path, not the bare
-- name: Rex matches a bare name by program name and trusts any executable
-- called omp, while an absolute path rule trusts only the path that leads to
-- the running wrapper (the wrapper reports the link only when it resolves to
-- itself). The second element is the real binary the wrapper strips before
-- launching it under the sandbox. A direct launch (OMP_NO_SANDBOX, omp update
-- or the bare binary) reports `<real omp> --restore ...`, which has no second
-- path and is not trusted.
--
-- Rex runs Lua 5.1 with the full standard library, so os.getenv is available.
-- If HOME is missing, leave the rule unset: no rule trusts omp reports, which
-- fails closed.
local home = os.getenv("HOME")
if home and home ~= "" then
  rex.set("resume.trust.omp", {
    command = {
      home .. "/.local/bin/omp",
      rex.match.under("/"),
      "--restore",
      rex.match.under("~/.omp/agent/sessions"),
    },
    -- Restore only when the program was running under the home directory
    -- (including worktrees under ~/.omp/wt). Anything outside home is refused
    -- with dir_not_allowed. This does not narrow which directories inside
    -- home a forged report can choose.
    dir = "~",
    -- A rule with flags refuses a launch carrying any flag it doesn't list.
    -- The wrapper adds --config and --resume-prefix to the real command line;
    -- list both so they are dropped instead of refusing every launch, and
    -- never bring approval or directory overrides back on restore.
    flags = {
      ["--model"] = { "keep", values = 1 },
      ["--thinking"] = { "keep", values = 1 },
      ["--preset"] = { "keep", values = 1 },
      ["--profile"] = { "keep", values = 1 },
      ["--add-dir"] = { "keep", values = "many" },
      ["--config"] = { "drop", values = 1 },
      ["--resume-prefix"] = { "drop", values = 1 },
      ["--approval-mode"] = { "drop", values = 1 },
      ["--cwd"] = { "drop", values = 1 },
      ["--auto-approve"] = "drop",
      ["--continue"] = "drop",
      ["-c"] = "drop",
      ["--resume"] = { "drop", values = "optional" },
      ["-r"] = { "drop", values = "optional" },
      ["--session-id"] = { "drop", values = 1 },
    },
  })
end
