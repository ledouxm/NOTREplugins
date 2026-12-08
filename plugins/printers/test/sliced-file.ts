/** Builders for the `.gcode.3mf` fixtures the tests read: a ZIP of stored entries with a slice's two metadata files. */

const text = new TextEncoder()

/** A ZIP of stored (uncompressed) entries: what a `.gcode.3mf` is, minus the deflate. */
export const zipOf = (files: Readonly<Record<string, string>>) => {
  const locals: Array<Uint8Array> = []
  const centrals: Array<Uint8Array> = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = text.encode(name)
    const data = text.encode(content)
    const local = new Uint8Array(30 + nameBytes.length + data.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x0403_4b50, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(data, 30 + nameBytes.length)
    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x0201_4b50, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x0605_4b50, true)
  ev.setUint16(8, centrals.length, true)
  ev.setUint16(10, centrals.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  const parts = [...locals, ...centrals, end]
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A sliced file's two metadata entries, for a printer model and a list of filaments. */
export const slicedFile = (input: {
  readonly printerModel: string
  readonly filaments: ReadonlyArray<{ readonly id: number; readonly type: string; readonly color: string; readonly idx: string; readonly grams: number }>
  readonly projectFilaments?: number
}) =>
  zipOf({
    'Metadata/slice_info.config': `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="prediction" value="1800"/>
    <metadata key="weight" value="12.5"/>
${input.filaments.map(filament => `    <filament id="${filament.id}" tray_info_idx="${filament.idx}" type="${filament.type}" color="${filament.color}" used_m="1.0" used_g="${filament.grams}"/>`).join('\n')}
  </plate>
</config>`,
    'Metadata/project_settings.config': JSON.stringify({
      printer_model: input.printerModel,
      printer_settings_id: `${input.printerModel} 0.4 nozzle`,
      filament_type: Array.from({ length: input.projectFilaments ?? input.filaments.length }, () => 'PLA'),
    }),
    'Metadata/plate_1.gcode': '; G-code',
  })
