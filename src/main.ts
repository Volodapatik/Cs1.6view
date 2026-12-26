/**
 * The standalone demo page.
 *
 * It is a thin shell around the embeddable widget: a start screen with a file
 * picker and drag-and-drop, and then `createCsViewer` doing all the work. Any
 * site can do the same — see `examples/embed.html`.
 */
import { createCsViewer, type CsViewer, type DemoSource } from './embed/index.ts'

const params = new URLSearchParams(location.search)
const ASSET_BASE = params.get('assets') || './assets'
/** Dropped into `public/demos/` so the page can offer it with one click. */
const BUNDLED_DEMO = params.get('demo') || './demos/demo.dem'

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id)
  if (!found) throw new Error(`Missing element #${id}`)
  return found as T
}

const stage = element('stage')
const startScreen = element('start')
const startError = element('start-error')
const status = element('status')

let viewer: CsViewer | null = null

const mobileStatus = document.getElementById('mobile-status') as HTMLElement | null
function showStatus(message: string, show = true): void {
  status.textContent = message
  status.hidden = !show
  if (mobileStatus) {
    mobileStatus.textContent = message
    mobileStatus.style.display = show && message ? 'block' : 'none'
  }
}

window.addEventListener('error', (event) => {
  showError(`Error: ${event.message}`)
})
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason instanceof Error ? event.reason.message : String(event.reason)
  showError(`Error: ${reason}`)
})

function showError(message: string): void {
  startError.textContent = message
  startError.hidden = false
  startScreen.hidden = false
  stage.hidden = true
  showStatus(message, true)
}

async function open(source: DemoSource, label: string): Promise<void> {
  startError.hidden = true
  startError.textContent = `Selected: ${label}. Loading...`
  startError.hidden = false
  showStatus('')
  startScreen.hidden = false
  stage.hidden = true

  if (!viewer) {
    viewer = createCsViewer(stage, { assets: ASSET_BASE })
    viewer.on('error', (error) => {
      showError(error.message)
    })
  }

  document.title = `${label} — CS Viewer`
  try {
    await viewer.load(source)
    startError.hidden = true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    showError(message)
    throw error
  }
}

const fileInput = element<HTMLInputElement>('file-input')
fileInput.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) {
    showStatus(`Selected: ${file.name} (${(file.size/1024/1024).toFixed(1)} MB). Starting...`)
    void open(file, file.name).catch(() => {})
    input.value = ''
  }
})

document.addEventListener('dragover', (event) => event.preventDefault())
document.addEventListener('drop', (event) => {
  event.preventDefault()
  const file = event.dataTransfer?.files?.[0]
  if (file) {
    showStatus(`Selected: ${file.name}. Loading...`)
    void open(file, file.name).catch(() => {})
  }
})

// Offer the bundled demo if one was placed in public/demos/.
void fetch(BUNDLED_DEMO, { method: 'HEAD' })
  .then((response) => {
    if (!response.ok) return
    const row = element('bundled-row')
    const button = element<HTMLButtonElement>('bundled-button')
    button.addEventListener('click', () => void open(BUNDLED_DEMO, 'Sample match').catch(() => {}))
    row.hidden = false
  })
  .catch(() => {
    /* no bundled demo; the file picker still works */
  })
