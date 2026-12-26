// "Hub": something happens in one tool, goes to Yours Memory, and from there to all the others. Silent, loops.
// Drawn twice, square for computers and tall for phones, so the words stay readable on both.
import { AbsoluteFill, Composition, Img, staticFile, useCurrentFrame } from 'remotion'

const FPS = 30, INK = '#22160F', BLUE = '#9CCBFF'
const SCENES = [
  { from: 0, said: 'Always use grams, not cups', got: 'Knows it' },
  { from: 1, said: 'Make the buttons blue', got: 'Knows it' },
  { from: 0, stop: 'Hit its limit', said: 'Save button is half done', got: 'Can continue' },
]
// Seconds within a scene: the words, the way in, the way out, all clear.
const SAY = .2, IN = 1.1, OUT = 2.1, TRIP = .8, CLEAR = 5, SCENE = 5.4
const TOTAL = Math.round(SCENE * SCENES.length * FPS)
// The first frame is a finished scene, so a video that has not started yet still explains itself.
const START = 3.4
const TOOLS = [
  { name: 'Claude Code', icon: 'claude-color.svg', size: .58 }, { name: 'Codex', icon: 'codex-color.svg', size: .82 },
  { name: 'Antigravity', icon: 'antigravity-color.svg', size: .58 }, { name: 'Hermes', icon: 'hermesagent.svg', size: .66 }, { name: 'Mistral Vibe', icon: 'mistral-color.svg', size: .58 },
]
// Places are the middle of each icon.
const LAYOUTS = {
  HubWide: { w: 640, h: 640, orb: 82, text: 18, core: [320, 350], mark: 9, spots: [[112, 170], [528, 170], [320, 72], [140, 494], [500, 494]], bubble: 206 },
  HubTall: { w: 375, h: 600, orb: 66, text: 16, core: [187.5, 374], mark: 6, spots: [[80, 150], [295, 150], [187.5, 52], [80, 492], [295, 492]], bubble: 142 },
}
const ramp = (t: number, from: number, long: number) => Math.min(1, Math.max(0, (t - from) / long))
const inOut = (x: number) => (x < .5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2)
const shown = (t: number, from: number) => ramp(t, from, .25) * (1 - ramp(t, CLEAR, .3))

function Hub({ layout }: { layout: keyof typeof LAYOUTS }) {
  const { w, orb, text, core, mark, spots, bubble } = LAYOUTS[layout]
  const all = (useCurrentFrame() / FPS + START) % (SCENE * SCENES.length)
  const scene = SCENES[Math.floor(all / SCENE)]!, t = all % SCENE
  const [cx, cy] = core as [number, number]
  const pill = { padding: '3px 12px', borderRadius: 14, fontSize: text - 2, fontWeight: 550, whiteSpace: 'nowrap' as const }
  return <AbsoluteFill style={{ background: BLUE, fontFamily: 'Inter', letterSpacing: '-.02em', color: INK }}>
    <div style={{ position: 'absolute', width: w, height: LAYOUTS[layout].h, transformOrigin: '0 0', transform: 'scale(2)' }}>
      <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
        {spots.map(([x, y], i) => <line key={i} x1={cx} y1={cy} x2={x} y2={y} stroke="#fff" strokeWidth={3} />)}
      </svg>
      {TOOLS.map((tool, i) => {
        const [x, y] = spots[i]!, source = i === scene.from
        const label = source ? scene.stop : scene.got
        const o = source ? shown(t, SAY) : shown(t, OUT + TRIP)
        return <div key={tool.name} style={{ position: 'absolute', left: x! - 100, top: y! - orb / 2, width: 200, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
          <div style={{ width: orb, height: orb, borderRadius: orb * .28, background: '#fff', display: 'grid', placeItems: 'center' }}><Img src={staticFile(tool.icon)} style={{ width: orb * tool.size, height: orb * tool.size }} /></div>
          <div style={{ marginTop: 7, padding: '0 8px', background: BLUE, fontSize: text, lineHeight: 1.4, fontWeight: 600, whiteSpace: 'nowrap' }}>{tool.name}</div>
          {label && <div style={{ ...pill, marginTop: 4, opacity: o, background: source ? '#FDF1F0' : '#EFFAF2', color: source ? '#B42318' : '#10742F' }}>{label}</div>}
          {source && <div style={{ marginTop: 6, maxWidth: bubble, padding: '9px 15px', borderRadius: 18, background: INK, color: '#fff', fontSize: text, lineHeight: 1.3, textWrap: 'balance', opacity: shown(t, SAY) }}>{scene.said}</div>}
        </div>
      })}
      {spots.map(([x, y], i) => {
        const source = i === scene.from, k = ramp(t, source ? IN : OUT, TRIP), e = source ? 1 - inOut(k) : inOut(k)
        return k > 0 && k < 1 && <Img key={i} src={staticFile('mark.svg')} style={{ position: 'absolute', width: 35, height: 45, left: cx + (x! - cx) * e - 17.5, top: cy + (y! - cy) * e - 22.5 }} />
      })}
      <div style={{ position: 'absolute', left: cx, top: cy, transform: 'translate(-50%, -50%)', padding: `${mark * 2.4}px ${mark * 2.6}px ${mark * 2}px`, borderRadius: 24, background: '#fff', display: 'grid', justifyItems: 'center', gap: mark * 1.2, fontSize: text, lineHeight: 1.3, fontWeight: 600, whiteSpace: 'nowrap' }}>
        <Img src={staticFile('mark.svg')} style={{ width: mark * 7, height: mark * 9 }} />Yours Memory
      </div>
    </div>
  </AbsoluteFill>
}

export const Hubs = () => <>{(Object.keys(LAYOUTS) as (keyof typeof LAYOUTS)[]).map((id) =>
  <Composition key={id} id={id} component={Hub} defaultProps={{ layout: id }} width={LAYOUTS[id].w * 2} height={LAYOUTS[id].h * 2} fps={FPS} durationInFrames={TOTAL} />)}</>
