# discord-layout

Discord's layout over notrecode's own, after DSH's Discord shell (owner 2026-12-07). Off by default:
`notre plugins enable discord-layout` turns it on, `notre plugins disable discord-layout` gives notrecode's layout back.

1. **Projects as servers.** Under the left rail's tools and its +, after a hairline (`shell.rail-projects`): Home, one
   tile per project in name order with its initials, Discord's edge pill while a turn runs there (tall when chosen), a
   red badge counting the threads whose turn ended with a reply not read yet, then Add project. A pick narrows the thread list to the project and shows it. A phone lists the
   same projects in its menu.
2. **A project's threads as channels.** With a project picked, the thread list gets a head (`threads.list-head`): the
   project's name and the way back to every project, a Threads category with a new thread in it, and the list's
   presets as chips with their counts. The picker and Add project step aside; the filters popover stays.
3. **Archived behind one row** under the rows (`threads.list-foot`), with its count and the way back.
4. **The project's own panel** (owner 2026-12-11). A page whose address names no project opens on the project picked
   last on this device (the first before any pick; once Home is picked it stays Home), and the list's tab and rail
   entry read the project's name instead of Threads. Between the head and the Threads category, a **Pinned** category:
   Files (the project's folder in the Files panel) then the views pinned to the project, the same links as the project
   dashboard beside a thread. Its + lists every view the plugins declare under a filter field, and a press pins one; a
   pin's × unpins it. Without the project-dashboard plugin the category keeps Files and has no +.

It adds no operation and reads only `projects.list` and `threads.counts`, again when a thread changes or a turn starts
or ends, never on a timer, and the pins through `projectDashboard.get`, `.destinations`, `.addLink` and `.removeLink`,
called by id. The last pick lives in the browser's storage (`notrecode.discord-layout.project`). Every pick writes the list's own address (`p.threads.project`, `p.threads.filter`), so a link,
a reload and Back land on the same view.

| Desktop: Home                                                  | Desktop: a project                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| ![](../../apps/web/artifacts/project-rail-01-home-desktop.png) | ![](../../apps/web/artifacts/project-rail-02-project-desktop.png) |

| Phone: the menu                                              | Phone: a project picked                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------- |
| ![](../../apps/web/artifacts/project-rail-03-menu-phone.png) | ![](../../apps/web/artifacts/project-rail-04-picked-phone.png) |

The captures predate the move into this plugin; the head now keeps the list's filters popover beside the chips.

| Desktop: the page opens on a project, Files and a pinned view | Phone: the same panel                            |
| ------------------------------------------------------------- | ------------------------------------------------ |
| ![](artifacts/project-panel/04-pinned-desktop.png)            | ![](artifacts/project-panel/05-pinned-phone.png) |

| Desktop: the + lists the views to pin                  | Desktop: Files on the project's folder            | Desktop: Home gives the Threads panel back       |
| ------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------ |
| ![](artifacts/project-panel/03-pin-picker-desktop.png) | ![](artifacts/project-panel/02-files-desktop.png) | ![](artifacts/project-panel/06-home-desktop.png) |
