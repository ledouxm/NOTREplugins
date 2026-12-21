# tab-keys

A browser's tab keys on notrecode's tabs, in the installed app (owner 2026-12-21). In a browser tab Chrome keeps them for its own tabs and
the page never sees them; in the app's window Chrome hands them to the page, where they would otherwise open a browser
window or close the app.

| Keys                                   | Does                                                                  |
| -------------------------------------- | --------------------------------------------------------------------- |
| Ctrl+T (⌘T)                            | A new tab in the focused tab's group (`page.tab.new`, as its `+`)      |
| Ctrl+W (⌘W)                            | Closes the focused tab (`page.tab.close`); with none, nothing happens  |
| Ctrl+Tab / Ctrl+Shift+Tab              | Next / previous tab of the focused group                              |
| Ctrl+PageDown / Ctrl+PageUp            | The same, as Chrome                                                   |

Alt+Tab never reaches a page: the window manager keeps it for switching windows. A terminal keeps Ctrl+T and Ctrl+W
(transpose, delete a word), never ⌘T and ⌘W; Ctrl+Tab still steps out of it.

**The window never closes unasked** (owner 2026-12-21, after ⌘T then ⌘W closed the app on a Mac). A press the page
cannot see (its focus inside a panel's frame: a preview, a PDF, an isolated plugin's page) or a ⌘Q still reaches
Chrome, so in the installed app the page asks before it leaves (`beforeunload`: Chrome's own Leave dialog). A reload
the person asks for leaves without asking: ⌘R, Ctrl+R, F5, or the connection bar's Reload, for 3 s. A reload the page
makes by itself (`web.reloadOnUpdate`, off by default) asks too.

One island in `shell.overlays` that draws nothing (as host-open's links): a capturing `keydown` listener on the window,
on only while `display-mode` is not `browser`. Stepping passes the press on as the layout's own Next tab / Previous tab
(Ctrl+Alt+PageDown / PageUp, docklayout's `keys.ts`), which cycles the focused group and focuses the tab shown.
