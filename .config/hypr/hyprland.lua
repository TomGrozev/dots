-- Polar: a Nord-themed Hyprland desktop.
-- This file only wires the modules together; behaviour lives in them.
-- Module order matters: look/motion install config, state defines the global
-- `Polar` table, then rules/modes/keys/binds use it, autostart comes last.

hl.monitor({
    output   = "",
    mode     = "preferred",
    position = "auto",
    scale    = "auto",
})

require("env")
require("look")
require("motion")
require("rules")
require("state")
require("modes")
require("keys")
require("binds")
require("plugins")
require("autostart")

-- Input is the one thing that must match the physical keyboard, so it stays in
-- the entry file where a new user will look for it.
hl.config({
    input = {
        kb_layout    = "us",
        kb_variant   = "",
        kb_model     = "",
        kb_options   = "",
        kb_rules     = "",
        follow_mouse = 1,
        sensitivity  = 0,
        touchpad     = { natural_scroll = false },
    },
})

hl.gesture({
    fingers   = 3,
    direction = "horizontal",
    action    = "workspace",
})

-- Permission rules are read once at startup; reloading the config does not
-- change them, so a Hyprland restart is required after edits here.
hl.config({ ecosystem = { enforce_permissions = true } })

-- Screencopy stays at ask for everything else. These are the tools this desktop
-- invokes to capture or stream the screen.
for _, binary in ipairs({
    "/usr/(bin|local/bin)/grim",
    "/usr/(bin|local/bin)/slurp",
    "/usr/(bin|local/bin)/hyprpicker",
    "/usr/(bin|local/bin)/gpu-screen-recorder",
    "/usr/(bin|local/bin)/noctalia",
    "/usr/(lib|libexec|lib64)/xdg-desktop-portal-hyprland",
}) do
    hl.permission({ binary = binary, type = "screencopy", mode = "allow" })
end

-- Keyboard rules match the device name. Virtual keyboards from Wayland clients
-- are named hl-virtual-keyboard-<binary>; OpenWhispr types through wtype, and
-- any other client's virtual keyboard asks first. Physical and uinput keyboards
-- (ydotool) keep the default allow, so no prompt appears at login.
hl.permission({ binary = "hl-virtual-keyboard-wtype", type = "keyboard", mode = "allow" })
hl.permission({ binary = "hl-virtual-keyboard.*", type = "keyboard", mode = "ask" })

-- hyprpm loads the optional plugins built at install time.
hl.permission({ binary = "/usr/(bin|local/bin)/hyprpm", type = "plugin", mode = "allow" })

pcall(require, "openwhispr-binds")
