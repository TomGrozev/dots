-- Rex ships no rule for omp. omp reports its own resume command over OSC 7577
-- as `<launcher> --restore <session file> [launch flags]`, so this rule lets
-- Rex bring an omp pane back into its session after a restart.
rex.set("resume.trust.omp", {
  command = {
    { "omp", "/opt/homebrew/bin/omp" },
    "--restore",
    rex.match.under("~/.omp/agent/sessions"),
  },
  -- A rule with flags refuses a launch carrying any flag it doesn't list.
  flags = {
    ["--model"] = { "keep", values = 1 },
    ["--thinking"] = { "keep", values = 1 },
    ["--preset"] = { "keep", values = 1 },
    ["--approval-mode"] = { "keep", values = 1 },
    ["--profile"] = { "keep", values = 1 },
    ["--cwd"] = { "keep", values = 1 },
    ["--add-dir"] = { "keep", values = "many" },
    ["--auto-approve"] = "keep",
    ["--continue"] = "drop",
    ["-c"] = "drop",
    ["--resume"] = { "drop", values = "optional" },
    ["-r"] = { "drop", values = "optional" },
    ["--session-id"] = { "drop", values = 1 },
  },
})
