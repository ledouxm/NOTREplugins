import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const printerId = { printerId: { list: 'printers.list', rows: 'printers' } } as const

/**
 * Every printers operation on every channel (agent tool, MCP tool, `notre printers …`, palette action), from these
 * entries. The camera stream and the watch are not tools: a byte stream is for the HTTP route and the panel only.
 */
export const exposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'printers.list',
    title: 'List 3D printers',
    cli: { path: ['printers', 'list'], capabilities: [] },
    render: {
      _tag: 'Table',
      rows: 'printers',
      columns: [
        { label: 'id', value: '{id}' },
        { label: 'name', value: '{name}' },
        { label: 'model', value: '{model}' },
        { label: 'address', value: '{host}' },
        { label: 'connection', value: '{connection}' },
      ],
      empty: 'No printer yet. Add one: notre printers add --name "X1C" --model X1C --host 192.168.1.50 --serial … --access-code …',
    },
  },
  {
    _tag: 'Tool',
    operation: 'printers.status',
    title: 'A printer’s live status',
    cli: { path: ['printers', 'status'], positional: ['printerId'], capabilities: [] },
    complete: printerId,
    render: {
      _tag: 'Text',
      lines: [
        '{printer.name} ({printer.model}) — {state} · {printer.connection}',
        '[[job {job.name}: {job.progress}% · layer {job.layer}/{job.layers} · {job.remainingMinutes} min left]]',
        'nozzle {temperatures.nozzle|default:?}/{temperatures.nozzleTarget|default:?} °C · bed {temperatures.bed|default:?}/{temperatures.bedTarget|default:?} °C · chamber {temperatures.chamber|default:?} °C',
        {
          each: 'ams',
          lines: [
            'AMS {label} · humidity {humidity|default:?}/5',
            {
              each: 'trays',
              lines: ['  {slot}: {material|default:empty} {colour|default:}[[ · {remaining}% left]]{active|yes: · feeding|no:}[[ · {preset}]]'],
            },
          ],
        },
        '[[external spool: {external.material} {external.colour}]]',
        '[[error: {error}]]',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'printers.print',
    title: 'Print a sliced file',
    cli: { path: ['printers', 'print'], positional: ['printerId', 'file'], capabilities: [] },
    complete: printerId,
    render: {
      _tag: 'Text',
      lines: [
        '{sent|yes:Sent|no:Not sent} — {plan.file} on {plan.printer.name}, plate {plan.plate}',
        { each: 'plan.checks', lines: ['  {ok|yes:✓|no:✗} {name}: {detail}'] },
        '[[on the printer as {remoteName}]]',
        { status: '{plan.ready|yes:every check passed|no:a check failed: nothing was sent}' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'printers.add',
    title: 'Add a 3D printer',
    cli: { path: ['printers', 'add'], capabilities: [] },
    render: { _tag: 'Text', lines: ['Added {name} ({model}) at {host} as {id}', { status: 'see it live: notre printers status {id}' }] },
  },
  {
    _tag: 'Tool',
    operation: 'printers.update',
    title: 'Change a 3D printer',
    cli: { path: ['printers', 'update'], positional: ['printerId'], capabilities: [] },
    complete: printerId,
    render: { _tag: 'Text', lines: ['{name} ({model}) at {host} · {connection}'] },
  },
  {
    _tag: 'Tool',
    operation: 'printers.remove',
    title: 'Forget a 3D printer',
    destructive: true,
    cli: { path: ['printers', 'remove'], positional: ['printerId'], capabilities: [] },
    complete: printerId,
    render: { _tag: 'Text', lines: ['{removed|yes:Removed|no:Would remove} {printer.name}', { status: '{hint}' }] },
  },
  {
    _tag: 'Tool',
    operation: 'printers.control',
    title: 'Pause, resume or stop a print',
    destructive: true,
    cli: { path: ['printers', 'control'], positional: ['printerId', 'action'], capabilities: [] },
    complete: printerId,
    render: { _tag: 'Text', lines: ['{message}'] },
  },
  {
    _tag: 'Tool',
    operation: 'printers.camera',
    title: 'Link to a printer’s live camera',
    cli: { path: ['printers', 'camera'], positional: ['printerId'], capabilities: [] },
    complete: printerId,
    render: { _tag: 'Text', lines: ['{url}', { status: '{format} · {fps} fps · {bitrate} kbit/s · {width} px wide; open it in the printers panel' }] },
  },
  { _tag: 'Internal', operation: 'printers.cameraStream', reason: 'the camera route redeems a printers.camera link; a byte stream is not a tool' },
  { _tag: 'View', operation: 'printers.watch', reason: 'the printers panel’s live feed; printers.status is the tool' },
]
