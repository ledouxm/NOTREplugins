import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { ZoomStage } from './zoom-stage.ts'
import type { FilePreview } from '../contracts.ts'
import { codeLines } from './render-text.ts'
import { ViewerData, ViewerMessage, type ViewerModel } from './model.ts'

/**
 * Pictures on the shared zoom stage (`@notrecode/web-plugin/zoom-stage`), and two pictures compared the three ways review
 * tools compare screenshots (GitHub's image diff, Kaleidoscope, Percy): side by side under one zoom, one swiped over the
 * other, or their pixel difference. An SVG draws as a picture, never as markup in the page, with its source a toggle away.
 */

type H = Html.H<ViewerMessage>

const styles = {
  body: css.class({ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }),
  pair: css.class({ display: 'flex', flex: 1, minHeight: 0, gap: 'px', backgroundColor: 'border', phone: { flexDirection: 'column' } }),
  side: css.class({ position: 'relative', display: 'flex', flex: 1, minWidth: 0, minHeight: 0 }),
  label: css.class({
    position: 'absolute',
    top: '8px',
    left: '8px',
    zIndex: 1,
    maxWidth: 'calc(100% - 16px)',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'tight',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    boxShadow: 'raised',
    pointerEvents: 'none',
  }),
  swipe: css.class({ position: 'relative', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden', backgroundColor: 'bg-code' }),
  swipePicture: css.class({ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }),
  swipeEdge: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '2px',
    transform: 'translateX(-1px)',
    backgroundColor: 'accent',
    pointerEvents: 'none',
  }),
  slider: css.class({
    flex: 'none',
    width: '100%',
    minHeight: '32px',
    margin: 0,
    accentColor: 'accent',
    touch: { minHeight: '44px' },
  }),
  note: css.class({ margin: 0, padding: 2, color: 'fg-muted', fontSize: 'sm' }),
  column: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }),
}

/** One picture on the stage, every gesture back as `Gestured`. */
const stage = (h: H, model: ViewerModel, src: string, alt: string, id: string) =>
  ZoomStage.view(h, {
    view: model.zoom,
    src,
    alt,
    checker: model.checker,
    sample: true,
    id,
    onGesture: gesture => ViewerMessage.Gestured({ gesture }),
  })

/** A picture, or an SVG's source when that face is picked. */
export const pictureBody = (h: H, model: ViewerModel, preview: FilePreview) => {
  if (preview.kind === 'svg' && ViewerData.viewOf(model) === 'source') return codeLines(h, model, model.text)
  const src = ViewerData.pictureUrlOf(preview, model.text)
  if (src === '')
    return h.p
      .class(styles.note)
      .attr('data-viewer-unshown', '')
      .children(`This picture is larger than the viewer reads (${preview.size.toLocaleString()} bytes): download it to see it.`)
  return h.div.class(styles.body).children(stage(h, model, src, preview.name, 'main'))
}

/** Two pictures compared: side by side under one zoom, a swipe, or their difference once it is computed. */
export const compareBody = (h: H, model: ViewerModel, left: FilePreview, right: FilePreview) => {
  const leftSrc = ViewerData.pictureUrlOf(left, model.text)
  const rightSrc = ViewerData.pictureUrlOf(right, '')
  if (leftSrc === '' || rightSrc === '')
    return h.p.class(styles.note).children('One of the two pictures is larger than the viewer reads: download it to compare.')
  switch (model.compareMode) {
    case 'side':
      return h.div
        .attr('data-viewer-compare', 'side')
        .class(styles.pair)
        .children(
          h.div.class(styles.side).children(h.span.class(styles.label).children(left.name), stage(h, model, leftSrc, left.name, 'left')),
          h.div.class(styles.side).children(h.span.class(styles.label).children(right.name), stage(h, model, rightSrc, right.name, 'right')),
        )
    case 'swipe':
      // The second picture over the first, cut at the slider: the slider is the keyboard's and the screen reader's way in.
      return h.div
        .attr('data-viewer-compare', 'swipe')
        .class(styles.column)
        .children(
          h.div.class(styles.swipe).children(
            h.img.attr('src', leftSrc).attr('alt', left.name).attr('draggable', 'false').class(styles.swipePicture),
            h.img
              .attr('src', rightSrc)
              .attr('alt', right.name)
              .attr('draggable', 'false')
              .attr('data-viewer-swipe-top', String(Math.round(model.swipe)))
              .attr('style', `clip-path:inset(0 0 0 ${model.swipe.toFixed(1)}%)`)
              .class(styles.swipePicture),
            h.span.class(styles.swipeEdge).attr('style', `left:${model.swipe.toFixed(1)}%`),
            h.span.class(styles.label).children(`${left.name} ← → ${right.name}`),
          ),
          h.input
            .attr('type', 'range')
            .attr('min', '0')
            .attr('max', '100')
            .attr('step', '1')
            .attr('aria-label', `Swipe between ${left.name} and ${right.name}`)
            .attr('data-viewer-swipe', '')
            .value(String(Math.round(model.swipe)))
            .class(styles.slider)
            .on('input', ({ value }) => ViewerMessage.Swiped({ value: Number(value) })),
        )
    case 'diff':
      if (model.diffError !== '') return h.p.class(styles.note).attr('role', 'alert').children(model.diffError)
      if (model.diff === null) return h.p.class(styles.note).attr('aria-busy', 'true').attr('data-viewer-diffing', '').children('Comparing the pixels…')
      return h.div
        .attr('data-viewer-compare', 'diff')
        .attr('data-viewer-changed', String(model.diff.changed))
        .class(styles.body)
        .children(stage(h, model, model.diff.url, `Difference between ${left.name} and ${right.name}`, 'diff'))
  }
}
