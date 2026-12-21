# notrecode-plugins

This installation's own [notrecode](https://github.com/astahmer/notrecode) plugins, kept outside notrecode so that notrecode's
changes can go upstream on their own and these plugins evolve at their own pace.

| Plugin              | What it does                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `printers`          | Bambu Lab printers on the LAN: live state, AMS spools, the camera (`/plugins/printers/camera/…`), printing |
| `print3d`           | 3D models (STL, 3MF, OBJ) in a viewer beside the thread, OrcaSlicer slicing, printing through `printers`   |
| `project-dashboard` | A project's dashboard at the top of a thread's context column: quick links and a Customize thread         |
| `discord-layout`    | Discord's layout: projects as servers in the left rail, a project's thread list read as its channels      |
| `scene3d`           | Collaborative 3D scenes (`.scene3d`, one JSON file each): live navigable view, 3-way merge of agents' edits |
| `tab-keys`          | In the installed app, Ctrl+T, Ctrl+W and Ctrl+Tab open, close and step through notrecode's tabs            |

Plans and decisions moved out of notrecode with these plugins are under `plans/`.

## Layout

```
plugins/<id>/
  notrecode.plugin.json   what notrecode reads on install (id, entry, config export)
  <id>.plugin.ts        the entry: default-exports the plugin, `configSchema` its settings
  src/                  operations, contracts, server code; src/ui/ the web views (Effect UI islands)
  ui/                   the built views (node --run build), served to the page through ui.module
  test/                 tests against a real kernel (@effect/vitest)
```

Each plugin's `package.json` lists notrecode and Effect as peers: notrecode provides its own copies when it loads the
plugin, so a plugin folder never holds a `node_modules` of its own (`autoInstallPeers: false`).

## Set up

The dev dependencies are links into a notrecode checkout, through one symlink each machine sets:

```sh
ln -s ../maocode .notrecode-checkout     # the checkout NOTREcode runs from
pnpm install
node --run build                       # the web views into plugins/*/ui/
node --run test
node --run typecheck
```

## Develop with hot reload

Point notrecode at the plugin folder and let it follow imports:

```sh
notre config set plugins.directories '["/home/martin/projects/maocode-plugins/plugins/printers", "/home/martin/projects/maocode-plugins/plugins/print3d", "/home/martin/projects/maocode-plugins/plugins/project-dashboard", "/home/martin/projects/maocode-plugins/plugins/discord-layout", "/home/martin/projects/maocode-plugins/plugins/scene3d", "/home/martin/projects/maocode-plugins/plugins/tab-keys"]'
notre config set plugins.imports closure
node --run dev                         # rebuilds the views on every save
```

Saving any file under `src/` reloads the plugin on the server (a new version in `notre plugins history`, reverted on its
own if it throws); a rebuilt `ui/` view reloads its open panel. notrecode's
[hot-reload guide](https://github.com/astahmer/notrecode/blob/main/docs/guide/hot-reload.md#multi-file-local-plugins)
has the details.

## Install elsewhere

Once this repository is on GitHub: `notre plugins install github:<owner>/notrecode-plugins#<ref> --path plugins/printers
--grant trusted` (the plugin runs processes and opens sockets, so it runs in-process).
