import type { Exposure } from '@maocode/mcp/contracts'

/**
 * Every dashboard operation on every channel (agent tool, MCP tool, `mao dashboard …`, palette action), from these
 * entries: an agent asked to customize a dashboard pins and unpins links through the same calls the web's + does.
 */
export const exposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'projectDashboard.get',
    title: "A project's dashboard",
    cli: { path: ['dashboard', 'show'], capabilities: [] },
    render: {
      _tag: 'Table',
      rows: 'links',
      columns: [
        { label: 'id', value: '{id}' },
        { label: 'title', value: '{title}' },
        { label: 'opens', value: '{command} {input.kind|default:}' },
      ],
      empty: 'No quick link yet. Pin one: mao dashboard pin --project <folder> --kind printers.panel (mao dashboard destinations lists the views)',
    },
  },
  {
    _tag: 'Tool',
    operation: 'projectDashboard.destinations',
    title: 'What a quick link can open',
    cli: { path: ['dashboard', 'destinations'], capabilities: [] },
    render: {
      _tag: 'Table',
      rows: 'destinations',
      columns: [
        { label: 'kind', value: '{kind}' },
        { label: 'title', value: '{title}' },
        { label: 'what', value: '{description}' },
      ],
      empty: 'No enabled plugin declares a view that opens on its own: turn one on with mao plugins enable <id>.',
    },
  },
  {
    _tag: 'Tool',
    operation: 'projectDashboard.addLink',
    title: 'Pin a quick link to a project dashboard',
    cli: { path: ['dashboard', 'pin'], capabilities: [] },
    render: { _tag: 'Text', lines: ['Pinned {title} ({id})', { status: 'see it: mao dashboard show' }] },
  },
  {
    _tag: 'Tool',
    operation: 'projectDashboard.removeLink',
    title: 'Unpin a quick link from a project dashboard',
    cli: { path: ['dashboard', 'unpin'], positional: ['link'], capabilities: [] },
    render: { _tag: 'Text', lines: ['{removed|yes:Unpinned|no:No such link: nothing changed}'] },
  },
  {
    _tag: 'Tool',
    operation: 'projectDashboard.customize',
    title: 'Start a thread that customizes a project dashboard',
    cli: { path: ['dashboard', 'customize'], positional: ['request'], capabilities: [] },
    render: { _tag: 'Text', lines: ['Started {title} ({threadId})', { status: 'follow it: mao threads show {threadId}' }] },
  },
]
