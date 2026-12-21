// Copied from the local notrecode stack's `@notrecode/web-plugin/download`, which upstream notrecode does not ship.
import { Effect } from 'effect'

/**
 * A file onto the person's disk through the browser's own download, the one way every view saves one (the Viewer, the
 * Files panel, a picture in a thread): a link with `download` set, pressed once and removed.
 */
const href = (url: string, name: string) =>
  Effect.sync(() => {
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.rel = 'noopener'
    document.body.append(link)
    link.click()
    link.remove()
  })

/** Bytes held by the page: an object URL for the click, revoked a moment after it, once the browser started reading. */
const blob = (data: Blob, name: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => URL.createObjectURL(data)),
    url => href(url, name),
    url => Effect.sleep('1 second').pipe(Effect.andThen(Effect.sync(() => URL.revokeObjectURL(url)))),
  )

/** Base64 bytes, as `files.preview` and `fs.readImage` answer them. */
const base64 = (input: { readonly base64: string; readonly mediaType: string; readonly name: string }) =>
  Effect.suspend(() => blob(new Blob([Uint8Array.from(atob(input.base64), char => char.charCodeAt(0))], { type: input.mediaType }), input.name))

export const Download = { href, blob, base64 } as const
