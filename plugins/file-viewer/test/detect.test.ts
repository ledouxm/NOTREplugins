import { assert, describe, it } from '@effect/vitest'
import { imageSizeOf } from '../src/image-size.ts'
import { isTextual, sniffMediaType } from '../src/sniff.ts'
import { Detect as Detection } from '../src/detect.ts'
import { pngHeader } from './harness.ts'

const Detect = Detection.make({ sniffMediaType, isTextual, imageSizeOf })

const text = (value: string) => new TextEncoder().encode(value)

/** The kind and language a file gets, from its bytes and its name, as `files.preview` decides them. */
const kindOf = (name: string, head: Uint8Array) => {
  const mediaType = Detect.mediaTypeOf({ head, name })
  return { mediaType, ...Detect.kindOf({ mediaType, name }) }
}

describe('detect', () => {
  it('names each kind from the bytes first, then the name', () => {
    const cases: ReadonlyArray<readonly [string, Uint8Array, string, string | null, string]> = [
      ['shot.png', pngHeader(4, 3), 'image', null, 'image/png'],
      ['photo.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), 'image', null, 'image/jpeg'],
      ['still.avif', new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]), 'image', null, 'image/avif'],
      ['icon.ico', new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0]), 'image', null, 'image/vnd.microsoft.icon'],
      ['logo.svg', text('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"></svg>'), 'svg', null, 'image/svg+xml'],
      ['README.md', text('# Title\n\nBody'), 'markdown', null, 'text/markdown'],
      ['main.ts', text('export const a = 1\n'), 'code', 'typescript', 'text/x-typescript'],
      ['tool.py', text('print(1)\n'), 'code', 'python', 'text/x-python'],
      ['Dockerfile', text('FROM node:24\n'), 'code', 'dockerfile', 'text/plain'],
      ['config.yaml', text('a: 1\n'), 'code', 'yaml', 'application/yaml'],
      ['notes.txt', text('hello'), 'text', null, 'text/plain'],
      ['data.json', text('{"a":1}'), 'json', null, 'application/json'],
      ['settings.jsonc', text('{"a":1 // one\n}'), 'code', 'jsonc', 'text/plain'],
      ['rows.csv', text('a,b\n1,2\n'), 'csv', null, 'text/csv'],
      ['rows.tsv', text('a\tb\n1\t2\n'), 'csv', null, 'text/tab-separated-values'],
      ['report.pdf', text('%PDF-1.7\n'), 'pdf', null, 'application/pdf'],
      ['clip.webm', new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]), 'video', null, 'video/webm'],
      ['clip.mp4', new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]), 'video', null, 'video/mp4'],
      ['sound.wav', text('RIFF\u0000\u0000\u0000\u0000WAVEfmt '), 'audio', null, 'audio/wav'],
      ['song.mp3', text('ID3\u0004\u0000'), 'audio', null, 'audio/mpeg'],
      ['page.html', text('<!doctype html><p>hi</p>'), 'html', null, 'text/html'],
      ['flow.mmd', text('flowchart LR\n  A --> B\n'), 'mermaid', null, 'text/vnd.mermaid'],
      ['blob.bin', new Uint8Array([0, 1, 2, 3, 0xfe]), 'binary', null, 'application/octet-stream'],
      // A picture's name on bytes that are not a picture: the bytes win, so it never draws as an image.
      ['fake.png', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1]), 'binary', null, 'application/octet-stream'],
      // `BM` at the start of a text file is not a bitmap.
      ['bm.txt', text('BM is a car brand and this line is long enough'), 'text', null, 'text/plain'],
    ]
    for (const [name, head, kind, language, mediaType] of cases) assert.deepStrictEqual(kindOf(name, head), { mediaType, kind, language } as never, name)
  })

  it('reads the pixel size from the header of a PNG, a BMP, an ICO and an SVG', () => {
    assert.deepStrictEqual(Detect.pixelSizeOf({ head: pngHeader(640, 480), mediaType: 'image/png' }), { width: 640, height: 480 })
    const bmp = new Uint8Array(26)
    bmp.set([0x42, 0x4d])
    bmp[14] = 40
    new DataView(bmp.buffer).setInt32(18, 32, true)
    new DataView(bmp.buffer).setInt32(22, -16, true)
    assert.deepStrictEqual(Detect.pixelSizeOf({ head: bmp, mediaType: Detect.mediaTypeOf({ head: bmp, name: 'x.bmp' }) }), { width: 32, height: 16 })
    assert.deepStrictEqual(Detect.pixelSizeOf({ head: new Uint8Array([0, 0, 1, 0, 1, 0, 0, 48]), mediaType: 'image/vnd.microsoft.icon' }), {
      width: 256,
      height: 48,
    })
    assert.deepStrictEqual(Detect.pixelSizeOf({ head: text('<svg viewBox="0 0 120 80"></svg>'), mediaType: 'image/svg+xml' }), { width: 120, height: 80 })
    assert.isUndefined(Detect.pixelSizeOf({ head: text('hello'), mediaType: 'text/plain' }))
  })
})
