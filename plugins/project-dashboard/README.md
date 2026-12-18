# project-dashboard

A project's dashboard at the top of the context column beside any of its threads (owner 2026-12-07): the quick links a
person pinned for that folder, `+ Add link` to pin a view in two clicks, and **Customize**, a composer in a dialog that
starts a thread in the same folder to change the dashboard while the thread on screen stays where it is.

The shell knows no project: the dashboard is a slot item of `thread.context`, drawn before the shell's cards
(`core:context`), and hidden while the column is folded. A thread in no folder draws nothing.

| Operation                       | Kind     | Notes                                                                                                  |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `projectDashboard.get`          | query    | The links of a project, named by `project` (its folder) or one of its `thread`s                        |
| `projectDashboard.destinations` | query    | The views the enabled plugins declare that open on their own: what a link can open                     |
| `projectDashboard.addLink`      | mutation | A view by `kind` (and `params`), or a page command by `command`, `input` and `title`; idempotent       |
| `projectDashboard.removeLink`   | mutation | Unpins one link; what it opens is untouched                                                            |
| `projectDashboard.customize`    | mutation | `threads.create` in the folder, `messages.send` with the ask and the dashboard's contract, `agent.run` |

Every operation is a tool, an MCP tool and a `notre dashboard …` command (`show`, `destinations`, `pin`, `unpin`,
`customize`). The palette pins a view with `Pin <view> to this project` (`page.projectdashboard.pin`).

Links live in this plugin's own SQLite table (`project_dashboard_links`), keyed by the folder, at most 24 per project.
A link that is a page command runs through the page like a palette row, so it opens wherever its view opens (the
printers beside the thread).

Not yet: a phone's context sheet shows no dashboard (the palette's pin and its own panels stay), links cannot be
reordered, and blocks other than links come from a plugin's `ContextCard`, which the Customize thread may write.
