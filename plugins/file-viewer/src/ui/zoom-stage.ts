import { Mount, UiSchema } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { Effect, Queue, Schema, Stream } from 'effect'
import type { Stream as StreamType } from 'effect'

/**
 * One pan and zoom stage for a picture, the way Figma's canvas, macOS Preview and Chrome's image view behave: ⌘/Ctrl with
 * the wheel (and a trackpad pinch, which browsers send as a ctrl-wheel) zooms at the pointer, a plain wheel or a
 * two-finger swipe pans, a drag pans once the picture is
 * larger than the stage, two fingers pinch on a phone, a double click toggles fit and a close-up (`closeUp`: 100 %, or
 * twice the fit of a picture smaller than the stage), and the keyboard has
 * `+ - 0 1 r f` and the arrows. The state is data (`ZoomView`) and every change is a pure function of it (`ZoomStage`),
 * so a view keeps it in its Model and a test drives it without a browser; the mount only measures and reports gestures.
 *
 * The picture is drawn at its natural pixel size and placed by one CSS transform (`ZoomStage.transform`): its centre sits
 * `x`, `y` from the stage's centre, rotated and flipped about itself and scaled by `scale` (1 = one picture pixel per
 * CSS pixel). Fit never enlarges a picture past 100 %, as Chrome's image view does, so an icon stays an icon until zoomed.
 */

/** The smallest and largest zoom: a quarter of what fits (or of 100 %), and 32 picture pixels per CSS pixel. */
const maxScale = 32
const minFactor = 0.25
/** How far an arrow key pans, in CSS pixels. */
const panStep = 48
/** One `+` or `-` press. */
const keyZoom = 1.25

const Rotation = Schema.Literals([0, 90, 180, 270])
type Rotation = typeof Rotation.Type

/** What the stage shows: the zoom and place of the picture, its turn and flips, and the two sizes they depend on. */
export const ZoomView = Schema.Struct({
  scale: Schema.Finite,
  /** The picture centre's offset from the stage centre, in CSS pixels. */
  x: Schema.Finite,
  y: Schema.Finite,
  rotation: Rotation,
  flipX: Schema.Boolean,
  flipY: Schema.Boolean,
  /** Following the stage's size: a resize or a turn fits again, until a zoom or a pan takes over. */
  fitted: Schema.Boolean,
  frameWidth: Schema.Finite,
  frameHeight: Schema.Finite,
  naturalWidth: Schema.Finite,
  naturalHeight: Schema.Finite,
})
export type ZoomView = typeof ZoomView.Type

/**
 * What the stage reports and the keys ask for. Points are CSS pixels from the stage's centre. `Sampled` is the picture
 * pixel under the pointer and its colour (`''` when the browser does not let the page read it), `Left` the pointer
 * leaving; neither changes the view.
 */
export const ZoomGesture = UiSchema.TaggedEnum({
  Measured: { width: Schema.Finite, height: Schema.Finite },
  Natural: { width: Schema.Finite, height: Schema.Finite },
  ZoomedAt: { factor: Schema.Finite, x: Schema.Finite, y: Schema.Finite },
  PannedBy: { dx: Schema.Finite, dy: Schema.Finite },
  Toggled: { x: Schema.Finite, y: Schema.Finite },
  Fit: {},
  Actual: {},
  Rotated: { turns: Schema.Literals([1, -1]) },
  Flipped: { axis: Schema.Literals(['x', 'y']) },
  Sampled: { x: Schema.Int, y: Schema.Int, color: Schema.String },
  Left: {},
})
export type ZoomGesture = typeof ZoomGesture.Type

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** The picture's width and height as it stands after its turn. */
const turned = (view: ZoomView) =>
  view.rotation % 180 === 0 ? { width: view.naturalWidth, height: view.naturalHeight } : { width: view.naturalHeight, height: view.naturalWidth }

/** The scale that shows the whole picture in the stage, never above 100 %; 1 while either size is unknown. */
const fitScale = (view: ZoomView) => {
  const { width, height } = turned(view)
  if (width <= 0 || height <= 0 || view.frameWidth <= 0 || view.frameHeight <= 0) return 1
  return Math.min(1, view.frameWidth / width, view.frameHeight / height)
}

const minScale = (view: ZoomView) => Math.max(0.01, fitScale(view) * minFactor)

/** The offset kept inside the picture: a picture smaller than the stage stays centred on that axis. */
const clamped = (view: ZoomView): ZoomView => {
  const { width, height } = turned(view)
  const spareX = Math.max(0, (width * view.scale - view.frameWidth) / 2)
  const spareY = Math.max(0, (height * view.scale - view.frameHeight) / 2)
  return { ...view, x: clamp(view.x, -spareX, spareX), y: clamp(view.y, -spareY, spareY) }
}

const fit = (view: ZoomView): ZoomView => ({ ...view, scale: fitScale(view), x: 0, y: 0, fitted: true })

/** `scale` set to `next`, the picture point under `(px, py)` staying under it. */
const zoomTo = (view: ZoomView, next: number, px: number, py: number): ZoomView => {
  const scale = clamp(next, minScale(view), maxScale)
  const ratio = scale / view.scale
  return clamped({ ...view, scale, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio, fitted: false })
}

/**
 * The close-up a double click and `1` ask for: the picture's own pixels (100 %), where a screenshot's text reads; a
 * picture smaller than its stage already shows them at fit, so it goes to twice its fit instead and the gesture always
 * visibly zooms.
 */
const closeUp = (view: ZoomView) => (fitScale(view) < 1 ? 1 : fitScale(view) * 2)

/** The state a picture opens in: fitted to a stage not measured yet. */
const initial = (natural: { readonly width: number; readonly height: number }): ZoomView => ({
  scale: 1,
  x: 0,
  y: 0,
  rotation: 0,
  flipX: false,
  flipY: false,
  fitted: true,
  frameWidth: 0,
  frameHeight: 0,
  naturalWidth: natural.width,
  naturalHeight: natural.height,
})

/** The view after one gesture. */
const step = (view: ZoomView, gesture: ZoomGesture): ZoomView => {
  // A switch: the page does not lend effect's Match module to plugin islands.
  switch (gesture._tag) {
    case 'Measured': {
      const next = { ...view, frameWidth: gesture.width, frameHeight: gesture.height }
      return next.fitted ? fit(next) : clamped(next)
    }
    case 'Natural': {
      const next = { ...view, naturalWidth: gesture.width, naturalHeight: gesture.height }
      return next.fitted ? fit(next) : clamped(next)
    }
    case 'ZoomedAt':
      return zoomTo(view, view.scale * gesture.factor, gesture.x, gesture.y)
    case 'PannedBy':
      return clamped({ ...view, x: view.x + gesture.dx, y: view.y + gesture.dy, fitted: false })
    case 'Toggled':
      return view.fitted ? zoomTo(view, closeUp(view), gesture.x, gesture.y) : fit(view)
    case 'Fit':
      return fit(view)
    case 'Actual':
      return zoomTo(view, closeUp(view), 0, 0)
    case 'Rotated': {
      const rotation = (((view.rotation + gesture.turns * 90) % 360) + 360) % 360
      const next = { ...view, rotation: Schema.is(Rotation)(rotation) ? rotation : 0 }
      return next.fitted ? fit(next) : clamped(next)
    }
    case 'Flipped':
      return gesture.axis === 'x' ? { ...view, flipX: !view.flipX } : { ...view, flipY: !view.flipY }
    case 'Sampled':
    case 'Left':
      return view
  }
}

/** What a key asks the stage for (`+ - 0 1 r R f F` and the arrows), or undefined for any other key. */
const keyGesture = (key: string): ZoomGesture | undefined => {
  switch (key) {
    case '+':
    case '=':
      return ZoomGesture.ZoomedAt({ factor: keyZoom, x: 0, y: 0 })
    case '-':
    case '_':
      return ZoomGesture.ZoomedAt({ factor: 1 / keyZoom, x: 0, y: 0 })
    case '0':
      return ZoomGesture.Fit()
    case '1':
      return ZoomGesture.Actual()
    case 'r':
      return ZoomGesture.Rotated({ turns: 1 })
    case 'R':
      return ZoomGesture.Rotated({ turns: -1 })
    case 'f':
      return ZoomGesture.Flipped({ axis: 'x' })
    case 'F':
      return ZoomGesture.Flipped({ axis: 'y' })
    // An arrow shows more of that side: the picture moves the other way.
    case 'ArrowLeft':
      return ZoomGesture.PannedBy({ dx: panStep, dy: 0 })
    case 'ArrowRight':
      return ZoomGesture.PannedBy({ dx: -panStep, dy: 0 })
    case 'ArrowUp':
      return ZoomGesture.PannedBy({ dx: 0, dy: panStep })
    case 'ArrowDown':
      return ZoomGesture.PannedBy({ dx: 0, dy: -panStep })
    default:
      return undefined
  }
}

/** Whether the picture is larger than the stage on either axis: the minimap shows, and a drag pans. */
const overflows = (view: ZoomView) => {
  const { width, height } = turned(view)
  return width * view.scale > view.frameWidth + 0.5 || height * view.scale > view.frameHeight + 0.5
}

/** The part of the picture the stage shows, as fractions of the turned picture: the minimap's rectangle. */
const visibleRect = (view: ZoomView) => {
  const { width, height } = turned(view)
  const shownWidth = Math.max(1, width * view.scale)
  const shownHeight = Math.max(1, height * view.scale)
  const across = Math.min(1, view.frameWidth / shownWidth)
  const down = Math.min(1, view.frameHeight / shownHeight)
  return {
    left: clamp((shownWidth / 2 - view.x - view.frameWidth / 2) / shownWidth, 0, 1 - across),
    top: clamp((shownHeight / 2 - view.y - view.frameHeight / 2) / shownHeight, 0, 1 - down),
    width: across,
    height: down,
  }
}

/** The picture pixel under a stage point, undoing the place, turn, flips and zoom; undefined off the picture. */
const pixelAt = (view: ZoomView, px: number, py: number): { readonly x: number; readonly y: number } | undefined => {
  if (view.naturalWidth <= 0 || view.naturalHeight <= 0 || view.scale <= 0) return undefined
  const dx = px - view.x
  const dy = py - view.y
  const angle = (view.rotation * Math.PI) / 180
  const cos = Math.round(Math.cos(angle))
  const sin = Math.round(Math.sin(angle))
  const ux = (dx * cos + dy * sin) / (view.scale * (view.flipX ? -1 : 1))
  const uy = (-dx * sin + dy * cos) / (view.scale * (view.flipY ? -1 : 1))
  const x = Math.floor(ux + view.naturalWidth / 2)
  const y = Math.floor(uy + view.naturalHeight / 2)
  return x < 0 || y < 0 || x >= view.naturalWidth || y >= view.naturalHeight ? undefined : { x, y }
}

/** The picture's CSS transform about its own centre (it sits at the stage's centre, `translate(-50%, -50%)`). */
const transform = (view: ZoomView) =>
  `translate(-50%, -50%) translate(${view.x.toFixed(2)}px, ${view.y.toFixed(2)}px) rotate(${view.rotation}deg) scale(${(view.scale * (view.flipX ? -1 : 1)).toFixed(4)}, ${(view.scale * (view.flipY ? -1 : 1)).toFixed(4)})`

/** The zoom as a person reads it: `50 %`, `100 %`, `800 %`. */
const percent = (view: ZoomView) => `${Math.round(view.scale * 100)} %`

/** Two pointers' distance and midpoint, for a pinch. */
const spread = (points: ReadonlyArray<{ readonly x: number; readonly y: number }>) => {
  const [a, b] = points
  if (a === undefined || b === undefined) return undefined
  return { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

const hex = (value: number) => value.toString(16).padStart(2, '0')

/**
 * The stage's gestures as they happen: its size (a `ResizeObserver`), the picture's natural size once it loads, the
 * wheel, drags, pinches and double clicks, and, with `sample`, the pixel under a hovering pointer and its colour. It reads
 * the current view from its args to map a point to a pixel; everything it reports goes through `ZoomStage.step`.
 */
export const ZoomGestures = Mount.makeStream(
  'ZoomStage',
  // `id` tells two stages of one view apart (a pair side by side), for the page and for a test's `expectMount`.
  { args: { view: ZoomView, sample: Schema.Boolean, id: Schema.String } },
  (node: HTMLElement, first, changes): StreamType.Stream<ZoomGesture> => {
    let latest = first
    const events = Stream.callback<ZoomGesture>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const send = (gesture: ZoomGesture) => Queue.offerUnsafe(queue, gesture)
          const local = (clientX: number, clientY: number) => {
            const box = node.getBoundingClientRect()
            return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 }
          }
          const resize = new ResizeObserver(() => send(ZoomGesture.Measured({ width: node.clientWidth, height: node.clientHeight })))
          resize.observe(node)
          const loaded = (event: Event) => {
            const picture = event.target
            if (picture instanceof HTMLImageElement && picture.hasAttribute('data-zoom-picture') && picture.naturalWidth > 0)
              send(ZoomGesture.Natural({ width: picture.naturalWidth, height: picture.naturalHeight }))
          }
          // `load` does not bubble: the capture phase hears the picture's.
          node.addEventListener('load', loaded, true)
          const drawn = node.querySelector('img[data-zoom-picture]')
          if (drawn instanceof HTMLImageElement && drawn.complete && drawn.naturalWidth > 0)
            send(ZoomGesture.Natural({ width: drawn.naturalWidth, height: drawn.naturalHeight }))
          const wheel = (event: WheelEvent) => {
            event.preventDefault()
            const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1
            // A plain wheel or a two-finger swipe pans, as on Figma's canvas and a map: a trackpad scrolls a picture
            // instead of zooming it by accident. ⌘/Ctrl with the wheel zooms, and so does a pinch, which arrives as a
            // ctrl-wheel with small deltas (it zooms faster per unit).
            if (!event.ctrlKey && !event.metaKey) {
              send(ZoomGesture.PannedBy({ dx: -event.deltaX * lines, dy: -event.deltaY * lines }))
              return
            }
            const rate = event.ctrlKey ? 0.01 : 0.0015
            const at = local(event.clientX, event.clientY)
            send(ZoomGesture.ZoomedAt({ factor: Math.exp(-event.deltaY * lines * rate), x: at.x, y: at.y }))
          }
          node.addEventListener('wheel', wheel, { passive: false })
          const pointers = new Map<number, { x: number; y: number }>()
          let pinch: ReturnType<typeof spread>
          const down = (event: PointerEvent) => {
            if (event.button !== 0) return
            pointers.set(event.pointerId, local(event.clientX, event.clientY))
            pinch = spread([...pointers.values()])
            try {
              node.setPointerCapture(event.pointerId)
            } catch {
              // A synthetic pointer the browser does not track cannot be captured; the drag still works inside the stage.
            }
          }
          const canvas = document.createElement('canvas')
          canvas.width = 1
          canvas.height = 1
          let frame = 0
          const sample = (at: { readonly x: number; readonly y: number }) => {
            if (!latest.sample || frame !== 0) return
            frame = requestAnimationFrame(() => {
              frame = 0
              const pixel = pixelAt(latest.view, at.x, at.y)
              const picture = node.querySelector('img[data-zoom-picture]')
              if (pixel === undefined || !(picture instanceof HTMLImageElement)) return send(ZoomGesture.Left())
              let color = ''
              try {
                const context = canvas.getContext('2d', { willReadFrequently: true })
                context?.clearRect(0, 0, 1, 1)
                context?.drawImage(picture, pixel.x, pixel.y, 1, 1, 0, 0, 1, 1)
                const data = context?.getImageData(0, 0, 1, 1).data
                if (data !== undefined)
                  color = `#${hex(data[0] ?? 0)}${hex(data[1] ?? 0)}${hex(data[2] ?? 0)}${(data[3] ?? 255) === 255 ? '' : hex(data[3] ?? 0)}`
              } catch {
                // A picture from another origin taints the canvas: the pixel's place still shows, without its colour.
              }
              send(ZoomGesture.Sampled({ x: pixel.x, y: pixel.y, color }))
            })
          }
          const move = (event: PointerEvent) => {
            const at = local(event.clientX, event.clientY)
            const before = pointers.get(event.pointerId)
            if (before === undefined) return sample(at)
            pointers.set(event.pointerId, at)
            if (pointers.size >= 2) {
              const now = spread([...pointers.values()])
              if (now !== undefined && pinch !== undefined && pinch.distance > 0) {
                send(ZoomGesture.ZoomedAt({ factor: now.distance / pinch.distance, x: now.x, y: now.y }))
                send(ZoomGesture.PannedBy({ dx: now.x - pinch.x, dy: now.y - pinch.y }))
              }
              pinch = now
              return
            }
            send(ZoomGesture.PannedBy({ dx: at.x - before.x, dy: at.y - before.y }))
          }
          const up = (event: PointerEvent) => {
            pointers.delete(event.pointerId)
            pinch = spread([...pointers.values()])
          }
          const leave = () => {
            if (latest.sample) send(ZoomGesture.Left())
          }
          const double = (event: MouseEvent) => {
            const at = local(event.clientX, event.clientY)
            send(ZoomGesture.Toggled({ x: at.x, y: at.y }))
          }
          node.addEventListener('pointerdown', down)
          node.addEventListener('pointermove', move)
          node.addEventListener('pointerup', up)
          node.addEventListener('pointercancel', up)
          node.addEventListener('pointerleave', leave)
          node.addEventListener('dblclick', double)
          return () => {
            if (frame !== 0) cancelAnimationFrame(frame)
            resize.disconnect()
            node.removeEventListener('load', loaded, true)
            node.removeEventListener('wheel', wheel)
            node.removeEventListener('pointerdown', down)
            node.removeEventListener('pointermove', move)
            node.removeEventListener('pointerup', up)
            node.removeEventListener('pointercancel', up)
            node.removeEventListener('pointerleave', leave)
            node.removeEventListener('dblclick', double)
          }
        }),
        stop => Effect.sync(stop),
      ).pipe(Effect.andThen(Effect.never)),
    )
    const follow = changes.pipe(
      // The page lends no tap or drain on streams to islands: keep the latest args, emit nothing.
      Stream.mapEffect(args =>
        Effect.sync(() => {
          latest = args
        }),
      ),
      Stream.filter((_): _ is never => false),
    )
    return Stream.merge(events, follow)
  },
)

const styles = {
  // `touch-action: none`: the stage takes a phone's pinch and drag itself instead of the page's scroll and zoom.
  stage: css.class({
    position: 'relative',
    width: '100%',
    height: '100%',
    minHeight: '160px',
    overflow: 'hidden',
    touchAction: 'none',
    userSelect: 'none',
    cursor: 'zoom-in',
    outline: 'none',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  // One background at a time: the code surface, the transparency grid, or none for a host with its own backdrop.
  surface: css.class({ backgroundColor: 'bg-code' }),
  panning: css.class({ cursor: 'grab', _active: { cursor: 'grabbing' } }),
  // Photoshop's and Figma's transparency grid, in the page's own two quiet greys.
  checker: css.class({
    backgroundColor: 'bg',
    backgroundImage: 'repeating-conic-gradient(var(--notre-color-bg-muted) 0 25%, var(--notre-color-bg) 0 50%)',
    backgroundSize: '16px 16px',
  }),
  picture: css.class({
    position: 'absolute',
    left: '50%',
    top: '50%',
    maxWidth: 'none',
    maxHeight: 'none',
    transformOrigin: 'center',
    pointerEvents: 'none',
  }),
  // Past 200 % each picture pixel is a visible square, as a pixel editor shows it.
  pixelated: css.class({ imageRendering: 'pixelated' }),
  minimap: css.class({
    position: 'absolute',
    right: '8px',
    bottom: '8px',
    width: '120px',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    pointerEvents: 'none',
    phone: { width: '88px' },
  }),
  minimapPicture: css.class({ position: 'absolute', left: '50%', top: '50%', display: 'block' }),
  minimapView: css.class({
    position: 'absolute',
    boxSizing: 'border-box',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'xs',
  }),
}

/** The minimap's picture, turned and flipped like the stage's, filling a box of the turned picture's proportions. */
const minimapPicture = (view: ZoomView) => {
  const { width, height } = turned(view)
  const box = 120
  const boxHeight = width <= 0 ? box : (box * height) / width
  const across = view.rotation % 180 === 0 ? box : boxHeight
  const down = view.rotation % 180 === 0 ? boxHeight : box
  return {
    boxHeight,
    style: `width:${across.toFixed(1)}px;height:${down.toFixed(1)}px;transform:translate(-50%, -50%) rotate(${view.rotation}deg) scale(${view.flipX ? -1 : 1}, ${view.flipY ? -1 : 1})`,
  }
}

/**
 * The stage as a view: the picture placed by its transform, the checkerboard behind it when asked, and the minimap while
 * the picture overflows. It is a focusable group whose keys go through `ZoomStage.keyGesture`; every gesture comes back
 * as `onGesture`'s message, for the Model to fold with `ZoomStage.step`.
 */
const view = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly view: ZoomView
    readonly src: string
    readonly alt: string
    readonly checker?: boolean
    /** No surface of its own, for a host that draws the backdrop (the Media viewer's dark full-screen stage). */
    readonly bare?: boolean
    /**
     * Asked first for every key the stage hears, before `+ - 0 1 r f` and the arrows: a message takes the key for the
     * host (the Media viewer's ← and → step between items while the picture fits), `undefined` leaves it to the stage.
     * The stage is the innermost element with a key handler, so a host's own keys never reach its ancestors otherwise.
     */
    readonly onKey?: (key: Html.KeyPayload) => Msg | undefined
    /** Report the pixel and colour under a hovering pointer (`Sampled`, `Left`). */
    readonly sample?: boolean
    readonly onGesture: (gesture: ZoomGesture) => Msg
    /** A name for tests and the page's commands: `data-zoom-stage`. */
    readonly id?: string
  },
) => {
  const state = options.view
  const rect = visibleRect(state)
  const mini = minimapPicture(state)
  const natural = state.naturalWidth > 0 && state.naturalHeight > 0
  return h.div
    .attr('data-zoom-stage', options.id ?? '')
    .attr('data-zoom-scale', String(Math.round(state.scale * 100)))
    .attr('data-zoom-fitted', String(state.fitted))
    .attr('tabindex', '0')
    .attr('role', 'group')
    .attr('aria-roledescription', 'zoomable picture')
    .attr('aria-label', `${options.alt}, ${percent(state)}. Plus and minus zoom, 0 fits, 1 is actual size, R rotates, F flips, arrows pan.`)
    .class(
      [styles.stage, overflows(state) ? styles.panning : '', options.checker === true ? styles.checker : options.bare === true ? '' : styles.surface].join(' '),
    )
    .onMount(ZoomGestures({ view: state, sample: options.sample === true, id: options.id ?? '' }).pipe(Mount.map(options.onGesture)))
    .on(
      'keydown',
      payload => {
        const { key, ctrl, meta, alt } = payload
        const host = options.onKey?.(payload)
        if (host !== undefined) return host
        if (ctrl || meta || alt) return undefined
        const gesture = keyGesture(key)
        return gesture === undefined ? undefined : options.onGesture(gesture)
      },
      { preventDefault: true },
    )
    .children(
      h.img
        .attr('data-zoom-picture', '')
        .attr('src', options.src)
        .attr('alt', options.alt)
        .attr('draggable', 'false')
        .attr('decoding', 'async')
        .attr(
          'style',
          natural ? `width:${state.naturalWidth}px;height:${state.naturalHeight}px;transform:${transform(state)}` : `transform:${transform(state)}`,
        )
        .class(state.scale >= 2 ? `${styles.picture} ${styles.pixelated}` : styles.picture),
      natural &&
        overflows(state) &&
        h.div
          .attr('data-zoom-minimap', '')
          .attr('aria-hidden', 'true')
          .attr('style', `height:${mini.boxHeight.toFixed(1)}px`)
          .class(styles.minimap)
          .children(
            h.img.attr('src', options.src).attr('alt', '').attr('draggable', 'false').attr('style', mini.style).class(styles.minimapPicture),
            h.div
              .attr('data-zoom-minimap-view', '')
              .attr(
                'style',
                `left:${(rect.left * 100).toFixed(2)}%;top:${(rect.top * 100).toFixed(2)}%;width:${(rect.width * 100).toFixed(2)}%;height:${(rect.height * 100).toFixed(2)}%`,
              )
              .class(styles.minimapView),
          ),
    )
}

/** The stage's pure state functions and its view, one export as `Highlight` is. */
export class ZoomStage {
  static readonly initial = initial
  static readonly step = step
  static readonly keyGesture = keyGesture
  static readonly fitScale = fitScale
  static readonly overflows = overflows
  static readonly visibleRect = visibleRect
  static readonly pixelAt = pixelAt
  static readonly transform = transform
  static readonly percent = percent
  static readonly view = view
}
