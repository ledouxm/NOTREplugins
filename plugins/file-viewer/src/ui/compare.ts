import { Effect, Schema } from 'effect'

/**
 * Two pictures' pixel difference, as a screenshot review tool shows it (Percy's and Playwright's diff images): the first
 * picture faded to a quiet grey, every pixel that differs painted solid magenta, the count of those pixels beside it.
 * Pictures of different sizes are compared on the larger canvas, the missing part counting as changed.
 */

/** A channel moving less than this is noise from compression, not a change. */
const threshold = 16

/** The difference of two RGBA buffers of one size: the picture to show and how many pixels changed. */
const diffPixels = (left: Uint8ClampedArray, right: Uint8ClampedArray, pixels: number) => {
  const out = new Uint8ClampedArray(pixels * 4)
  let changed = 0
  for (let at = 0; at < pixels * 4; at += 4) {
    const differs =
      Math.abs((left[at] ?? 0) - (right[at] ?? 0)) > threshold ||
      Math.abs((left[at + 1] ?? 0) - (right[at + 1] ?? 0)) > threshold ||
      Math.abs((left[at + 2] ?? 0) - (right[at + 2] ?? 0)) > threshold ||
      Math.abs((left[at + 3] ?? 0) - (right[at + 3] ?? 0)) > threshold
    if (differs) {
      changed += 1
      out[at] = 255
      out[at + 1] = 0
      out[at + 2] = 255
      out[at + 3] = 255
      continue
    }
    const grey = Math.round(0.299 * (left[at] ?? 0) + 0.587 * (left[at + 1] ?? 0) + 0.114 * (left[at + 2] ?? 0))
    const faded = Math.round(255 - (255 - grey) * 0.25)
    out[at] = faded
    out[at + 1] = faded
    out[at + 2] = faded
    out[at + 3] = 255
  }
  return { pixels: out, changed }
}

/** A picture the browser could not decode, read back or hand to the clipboard (another origin's, or a broken file). */
export class PictureUnavailable extends Schema.TaggedError<PictureUnavailable>()('PictureUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const decoded = (src: string) =>
  Effect.callback<HTMLImageElement, PictureUnavailable>(resume => {
    const picture = new Image()
    picture.decoding = 'async'
    picture.onload = () => resume(Effect.succeed(picture))
    picture.onerror = () =>
      resume(Effect.fail(new PictureUnavailable({ message: 'One of the pictures could not be decoded.', hint: 'Open each one on its own to check it.' })))
    picture.src = src
  })

const rgbaOf = (picture: HTMLImageElement, width: number, height: number) => {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (context === null) return undefined
  context.drawImage(picture, 0, 0)
  return context.getImageData(0, 0, width, height).data
}

/** The difference picture of two picture URLs as a PNG data URL, with its size and the changed pixel count. */
const diffPictures = Effect.fn('picture diff')(function* (input: { readonly left: string; readonly right: string }) {
  const [left, right] = yield* Effect.all([decoded(input.left), decoded(input.right)], { concurrency: 2 })
  const width = Math.max(left.naturalWidth, right.naturalWidth)
  const height = Math.max(left.naturalHeight, right.naturalHeight)
  if (width === 0 || height === 0)
    return yield* new PictureUnavailable({ message: 'One of the pictures has no pixels.', hint: 'Open each one on its own to check it.' })
  return yield* Effect.try({
    try: () => {
      const a = rgbaOf(left, width, height)
      const b = rgbaOf(right, width, height)
      if (a === undefined || b === undefined) throw new Error('no 2D canvas')
      const { pixels, changed } = diffPixels(a, b, width * height)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d')?.putImageData(new ImageData(pixels, width, height), 0, 0)
      return { url: canvas.toDataURL('image/png'), changed, total: width * height, width, height }
    },
    catch: cause =>
      new PictureUnavailable({
        message: `This browser did not let the page read these pictures’ pixels (${cause instanceof Error ? cause.message : String(cause)}).`,
        hint: 'Use Side by side or Swipe instead.',
      }),
  })
})

/** A picture URL as a PNG blob, the one picture type every browser's clipboard takes: drawn once on a canvas. */
const pngOf = Effect.fn('picture png')(function* (src: string) {
  const picture = yield* decoded(src)
  return yield* Effect.callback<Blob, PictureUnavailable>(resume => {
    const canvas = document.createElement('canvas')
    canvas.width = picture.naturalWidth
    canvas.height = picture.naturalHeight
    canvas.getContext('2d')?.drawImage(picture, 0, 0)
    canvas.toBlob(
      blob =>
        resume(
          blob === null
            ? Effect.fail(new PictureUnavailable({ message: 'The picture could not be turned into a PNG.', hint: 'Use Download instead.' }))
            : Effect.succeed(blob),
        ),
      'image/png',
    )
  })
})

export class PictureDiff {
  static readonly threshold = threshold
  static readonly diffPixels = diffPixels
  static readonly diffPictures = diffPictures
  static readonly pngOf = pngOf
}
