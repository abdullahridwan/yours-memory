// "Open book": one tool stops mid-word, you type continue, another one finishes. 15 seconds, silent, loops.
import type { CSSProperties, ReactNode } from 'react'
import { AbsoluteFill, Composition, Img, continueRender, delayRender, staticFile, useCurrentFrame, useVideoConfig } from 'remotion'

if (typeof document !== 'undefined') {
  const wait = delayRender('font')
  const font = new FontFace('Inter', `url(${staticFile('inter.woff2')})`, { weight: '100 900' })
  font.load().then(f => { document.fonts.add(f); continueRender(wait) })
}

export const SECONDS = 15
const INK = '#22160F', MUTED = '#6B6058'
// Every moment of the film, in seconds.
const CUE = { ask: .5, work: 1.4, cut: 4.1, limit: 4.4, move: 6.2, other: 6.6, type: 7.2, picked: 8.4, finish: 9.3, done: 11.6, clear: 13.9 }
const HEADLINES: [string, number, number][] = [
  ["You're mid-task.", .3, 4.1], ['Hit your limit?', 4.4, 6.2], ['Type continue.', 6.5, 11.3], ['Codex finishes it.', 11.6, CUE.clear],
]
const L = 90, M = 960, R = 1830, TOP = 400

const ramp = (t: number, from: number, long: number) => Math.min(1, Math.max(0, (t - from) / long))
const ease = (x: number) => 1 - (1 - x) ** 3
const inOut = (x: number) => (x < .5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2)
const shown = (t: number, from: number, to = CUE.clear) => ease(ramp(t, from, .3)) * (1 - ramp(t, to, .3))
const typed = (text: string, t: number, from: number, to: number) => text.slice(0, Math.round(text.length * ramp(t, from, to - from)))

const Box = ({ x, y, w, h, c, r = 0 }: { x: number; y: number; w: number; h: number; c: string; r?: number }) =>
  <div style={{ position: 'absolute', left: x, top: y, width: w, height: h, background: c, borderRadius: r }} />
const Line = ({ x, y, size = 53, o = 1, color = INK, weight = 500, children, style }: { x: number; y: number; size?: number; o?: number; color?: string; weight?: number; children: ReactNode; style?: CSSProperties }) =>
  <div style={{ position: 'absolute', left: x, top: y, fontSize: size, lineHeight: 1.2, whiteSpace: 'pre', letterSpacing: '-.025em', fontWeight: weight, color, opacity: o, ...style }}>{children}</div>

const ROWS = 'aaaaaaa aaoooaa aobbboa aobbboa aobbboa aaoooaa aaaaaaa aaa.aaa aa...aa'.split(' ')
const PIXEL: Record<string, string> = { a: '#FFAE1F', o: '#EE7A10', b: '#5A2D14' }
const Mark = ({ x, y, u }: { x: number; y: number; u: number }) =>
  <svg style={{ position: 'absolute', left: x, top: y }} width={7 * u} height={9 * u} viewBox="0 0 7 9" shapeRendering="crispEdges">
    {ROWS.flatMap((row, j) => [...row].map((c, i) => PIXEL[c] ? <rect key={`${i}-${j}`} x={i} y={j} width={1} height={1} fill={PIXEL[c]} /> : null))}
  </svg>
const Tool = ({ x, name, icon, size, o }: { x: number; name: string; icon: string; size: number; o: number }) => <div style={{ opacity: o }}>
  <div style={{ position: 'absolute', left: x, top: TOP + 62, width: 72, height: 72, borderRadius: 20, border: '2px solid #E2DBCF', background: '#fff', display: 'grid', placeItems: 'center' }}>
    <Img src={staticFile(icon)} style={{ width: size, height: size }} /></div>
  <Line x={x + 94} y={TOP + 68} size={50} weight={600}>{name}</Line>
</div>
const Bubble = ({ right, o, children }: { right: number; o: number; children: ReactNode }) =>
  <div style={{ position: 'absolute', right: 1920 - right, top: TOP + 172, height: 96, padding: '0 36px', borderRadius: 48, background: '#E8F3FF', display: 'flex', alignItems: 'center', fontSize: 53, letterSpacing: '-.025em', fontWeight: 500, color: INK, whiteSpace: 'pre', opacity: o }}>{children}</div>
const Pill = ({ x, o, dot, text, back, line, children }: { x: number; o: number; dot: string; text: string; back: string; line: string; children: ReactNode }) =>
  <div style={{ position: 'absolute', left: x, top: TOP + 536, height: 96, padding: '0 36px 0 30px', borderRadius: 48, border: `3px solid ${line}`, background: back, color: text, display: 'flex', alignItems: 'center', gap: 20, fontSize: 53, letterSpacing: '-.025em', fontWeight: 500, opacity: o }}>
    <span style={{ width: 22, height: 22, borderRadius: 11, background: dot }} />{children}</div>
const Caret = ({ on, keep = true }: { on: boolean; keep?: boolean }) => !keep ? null : <span style={{ display: 'inline-block', width: 5, height: 50, marginLeft: 5, verticalAlign: -9, background: on ? INK : 'transparent' }} />

function Film() {
  const t = useCurrentFrame() / useVideoConfig().fps
  const lx = L + 60, rx = M + 100
  const first = "The button is in. Next, I'll\nmake it remember what you sa"
  const second = 'Making it remember what\nyou save.'
  // The bookmark sits on the tool that is working, and goes home for the loop.
  const place = inOut(ramp(t, CUE.move, .7)) - inOut(ramp(t, CUE.clear + .1, .8))
  const left = shown(t, CUE.ask), quiet = 1 - .55 * ramp(t, CUE.move, .5)
  const blink = Math.floor(t * 2.5) % 2 === 0
  return <AbsoluteFill style={{ background: '#F4A3A0', fontFamily: 'Inter' }}>
    <Mark x={90} y={64} u={7} />
    <Line x={156} y={70} size={42} weight={600}>Yours Memory</Line>
    {HEADLINES.map(([text, from, to]) => <Line key={text} x={86} y={176} size={148} weight={600} o={shown(t, from, to)} style={{ letterSpacing: '-.05em' }}>{text}</Line>)}

    <Box x={L - 30} y={TOP + 30} w={R - L + 60} h={900} c="#5A2D14" />
    <Box x={L - 15} y={TOP + 15} w={R - L + 30} h={900} c="#D9CDB8" />
    <Box x={L - 8} y={TOP + 8} w={R - L + 16} h={900} c="#EFE6D4" />
    <Box x={L} y={TOP} w={R - L} h={900} c="#FFFFFF" />
    <Box x={M - 14} y={TOP} w={14} h={900} c="#F1ECE2" />
    <Box x={M} y={TOP} w={14} h={900} c="#E6DFD1" />

    <div style={{ opacity: quiet }}>
      <Tool x={lx} name="Claude Code" icon="claude-color.svg" size={48} o={left} />
      <Bubble right={M - 60} o={shown(t, CUE.ask + .3)}>Add a save button.</Bubble>
      <Line x={lx} y={TOP + 342} o={shown(t, CUE.work)} style={{ lineHeight: 1.35 }}>{typed(first, t, CUE.work, CUE.cut)}<Caret on={t < CUE.cut || (t < CUE.limit + .2 && blink)} /></Line>
      <Pill x={lx} o={shown(t, CUE.limit)} dot="#B42318" text="#B42318" back="#FDF1F0" line="#F3C9C4">Hit its limit</Pill>
    </div>

    <Tool x={rx} name="Codex" icon="codex-color.svg" size={62} o={shown(t, CUE.other)} />
    <Bubble right={R - 60} o={shown(t, CUE.type - .1)}>{typed('continue', t, CUE.type, CUE.type + .8)}<Caret on={t < CUE.picked && (t < CUE.type + .8 || blink)} keep={t < CUE.picked} /></Bubble>
    <Line x={rx} y={TOP + 302} size={42} color={MUTED} weight={400} o={shown(t, CUE.picked)}>Picked up from Claude Code</Line>
    <Line x={rx} y={TOP + 366} o={shown(t, CUE.finish)} style={{ lineHeight: 1.35 }}>{typed(second, t, CUE.finish, CUE.done - .4)}<Caret on={t < CUE.done - .4} /></Line>
    <Pill x={rx} o={shown(t, CUE.done)} dot="#2CB552" text="#10742F" back="#EFFAF2" line="#BFE8CB">Done</Pill>

    <Mark x={M - 190 + place * 870} y={TOP - 42} u={18} />
  </AbsoluteFill>
}

export const OpenBook = () => <Composition id="OpenBook" component={Film} width={1920} height={1080} fps={60} durationInFrames={SECONDS * 60} />
