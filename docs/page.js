for (const b of document.querySelectorAll('.copy')) b.onclick = async () => {
  const said = b.querySelector('.copied')
  try { await navigator.clipboard.writeText(b.dataset.copy); said.textContent = 'Copied' } catch { said.textContent = 'Failed' }
  setTimeout(() => { said.textContent = 'Copy' }, 1600)
}

const AI = {
  claude: ['Claude Code, signed in', 'Haiku, Sonnet, Opus or Fable', 'Anthropic, through your own account'],
  codex: ['Codex, signed in', 'The models your account has', 'OpenAI, through your own account'],
  openrouter: ['Your own key', 'Any model you pick', 'That model, through OpenRouter'],
  local: ['Ollama, a free app', 'Qwen is suggested', 'Nowhere'],
}
const fill = (id) => ['need', 'model', 'goes'].forEach((at, i) => { document.getElementById(at).textContent = AI[id][i] })
for (const r of document.querySelectorAll('[name=ai]')) { r.onchange = () => fill(r.value); if (r.checked) fill(r.value) }

// The demo video. Nothing is loaded from YouTube's player until someone presses play.
const film = document.getElementById('film'), youtube = film.dataset.youtube, screen = film.querySelector('.screen')
if (youtube) {
  film.hidden = false
  film.querySelector('img').src = `https://i.ytimg.com/vi/${youtube}/maxresdefault.jpg`
  screen.onclick = () => {
    const player = document.createElement('iframe')
    Object.assign(player, { src: `https://www.youtube-nocookie.com/embed/${youtube}?autoplay=1&rel=0`, title: 'Yours Memory demo', allow: 'autoplay; fullscreen; picture-in-picture' })
    const box = document.createElement('div'); box.className = 'screen'; box.append(player); screen.replaceWith(box)
  }
}

// The picture: something happens in one tool, goes to the middle, and from there to all the others.
const hub = document.getElementById('hub'), pause = document.getElementById('pause')
const SCENES = [
  { from: 'claude', said: 'Always use grams, not cups', got: 'Knows it' },
  { from: 'codex', said: 'Make the buttons blue', got: 'Knows it' },
  { from: 'claude', stop: 'Hit its limit', said: 'Halfway through the save button', got: 'Can continue' },
]
// Seconds within a scene: the words, the way in, the way out, the others have it, all clear.
const SAY = .3, IN = 1.3, OUT = 2.5, TRIP = .8, CLEAR = 5.9, SCENE = 6.4
const nodes = [...hub.querySelectorAll('.node')], core = hub.querySelector('.core'), said = hub.querySelector('.said'), wires = hub.querySelector('.wires')
const SVG = 'http://www.w3.org/2000/svg'
wires.replaceChildren()
const lines = nodes.map(() => wires.appendChild(document.createElementNS(SVG, 'line')))
const parcels = nodes.map(() => { const i = document.createElementNS(SVG, 'image'); i.setAttribute('href', 'mark.svg'); i.setAttribute('width', 28); i.setAttribute('height', 36); return wires.appendChild(i) })
let spots = [], middle = [0, 0], scene = -1
const ease = (x) => (x < .5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2)
function measure() {
  middle = [core.offsetLeft, core.offsetTop]
  spots = nodes.map((n) => [n.offsetLeft, n.offsetTop - n.offsetHeight / 2 + n.firstElementChild.offsetHeight / 2])
  spots.forEach(([x, y], i) => Object.entries({ x1: middle[0], y1: middle[1], x2: x, y2: y }).forEach(([k, v]) => lines[i].setAttribute(k, v)))
}
function draw(t) {
  const now = Math.floor(t / SCENE) % SCENES.length, s = SCENES[now], at = t % SCENE, source = nodes.findIndex((n) => n.dataset.tool === s.from)
  if (now !== scene) {
    scene = now
    said.textContent = s.said
    nodes.forEach((n, i) => { const g = n.lastElementChild; g.textContent = i === source ? s.stop ?? '' : s.got; g.classList.toggle('stop', i === source) })
  }
  const half = said.offsetWidth / 2 + 12, x = nodes[source].offsetLeft
  said.style.left = `${Math.min(hub.clientWidth - half, Math.max(half, x))}px`
  said.style.top = `${nodes[source].offsetTop + nodes[source].offsetHeight / 2 + said.offsetHeight / 2 + (s.stop ? 6 : -20)}px`
  said.classList.toggle('on', at >= SAY && at < CLEAR)
  nodes.forEach((n, i) => {
    const mine = i === source, start = mine ? IN : OUT, k = (at - start) / TRIP, e = ease(Math.min(1, Math.max(0, k)))
    const [a, b] = mine ? [spots[i], middle] : [middle, spots[i]]
    parcels[i].setAttribute('x', a[0] + (b[0] - a[0]) * e - 14); parcels[i].setAttribute('y', a[1] + (b[1] - a[1]) * e - 18)
    parcels[i].style.opacity = k > 0 && k < 1 ? 1 : 0
    n.lastElementChild.classList.toggle('on', at < CLEAR && (mine ? !!s.stop && at >= SAY : k >= 1))
  })
}
measure()
addEventListener('resize', () => { measure(); draw(t) })
document.fonts.ready.then(measure)
// With motion turned off, the finished first scene is simply shown.
const still = matchMedia('(prefers-reduced-motion: reduce)').matches
let t = still ? OUT + TRIP + .5 : 0, last = 0, on = true, visible = false
draw(t)
if (!still) {
  pause.hidden = false
  pause.onclick = () => { on = !on; document.body.classList.toggle('paused', !on); pause.textContent = on ? 'Pause' : 'Play' }
  const tick = (now) => {
    if (on && visible) { t = (t + Math.min(.1, (now - last) / 1000)) % (SCENE * SCENES.length); draw(t) }
    last = now
    if (visible) requestAnimationFrame(tick)
  }
  new IntersectionObserver(([e]) => { const was = visible; visible = e.isIntersecting; if (visible && !was) requestAnimationFrame((n) => { last = n; tick(n) }) }, { threshold: .2 }).observe(hub)
}
