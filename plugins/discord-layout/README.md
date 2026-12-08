# discord-layout

Discord's layout over maocode's own, after DSH's Discord shell (owner 2026-12-07). Off by default:
`mao plugins enable discord-layout` turns it on, `mao plugins disable discord-layout` gives maocode's layout back.

1. **Projects as servers.** Under the left rail's tools and its +, after a hairline (`shell.rail-projects`): Home, one
   tile per project in name order with its initials, Discord's edge pill while a turn runs there (tall when chosen), a
   red badge counting the threads whose turn ended with a reply not read yet, then Add project. A pick narrows the thread list to the project and shows it. A phone lists the
   same projects in its menu.
2. **A project's threads as channels.** With a project picked, the thread list gets a head (`threads.list-head`): the
   project's name and the way back to every project, a Threads category with a new thread in it, and the list's
   presets as chips with their counts. The picker and Add project step aside; the filters popover stays.
3. **Archived behind one row** under the rows (`threads.list-foot`), with its count and the way back.

It adds no operation and reads only `projects.list` and `threads.counts`, again when a thread changes or a turn starts
or ends, never on a timer. Every pick writes the list's own address (`p.threads.project`, `p.threads.filter`), so a link,
a reload and Back land on the same view.

| Desktop: Home                                                  | Desktop: a project                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| ![](../../apps/web/artifacts/project-rail-01-home-desktop.png) | ![](../../apps/web/artifacts/project-rail-02-project-desktop.png) |

| Phone: the menu                                              | Phone: a project picked                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------- |
| ![](../../apps/web/artifacts/project-rail-03-menu-phone.png) | ![](../../apps/web/artifacts/project-rail-04-picked-phone.png) |

The captures predate the move into this plugin; the head now keeps the list's filters popover beside the chips.
