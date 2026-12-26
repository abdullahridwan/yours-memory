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

// The picture is a video that plays by itself. This only adds a way to stop it, for it and the strip below.
const hub = document.getElementById('hub'), pause = document.getElementById('pause')
const play = (on) => {
  if (on) hub.play().catch(() => {}); else hub.pause()
  document.body.classList.toggle('paused', !on)
  pause.textContent = on ? 'Pause' : 'Play'
}
let on = !matchMedia('(prefers-reduced-motion: reduce)').matches
pause.hidden = false
pause.onclick = () => play(on = !on)
play(on)
