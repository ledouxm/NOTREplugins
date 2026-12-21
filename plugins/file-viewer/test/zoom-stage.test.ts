import { assert, describe, it } from '@effect/vitest'
import { ZoomGesture, ZoomStage, type ZoomView } from '../src/ui/zoom-stage.ts'

/**
 * The zoom stage's state as pure functions (`packages/web-plugin/src/zoom-stage.ts`): fit never enlarges past 100 %, a
 * zoom keeps the point under the pointer, a pan stays inside the picture, a turn fits again, and a stage point maps back
 * to the picture pixel under it whatever the turn and flips.
 */

const measured = (natural: { readonly width: number; readonly height: number }, frame: { readonly width: number; readonly height: number }) =>
  ZoomStage.step(ZoomStage.initial(natural), ZoomGesture.Measured(frame))

const close = (actual: number, expected: number) => assert.approximately(actual, expected, 1e-6)

describe('the zoom stage', () => {
  it('fits a large picture to the stage and leaves a small one at 100 %', () => {
    const large = measured({ width: 2000, height: 1000 }, { width: 800, height: 600 })
    close(large.scale, 0.4)
    assert.isTrue(large.fitted)
    assert.isFalse(ZoomStage.overflows(large))
    const icon = measured({ width: 32, height: 32 }, { width: 800, height: 600 })
    close(icon.scale, 1)
    assert.strictEqual(ZoomStage.percent(icon), '100 %')
  })

  it('keeps the picture point under the pointer while zooming, and stops at the limits', () => {
    const start = measured({ width: 2000, height: 1000 }, { width: 800, height: 600 })
    const zoomed = ZoomStage.step(start, ZoomGesture.ZoomedAt({ factor: 2, x: 100, y: 50 }))
    close(zoomed.scale, 0.8)
    assert.isFalse(zoomed.fitted)
    // The pixel under (100, 50) before is still under it after.
    assert.deepStrictEqual(ZoomStage.pixelAt(start, 100, 50), ZoomStage.pixelAt(zoomed, 100, 50))
    const huge = ZoomStage.step(zoomed, ZoomGesture.ZoomedAt({ factor: 1000, x: 0, y: 0 }))
    close(huge.scale, 32)
    const tiny = ZoomStage.step(zoomed, ZoomGesture.ZoomedAt({ factor: 0.0001, x: 0, y: 0 }))
    close(tiny.scale, 0.1)
  })

  it('pans only as far as the picture reaches, and not at all on an axis that fits', () => {
    const actual = ZoomStage.step(measured({ width: 2000, height: 400 }, { width: 800, height: 600 }), ZoomGesture.Actual())
    close(actual.scale, 1)
    const far = ZoomStage.step(actual, ZoomGesture.PannedBy({ dx: 5000, dy: 300 }))
    // 2000 wide in an 800 stage: the centre moves at most 600 either way; 400 high fits in 600, so it stays centred.
    close(far.x, 600)
    close(far.y, 0)
    const rect = ZoomStage.visibleRect(far)
    close(rect.left, 0)
    close(rect.width, 0.4)
    assert.isTrue(ZoomStage.overflows(far))
  })

  it('toggles between fit and 100 % at the pointer, doubling a picture that already fits at 100 %', () => {
    const start = measured({ width: 2000, height: 1000 }, { width: 800, height: 600 })
    const actual = ZoomStage.step(start, ZoomGesture.Toggled({ x: 0, y: 0 }))
    close(actual.scale, 1)
    const back = ZoomStage.step(actual, ZoomGesture.Toggled({ x: 0, y: 0 }))
    assert.isTrue(back.fitted)
    close(back.scale, 0.4)
    const icon = ZoomStage.step(measured({ width: 32, height: 32 }, { width: 800, height: 600 }), ZoomGesture.Toggled({ x: 0, y: 0 }))
    close(icon.scale, 2)
  })

  it('shows the picture’s own pixels on `1` and a double click, and twice its fit when it is smaller than the stage', () => {
    // A screenshot twice the stage's size fits at 50 %; `1` and a double click both show its own pixels, as the thread's
    // gallery did, so its text reads.
    const shot = measured({ width: 1600, height: 1200 }, { width: 800, height: 600 })
    close(shot.scale, 0.5)
    close(ZoomStage.step(shot, ZoomGesture.Actual()).scale, 1)
    close(ZoomStage.step(shot, ZoomGesture.Toggled({ x: 0, y: 0 })).scale, 1)
    // A picture smaller than its stage already shows its own pixels at fit: `1` doubles it too, so the key always zooms.
    const small = measured({ width: 300, height: 200 }, { width: 800, height: 600 })
    close(small.scale, 1)
    const doubled = ZoomStage.step(small, ZoomGesture.Actual())
    close(doubled.scale, 2)
    assert.isFalse(doubled.fitted)
    // Zoomed in, `1` stays at that close-up rather than toggling; `0` is the way back to fit.
    close(ZoomStage.step(doubled, ZoomGesture.Actual()).scale, 2)
    assert.isTrue(ZoomStage.step(doubled, ZoomGesture.Fit()).fitted)
  })

  it('turns a quarter and fits the turned picture, flips, and follows the stage size while fitted', () => {
    const start = measured({ width: 2000, height: 1000 }, { width: 800, height: 600 })
    const turned = ZoomStage.step(start, ZoomGesture.Rotated({ turns: 1 }))
    assert.strictEqual(turned.rotation, 90)
    // Turned, it is 1000 wide and 2000 high: 600 / 2000.
    close(turned.scale, 0.3)
    assert.strictEqual(ZoomStage.step(turned, ZoomGesture.Rotated({ turns: -1 })).rotation, 0)
    assert.strictEqual(ZoomStage.step(start, ZoomGesture.Rotated({ turns: -1 })).rotation, 270)
    const flipped = ZoomStage.step(start, ZoomGesture.Flipped({ axis: 'x' }))
    assert.isTrue(flipped.flipX)
    assert.match(ZoomStage.transform(flipped), /scale\(-0\.4000, 0\.4000\)/u)
    const resized = ZoomStage.step(start, ZoomGesture.Measured({ width: 400, height: 600 }))
    close(resized.scale, 0.2)
  })

  it('maps a stage point to the picture pixel under it through a turn and a flip', () => {
    const view: ZoomView = { ...measured({ width: 100, height: 50 }, { width: 400, height: 400 }), scale: 2, fitted: false }
    // The top-left pixel at 2×, unturned: 100 px left and 50 px up of the centre.
    assert.deepStrictEqual(ZoomStage.pixelAt(view, -99, -49), { x: 0, y: 0 })
    assert.isUndefined(ZoomStage.pixelAt(view, -101, 0))
    // Turned a quarter clockwise, the picture's top-left corner is at the stage's top right.
    const turned = { ...view, rotation: 90 as const }
    assert.deepStrictEqual(ZoomStage.pixelAt(turned, 49, -99), { x: 0, y: 0 })
    // Flipped across, the top-left pixel is at the right.
    assert.deepStrictEqual(ZoomStage.pixelAt({ ...view, flipX: true }, 99, -49), { x: 0, y: 0 })
  })

  it('maps the keys a person presses, and nothing else', () => {
    assert.deepStrictEqual(ZoomStage.keyGesture('+'), ZoomGesture.ZoomedAt({ factor: 1.25, x: 0, y: 0 }))
    assert.deepStrictEqual(ZoomStage.keyGesture('0'), ZoomGesture.Fit())
    assert.deepStrictEqual(ZoomStage.keyGesture('1'), ZoomGesture.Actual())
    assert.deepStrictEqual(ZoomStage.keyGesture('r'), ZoomGesture.Rotated({ turns: 1 }))
    assert.deepStrictEqual(ZoomStage.keyGesture('f'), ZoomGesture.Flipped({ axis: 'x' }))
    assert.deepStrictEqual(ZoomStage.keyGesture('ArrowRight'), ZoomGesture.PannedBy({ dx: -48, dy: 0 }))
    assert.isUndefined(ZoomStage.keyGesture('Tab'))
    assert.isUndefined(ZoomStage.keyGesture('a'))
  })

  it('learns the picture size once it loads and fits it', () => {
    const unknown = ZoomStage.step(ZoomStage.initial({ width: 0, height: 0 }), ZoomGesture.Measured({ width: 500, height: 500 }))
    close(unknown.scale, 1)
    const known = ZoomStage.step(unknown, ZoomGesture.Natural({ width: 1000, height: 250 }))
    close(known.scale, 0.5)
  })
})
