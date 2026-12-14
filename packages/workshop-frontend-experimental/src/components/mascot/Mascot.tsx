import { memo, useEffect, useEffectEvent, useId, useLayoutEffect, useRef } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { DEFAULT_REACH, RAINDROPS, startMascotMotion, type MascotEmotion, type MascotMotion } from './mascotMotion'
import { useHdrDisplay } from '@/hooks/useHdrDisplay'
import { appleSprig, raindrop, sparkle } from './shapes'
import sparkleHdr from './sparkleHdr.avif'

export type { MascotEmotion }

export type MascotProps = {
  emotion: MascotEmotion
  /**
   * Whether it is there. It grows in blob by blob, the sparkle last, and shrinks away the same
   * way backwards; while not shown it draws nothing, does no work and cannot be played with, but
   * keeps its place in the layout. Shown unless told otherwise.
   */
  shown?: boolean
  /**
   * What it stands for, where the same thing is drawn by one mascot after another as the page
   * changes under it (the assistant at work, from the page a chat is started on to the chat): one
   * that takes another's place within a moment goes on from where that one was, rather than
   * growing in from nothing again.
   */
  continues?: string
  /**
   * Let it be played with: a click spins its sparkle or cheers a happy one again, and holding a
   * sad one wrings rain out of it. Leave out where it only shows a state; it is then decorative,
   * and whoever places it says what the state is.
   */
  interactive?: boolean
  /**
   * Called on a click, as well as the mascot being played with: for whatever it is part of to answer
   * to it too. Hand it one that stays the same (`useHandler`), or the mascot is drawn again for it.
   */
  onClick?: () => void
  /**
   * What its click opens and puts away, where it does, with what it is named for that (such as "Show
   * thinking"), whether it is open, and its element's id: it is announced as that disclosure's button
   * then, rather than as the mascot. Hand it one that stays the same, as `onClick`.
   */
  disclosure?: { label: string; expanded: boolean; controls: string }
  /**
   * Fork: ignored for colour, which is always the green apple; kept so callers stay upstream's.
   * Upstream: `contrast` (the default) draws it in the colours of the viewer's own messages; `inverse` the
   * other way round, for on top of something drawn in `contrast`; `island` the same way round, for
   * on top of the connection island, which is all black in light; `brand` in the logo's orange,
   * with a white sparkle and face, as the mark is.
   */
  color?: MascotColor
  /**
   * How far from its edge a pointer starts to draw it, in multiples of its own size (0.85 unless
   * told otherwise). Nearer than that it leans in more the closer the pointer is.
   */
  reach?: number
  /**
   * Let its sparkle swell brighter than white on an HDR screen as it spins (after a click, or on its way
   * into writing). On unless told otherwise; turned off where that is more than is wanted, such as a
   * mascot that is clicked to open something.
   */
  hdr?: boolean
  /**
   * Called just before its sparkle starts shaking in error, at each burst: for whatever it is on to
   * be shaken with it.
   */
  onShake?: () => void
  /** Give it a width; its height follows. Its motion scales with it. */
  className?: string
}

export type MascotColor = 'contrast' | 'inverse' | 'island' | 'brand'

// Fork: every colour is the deployment's green apple (branding/favicon.png in the starter): a
// green lit from the upper left, a darker leaf, and a white sparkle and face, as the logo has.
// Green with white reads on the light and dark surfaces the colours were for alike.
const APPLE = { light: '#86D94F', middle: '#5CB831', dark: '#3F9A22', leaf: '#2F7D1C', leafTip: '#45A22A' }
const COLORS: Record<MascotColor, { interior: string }> = {
  contrast: { interior: 'text-white' },
  inverse: { interior: 'text-white' },
  island: { interior: 'text-white' },
  brand: { interior: 'text-white' },
}

// Where the sparkle is white, an HDR white is laid over it: only then is there anything to brighten.
// Fork: the interior is always white here.
const HDR_WHITE: Record<MascotColor, string> = {
  contrast: '',
  inverse: '',
  island: '',
  brand: '',
}

// Holds the HDR white at plain white. The motion lets it go as the sparkle spins, after a click or
// on its way into writing, up to the middle of the spin and back (its own `dynamic-range-limit` on
// this frame, in `style`, which beats this). Not when pointed at.
const HDR_REST = '[dynamic-range-limit:standard]'

// How far each mascot that stands for something (`continues`) had come when it went, and when:
// for the one that takes its place, if it does so within `TAKEOVER` ms.
const LEFT = new Map<string, { presence: number; at: number }>()
const TAKEOVER = 400

const HOLD_KEYS = [' ', 'Enter']
const LOBES = [0, 1, 2, 3]

const describe = (emotion: MascotEmotion) =>
  emotion === 'sad'
    ? 'Sad mascot. Hold to squeeze out rain'
    : emotion === 'happy'
      ? 'Happy mascot. Click for a squeeze of joy'
      : emotion === 'writing'
        ? 'Mascot is writing'
        : `Mascot is ${emotion}. Make the sparkle spin`

/**
 * The Workshop cloud, alive (fork: shaped and coloured as the deployment's green apple, with a leaf
 * that sways on its stem): it billows in place when idle, more busily while thinking, and has a face for
 * happy and sad. It leans towards a pointer that comes near, or a finger on the screen near it,
 * stays still for people who ask for reduced motion, and rests while off screen. It is drawn in the colours of the viewer's own
 * messages: their fill for the body, their text colour for the sparkle and the face.
 *
 * Memoized: it is drawn by its motion, not by React, so its parent rendering again (a chat, for
 * every piece of a reply) has nothing to change in it.
 */
export const Mascot = memo(function Mascot({ emotion, shown = true, continues, interactive, onClick, disclosure, color = 'contrast', reach = DEFAULT_REACH, hdr: swells = true, onShake, className }: MascotProps) {
  const frame = useRef<HTMLDivElement>(null)
  const motion = useRef<MascotMotion>(undefined)
  const interior = useId()
  const shape = useId()
  const apple = useId()
  const sprig = useId()
  // Where the sparkle is not to swell, there is no HDR white laid over it: nothing is there to brighten.
  const hdr = useHdrDisplay() && swells

  // Only one that is there takes another's place: one that is not has nothing to go on with.
  const there = useEffectEvent(() => shown)
  // Before the first paint, so the drawing is never seen as React left it: the motion draws every
  // frame, the first as it starts. Restarted with `interactive`, which changes the element that moves.
  useLayoutEffect(() => {
    const before = continues === undefined || !there() ? undefined : LEFT.get(continues)
    const presence = before && performance.now() - before.at < TAKEOVER ? before.presence : undefined
    const started = startMascotMotion(frame.current!, { swells, presence })
    motion.current = started
    return () => {
      if (continues !== undefined) LEFT.set(continues, { presence: started.presence(), at: performance.now() })
      started.stop()
    }
  }, [interactive, swells, continues])
  useLayoutEffect(() => motion.current?.setShown(shown), [shown, interactive])
  useEffect(() => motion.current?.setEmotion(emotion), [emotion, interactive])
  useEffect(() => motion.current?.setReach(reach), [reach, interactive])
  useEffect(() => motion.current?.setOnShake(onShake), [onShake, interactive])

  const colors = COLORS[color]
  const drawing = (
    <svg viewBox="-4 -4 73 64" fill="none" className="block w-full overflow-visible" aria-hidden="true">
      <defs>
        <clipPath id={interior}>
          {LOBES.map((lobe) => <path key={lobe} data-part="lobe" />)}
        </clipPath>
        <clipPath id={shape}>
          <path d={sparkle} />
        </clipPath>
        <radialGradient id={apple} gradientUnits="userSpaceOnUse" cx="22" cy="20" r="42">
          <stop offset="0" stopColor={APPLE.light} />
          <stop offset="0.55" stopColor={APPLE.middle} />
          <stop offset="1" stopColor={APPLE.dark} />
        </radialGradient>
        <linearGradient id={sprig} gradientUnits="userSpaceOnUse" x1="33" y1="12" x2="46" y2="-2">
          <stop offset="0" stopColor={APPLE.leaf} />
          <stop offset="1" stopColor={APPLE.leafTip} />
        </linearGradient>
      </defs>
      {/* Fork: the apple's sprig, stem and leaf in one, behind the body, swaying about the stem (`data-part="leaf"`). */}
      <g data-part="leaf" transform="scale(0)">
        <path d={appleSprig} fill={`url(#${sprig})`} />
      </g>
      <g fill={`url(#${apple})`}>
        {Array.from({ length: RAINDROPS }, (_, index) => <path key={index} data-part="drop" d={raindrop} transform="scale(0)" />)}
      </g>
      {/* Whatever of the sparkle or the face reaches past the body is drawn in the body's colour. */}
      <g fill={`url(#${apple})`}>
        {LOBES.map((lobe) => <path key={lobe} data-part="lobe" />)}
        <g data-part="sparkle"><path d={sparkle} /></g>
        <g data-part="face" opacity="0">
          <path data-part="eye" />
          <path data-part="eye" />
        </g>
      </g>
      <g clipPath={`url(#${interior})`} className={cn('fill-current', colors.interior)}>
        <g data-part="sparkle">
          <path d={sparkle} />
          {/* A flat white, brighter than white: the sparkle's own outline cuts it to the sparkle, and
              it moves and goes with the sparkle, so it is only there while it is a sparkle. */}
          {hdr && (
            <g clipPath={`url(#${shape})`} className={HDR_WHITE[color]}>
              <image href={sparkleHdr} x="33" y="22" width="21" height="21.2" preserveAspectRatio="none" />
            </g>
          )}
        </g>
        <g data-part="face" opacity="0">
          <path data-part="eye" />
          <path data-part="eye" />
        </g>
      </g>
    </svg>
  )

  if (!interactive) {
    return (
      <div ref={frame} aria-hidden="true" className={cn('pointer-events-none', HDR_REST, className)}>
        <div data-part="figure" className="origin-[50%_85%]">{drawing}</div>
      </div>
    )
  }

  const sad = emotion === 'sad'
  return (
    <div ref={frame} inert={!shown} className={cn(HDR_REST, className)}>
      <button
        data-part="figure"
        type="button"
        aria-label={disclosure?.label ?? describe(emotion)}
        aria-expanded={disclosure?.expanded}
        aria-controls={disclosure?.controls}
        className="block w-full origin-[50%_85%] cursor-pointer rounded-[45%] outline-none select-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
        onPointerDown={(event) => {
          if (!sad || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          motion.current?.press()
        }}
        onPointerUp={() => motion.current?.release()}
        onPointerCancel={() => motion.current?.release()}
        onLostPointerCapture={() => motion.current?.release()}
        onBlur={() => motion.current?.release()}
        onKeyDown={(event) => {
          if (!sad || !HOLD_KEYS.includes(event.key)) return
          event.preventDefault()
          if (!event.repeat) motion.current?.press()
        }}
        onKeyUp={(event) => {
          if (!HOLD_KEYS.includes(event.key)) return
          motion.current?.release()
          if (sad) event.preventDefault()
        }}
        onClick={(event) => {
          onClick?.()
          if (!sad) return motion.current?.tap()
          // Pressing already squeezed it. A click with no press behind it comes from assistive
          // technology, which gets one squeeze.
          if (event.detail !== 0) return
          motion.current?.press()
          motion.current?.release()
        }}
      >
        {drawing}
      </button>
    </div>
  )
})
