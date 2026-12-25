import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import './tokens.css'
import './app.css'
import './views.css'
import './log.css'
import { signIn } from './api.ts'
import { App } from './App.tsx'

signIn()
// Pasting a new link into this tab only changes the hash.
addEventListener('hashchange', signIn)

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
