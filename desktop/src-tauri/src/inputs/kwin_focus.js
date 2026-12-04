// Loaded into KWin by Klipt (input display): reports the active window's pid to Klipt, so keys
// are only recorded while a game is focused. Works on Plasma 6 (windowActivated) and 5.
function report(w) {
    callDBus("@BUS@", "/app/klipt/Focus", "app.klipt.Focus", "Active", w ? w.pid : 0);
}
(workspace.windowActivated || workspace.clientActivated).connect(report);
report(workspace.activeWindow || workspace.activeClient);
