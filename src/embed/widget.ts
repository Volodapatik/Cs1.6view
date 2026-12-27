import DemoWorker from '../demo/worker.ts?worker&inline'
import { deserializeTrack } from '../demo/track.ts'
import { TEAM_CT, TEAM_T, type Replay } from '../demo/replay.ts'
import type { WorkerResponse } from '../demo/worker.ts'
import { Viewer } from '../render/viewer.ts'
import { TEAM_COLORS } from '../render/players.ts'
import type { CameraMode } from '../render/cameraRig.ts'
import { RadarView } from '../render/radar.ts'
import { WIDGET_CSS } from './styles.ts'

export type DemoSource = string | ArrayBuffer | Uint8Array | Blob

export interface CsViewerOptions {
  /** Demo to load immediately: a URL, a `File`/`Blob`, or raw bytes. */
  demo?: DemoSource
  /** Base URL that serves `maps/` and `models/`. Default `/assets`. */
  assets?: string
  /** Start playing as soon as the demo is ready. Default `true`. */
  autoplay?: boolean
  /** Initial camera. Default `'third-person'`. */
  mode?: CameraMode
  /** Player slot to follow. Defaults to the first player in the recording. */
  follow?: number
  /** Seconds into the recording to start at. Default `0`. */
  startTime?: number
  /** Playback rate. Default `1`. */
  speed?: number
  /** Map lighting multiplier. Default `1.1`. */
  brightness?: number
  /**
   * Sound volume, 0 to 1. Default `0.7`; pass `0` to start muted.
   * Playback needs `sound/` served alongside `maps/` and `models/`.
   */
  volume?: number
  /** Show the transport bar. Default `true`. */
  controls?: boolean
  /** Show the team roster and kill feed. Default `true`. */
  roster?: boolean
  /** Draw floating name tags above players. Default `true`. */
  nameTags?: boolean
  /** Handle keyboard shortcuts. Default `true` — turn off if the host page needs the keys. */
  keyboard?: boolean
  /** Initial view: 2D radar or 3D. Default '2d'. */
  view?: '2d' | '3d'
}

export interface ViewerPlayer {
  slot: number
  name: string
  team: number
}

export interface ReplaySummary {
  mapName: string
  hostName: string
  duration: number
  players: ViewerPlayer[]
  kills: number
  rounds: number
}

export interface CsViewerEvents {
  ready: ReplaySummary
  progress: { fraction: number; stage: string }
  error: Error
  timeupdate: number
  play: void
  pause: void
  followchange: number
}

type Handler<K extends keyof CsViewerEvents> = (payload: CsViewerEvents[K]) => void

const DEFAULTS = {
  assets: '/assets',
  autoplay: true,
  mode: 'third-person' as CameraMode,
  startTime: 0,
  speed: 1,
  brightness: 1.1,
  volume: 0.7,
  controls: true,
  roster: true,
  nameTags: true,
  keyboard: true,
  view: '2d' as const
}

/**
 * The embeddable viewer.
 *
 * Everything it renders lives inside a shadow root attached to the host
 * element, so it can be dropped into any page without colliding with that
 * page's styles, ids or class names.
 */
export class CsViewer {
  readonly element: HTMLElement
  private readonly shadow: ShadowRoot
  private readonly options: Required<Omit<CsViewerOptions, 'demo' | 'follow'>> & CsViewerOptions
  private readonly viewer: Viewer
  private readonly radar: RadarView
  private readonly listeners = new Map<string, Set<(payload: never) => void>>()

  private readonly ui: {
    canvas: HTMLCanvasElement
    radarCanvas: HTMLCanvasElement
    loading: HTMLElement
    loadingBar: HTMLElement
    loadingStage: HTMLElement
    error: HTMLElement
    errorText: HTMLElement
    sidebar: HTMLElement
    matchMap: HTMLElement
    matchServer: HTMLElement
    roster: HTMLElement
    feedTitle: HTMLElement
    feed: HTMLElement
    roundsTitle: HTMLElement
    rounds: HTMLElement
    banner: HTMLElement
    controls: HTMLElement
    play: HTMLButtonElement
    time: HTMLElement
    duration: HTMLElement
    scrubber: HTMLInputElement
    speed: HTMLSelectElement
    brightness: HTMLInputElement
    mute: HTMLButtonElement
    volume: HTMLInputElement
    mode: HTMLSelectElement
    follow: HTMLSelectElement
    view2d: HTMLButtonElement
    view3d: HTMLButtonElement
  }

  private replay: Replay | null = null
  private playing = false
  private time = 0
  private rate = 1
  private lastTick = performance.now()
  private lastSidebarSync = -1
  private destroyed = false
  private readonly held = new Set<string>()
  private lastFreeTick = performance.now()
  /** Volume to come back to when unmuting. */
  private mutedFrom = 0.7
  private resizeObserver: ResizeObserver | null = null
  private viewMode: '2d' | '3d' = '2d'

  constructor(element: HTMLElement, options: CsViewerOptions = {}) {
    this.element = element
    this.options = { ...DEFAULTS, ...options }
    this.rate = this.options.speed

    this.shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' })
    this.shadow.replaceChildren()

    const style = document.createElement('style')
    style.textContent = WIDGET_CSS
    this.shadow.append(style)

    this.ui = this.buildDom()
    this.viewer = new Viewer({
      canvas: this.ui.canvas,
      assetBaseUrl: this.options.assets,
      volume: this.options.volume
    })
    this.radar = new RadarView()
    // insert radar canvas before sidebar in DOM (canvas is first)
    this.ui.canvas.parentNode?.insertBefore(this.radar.canvas, this.ui.canvas.nextSibling)
    this.ui.radarCanvas = this.radar.canvas

    this.viewer.showNameTags = this.options.nameTags
    this.viewer.setMode(this.options.mode)
    // The viewer moves the camera off players who leave the world; keep the
    // dropdown, the roster and anything listening in step with it.
    this.viewer.onFollowChange = (slot) => {
      this.ui.follow.value = String(slot)
      this.radar.setFollowSlot(slot)
      this.renderRoster()
      this.emit('followchange', slot)
    }

    this.bindInput()
    this.observeSize()
    this.setView(this.options.view ?? '2d')

    if (options.demo !== undefined) {
      void this.load(options.demo).catch(() => {
        /* surfaced through the error overlay and the 'error' event */
      })
    }
  }

  // --- public API ---------------------------------------------------------

  /** Loads a demo, replacing whatever is playing. Resolves once it is ready. */
  async load(source: DemoSource): Promise<ReplaySummary> {
    const bytes = await this.fetchDemo(source)
    this.showError(null)
    this.setProgress(0, 'Decoding demo')

    const parsed = await this.decode(bytes)
    this.replay = {
      mapName: parsed.mapName,
      hostName: parsed.hostName,
      duration: parsed.duration,
      players: parsed.players.map((player) => ({
        ...player,
        isHltvProxy: false,
        track: deserializeTrack(player.track)
      })),
      models: new Map(parsed.models),
      kills: parsed.kills,
      chat: parsed.chat,
      rounds: parsed.rounds,
      sounds: parsed.sounds
    }

    this.setProgress(0.72, `Loading ${this.replay.mapName} overview`)
    await this.radar.loadOverview(this.options.assets, this.replay.mapName)
    this.radar.setReplay(this.replay)

    this.setProgress(0.82, `Loading ${this.replay.mapName} 3D map`)
    try {
      await this.viewer.loadMap(this.replay.mapName)
    } catch (err) {
      // 3D is optional in 2D mode; keep going.
      console.warn('3D map load failed:', err)
      this.showStatusLikeError(err)
    }

    this.setProgress(0.95, 'Preparing players')
    if (this.options.follow !== undefined) this.viewer.followSlot = this.options.follow
    this.viewer.setReplay(this.replay)
    this.radar.setFollowSlot(this.viewer.followSlot)
    this.viewer.setBrightness(this.options.brightness)
    if (this.viewer.followSlot !== null) this.radar.setFollowSlot(this.viewer.followSlot)

    this.ui.matchMap.textContent = `${this.replay.mapName} · ${this.replay.players.length} players`
    this.ui.matchServer.textContent = this.replay.hostName
    this.ui.duration.textContent = formatTime(this.replay.duration)
    this.fillFollowSelect()

    this.ui.loading.hidden = true
    this.ui.sidebar.hidden = !this.options.roster
    this.ui.controls.hidden = !this.options.controls

    this.time = Math.min(Math.max(this.options.startTime, 0), this.replay.duration)
    this.lastTick = performance.now()
    this.syncTransport(true)
    this.viewer.start(() => this.tick())

    this.handleResize()
    if (this.options.autoplay) this.play()
    else { this.pause(); this.radar.render(this.time) }

    const summary = this.summary()
    this.emit('ready', summary)
    return summary
  }

  play(): void {
    if (!this.replay || this.playing) return
    this.playing = true
    this.lastTick = performance.now()
    this.ui.play.textContent = '❚❚'
    // An AudioContext starts suspended and only a user gesture may resume it.
    // Pressing play is that gesture; calling it earlier is silently ignored.
    this.viewer.audio.resume()
    this.emit('play', undefined as never)
  }

  pause(): void {
    if (!this.playing) return
    this.playing = false
    this.ui.play.textContent = '▶'
    this.viewer.audio.suspend()
    this.emit('pause', undefined as never)
  }

  toggle(): void {
    this.playing ? this.pause() : this.play()
  }

  seek(seconds: number): void {
    if (!this.replay) return
    this.time = Math.min(Math.max(seconds, 0), this.replay.duration)
    // A seek is a cut, not a move: don't sweep the camera across the map.
    this.viewer.rig.reframe()
    this.syncTransport(true)
  }

  setSpeed(rate: number): void {
    this.rate = rate
    this.ui.speed.value = String(rate)
  }

  setMode(mode: CameraMode): void {
    this.viewer.setMode(mode)
    this.ui.mode.value = mode
  }

  setBrightness(value: number): void {
    this.viewer.setBrightness(value)
    this.ui.brightness.value = String(value)
  }

  /** Sound volume, 0 to 1. */
  setVolume(value: number): void {
    this.viewer.audio.setVolume(value)
    this.ui.volume.value = String(value)
    this.ui.mute.textContent = value > 0 ? '🔊' : '🔇'
  }

  follow(slot: number): void {
    this.viewer.setFollow(slot)
    this.radar.setFollowSlot(slot)
    this.ui.follow.value = String(slot)
    this.renderRoster()
    this.emit('followchange', slot)
  }

  players(): ViewerPlayer[] {
    return this.summary().players
  }

  get currentTime(): number {
    return this.time
  }

  get duration(): number {
    return this.replay?.duration ?? 0
  }

  get isPlaying(): boolean {
    return this.playing
  }

  on<K extends keyof CsViewerEvents>(event: K, handler: Handler<K>): () => void {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, (set = new Set()))
    set.add(handler as (payload: never) => void)
    return () => set!.delete(handler as (payload: never) => void)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.pause()
    this.viewer.dispose()
    this.resizeObserver?.disconnect()
    window.removeEventListener('keydown', this.onKeyDown)
    window.removeEventListener('keyup', this.onKeyUp)
    this.listeners.clear()
    this.shadow.replaceChildren()
  }

  // --- internals ----------------------------------------------------------

  private summary(): ReplaySummary {
    const replay = this.replay
    if (!replay) {
      return { mapName: '', hostName: '', duration: 0, players: [], kills: 0, rounds: 0 }
    }
    return {
      mapName: replay.mapName,
      hostName: replay.hostName,
      duration: replay.duration,
      players: replay.players.map((p) => ({ slot: p.slot, name: p.name, team: p.team })),
      kills: replay.kills.length,
      rounds: replay.rounds.length
    }
  }

  private async fetchDemo(source: DemoSource): Promise<ArrayBuffer> {
    if (typeof source === 'string') {
      this.setProgress(0, 'Downloading demo')
      const response = await fetch(source)
      if (!response.ok) {
        const error = new Error(`Could not download ${source} (HTTP ${response.status})`)
        this.showError(error.message)
        this.emit('error', error)
        throw error
      }
      return response.arrayBuffer()
    }
    if (source instanceof Blob) return source.arrayBuffer()
    if (source instanceof Uint8Array) {
      return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer
    }
    return source
  }

  private decode(bytes: ArrayBuffer): Promise<Extract<WorkerResponse, { type: 'done' }>> {
    const worker = new DemoWorker()
    return new Promise<Extract<WorkerResponse, { type: 'done' }>>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const message = event.data
        if (message.type === 'progress') {
          this.setProgress(message.fraction * 0.7, message.stage)
          this.emit('progress', { fraction: message.fraction * 0.7, stage: message.stage })
        } else if (message.type === 'done') {
          resolve(message)
        } else {
          reject(new Error(message.message))
        }
      }
      worker.onerror = (event) => reject(new Error(event.message || 'Demo worker failed'))
      worker.postMessage({ bytes }, [bytes])
    })
      .catch((error: Error) => {
        this.showError(error.message)
        this.emit('error', error)
        throw error
      })
      .finally(() => worker.terminate())
  }

  private tick(): number {
    const now = performance.now()
    const delta = (now - this.lastTick) / 1000
    this.lastTick = now

    if (this.playing && this.replay) {
      this.time += delta * this.rate
      if (this.time >= this.replay.duration) {
        this.time = this.replay.duration
        this.pause()
      }
      this.syncTransport(false)
    }

    if (this.viewMode === '2d') {
      this.radar.render(this.time)
    } else {
      this.stepFreeCamera(now)
    }
    return this.time
  }

  private stepFreeCamera(now: number): void {
    const delta = Math.min((now - this.lastFreeTick) / 1000, 0.1)
    this.lastFreeTick = now
    if (this.viewer.rig.mode !== 'free') return

    const forward = (this.held.has('KeyW') ? 1 : 0) - (this.held.has('KeyS') ? 1 : 0)
    const right = (this.held.has('KeyD') ? 1 : 0) - (this.held.has('KeyA') ? 1 : 0)
    const up = (this.held.has('KeyE') ? 1 : 0) - (this.held.has('KeyQ') ? 1 : 0)
    if (forward || right || up) {
      this.viewer.rig.moveFree(forward, right, up, delta, this.held.has('ShiftLeft') || this.held.has('ShiftRight'))
    }
  }

  private syncTransport(force: boolean): void {
    if (!this.replay) return
    this.ui.time.textContent = formatTime(this.time)
    this.ui.scrubber.value = String(Math.round((this.time / this.replay.duration) * 1000))
    this.emit('timeupdate', this.time)

    // The roster and kill feed change slowly; rebuilding that DOM every frame
    // would cost more than the render does.
    if (force || Math.abs(this.time - this.lastSidebarSync) > 0.4) {
      this.lastSidebarSync = this.time
      this.renderRoster()
      this.renderFeed()
      this.renderRounds()
      this.renderBanner()
    }
    if (this.viewMode === '2d' && force) this.radar.render(this.time)
  }

  private renderRoster(): void {
    if (!this.replay || !this.options.roster) return
    const present = this.viewer.presentPlayers(this.time)
    const groups = new Map<number, typeof present>([
      [TEAM_T, []],
      [TEAM_CT, []],
      [0, []]
    ])
    for (const entry of present) (groups.get(entry.team) ?? groups.get(0)!).push(entry)

    this.ui.roster.replaceChildren()
    for (const [team, label, className] of [
      [TEAM_T, 'Terrorists', 't'],
      [TEAM_CT, 'Counter-Terrorists', 'ct'],
      [0, 'Unassigned', '']
    ] as const) {
      const members = groups.get(team)
      if (!members?.length) continue

      const group = el('div', 'team-group')
      const heading = el('div', `team-label ${className}`)
      heading.textContent = `${label} (${members.length})`
      group.append(heading)

      for (const { player } of members) {
        const row = el('button', 'roster-row' + (player.slot === this.viewer.followSlot ? ' active' : ''))
        ;(row as HTMLButtonElement).type = 'button'
        const dot = el('span', 'dot')
        dot.style.background = `#${(TEAM_COLORS[team] ?? TEAM_COLORS[0]).toString(16).padStart(6, '0')}`
        const name = el('span', 'name')
        name.textContent = player.name
        row.append(dot, name)
        row.addEventListener('click', () => this.follow(player.slot))
        group.append(row)
      }
      this.ui.roster.append(group)
    }
  }

  private renderFeed(): void {
    if (!this.replay || !this.options.roster) return
    // Show kills around current time (previous 20 + next 5) so list is useful.
    const kills = this.replay.kills
    let idx = kills.findIndex((k) => k.time > this.time)
    if (idx === -1) idx = kills.length
    const start = Math.max(0, idx - 20)
    const end = Math.min(kills.length, idx + 5)
    const windowKills = kills.slice(start, end)
    this.ui.feedTitle.hidden = kills.length === 0
    this.ui.feedTitle.textContent = `Kills (${kills.length})`
    this.ui.feed.replaceChildren()
    for (const kill of windowKills) {
      const row = el('div', 'kill-row')
      row.title = 'Jump to this kill'
      const kt = el('span', 'ktime')
      kt.textContent = formatTime(kill.time)
      const attacker = el('span', 'who')
      attacker.textContent = kill.attacker
      const victim = el('span', 'who')
      victim.textContent = kill.victim
      row.append(kt, attacker, ` ${kill.weapon} → `, victim)
      if (kill.headshot) {
        const hs = el('span', 'hs')
        hs.textContent = ' HS'
        row.append(hs)
      }
      row.addEventListener('click', () => this.seek(Math.max(0, kill.time - 2)))
      this.ui.feed.append(row)
    }
  }

  private renderRounds(): void {
    if (!this.replay || !this.options.roster) return
    const rounds = this.replay.rounds
    this.ui.roundsTitle.hidden = rounds.length === 0
    this.ui.roundsTitle.textContent = `Rounds (${rounds.length})`
    // find current round
    let current = -1
    for (let i = 0; i < rounds.length; i++) if (rounds[i].time <= this.time) current = i
    this.ui.rounds.replaceChildren()
    // show a window around current round
    const start = Math.max(0, current - 4)
    const end = Math.min(rounds.length, Math.max(current + 6, 10))
    for (let i = start; i < end; i++) {
      const r = rounds[i]
      const row = el('div', 'round-row' + (i === current ? ' active' : ''))
      const t = el('span', 'rtime')
      t.textContent = formatTime(r.time)
      const label = el('span')
      label.textContent = r.label
      row.append(t, label)
      row.addEventListener('click', () => this.seek(r.time))
      this.ui.rounds.append(row)
    }
  }

  private renderBanner(): void {
    if (!this.replay) return
    const marker = [...this.replay.rounds]
      .reverse()
      .find((r) => r.time <= this.time && r.time > this.time - 6)
    this.ui.banner.textContent = marker?.label ?? ''
    this.ui.banner.classList.toggle('show', Boolean(marker))
  }

  private fillFollowSelect(): void {
    if (!this.replay) return
    this.ui.follow.replaceChildren()
    for (const player of this.replay.players) {
      const option = document.createElement('option')
      option.value = String(player.slot)
      option.textContent = player.name
      this.ui.follow.append(option)
    }
    if (this.viewer.followSlot !== null) this.ui.follow.value = String(this.viewer.followSlot)
  }

  private setProgress(fraction: number, stage: string): void {
    this.ui.loading.hidden = false
    this.ui.loadingBar.style.width = `${Math.round(fraction * 100)}%`
    this.ui.loadingStage.textContent = stage
  }

  private showError(message: string | null): void {
    if (message === null) {
      this.ui.error.hidden = true
      return
    }
    this.ui.loading.hidden = true
    this.ui.errorText.textContent = message
    this.ui.error.hidden = false
  }

  private emit<K extends keyof CsViewerEvents>(event: K, payload: CsViewerEvents[K]): void {
    for (const handler of this.listeners.get(event) ?? []) (handler as Handler<K>)(payload)
  }

  private observeSize(): void {
    this.resizeObserver = new ResizeObserver(() => this.handleResize())
    this.resizeObserver.observe(this.element)
  }

  private handleResize(): void {
    this.viewer.resize()
    const rect = this.element.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.radar.resize(rect.width, rect.height, dpr)
    this.radar.render(this.time)
  }

  private showStatusLikeError(err: unknown): void {
    // Non-fatal in 2D mode: show in console only.
    void err
  }

  setView(mode: '2d' | '3d'): void {
    this.viewMode = mode
    const is2d = mode === '2d'
    this.ui.radarCanvas.hidden = !is2d
    this.ui.canvas.hidden = is2d
    this.ui.view2d.classList.toggle('active', is2d)
    this.ui.view3d.classList.toggle('active', !is2d)
    // In 2D mode hide 3D-only controls clutter.
    this.ui.mode.parentElement!.style.display = is2d ? 'none' : ''
    this.ui.brightness.parentElement!.style.display = is2d ? 'none' : ''
    if (is2d) this.radar.render(this.time)
    else this.viewer.resize()
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!this.options.keyboard || !this.replay) return
    // Only steal keys while the pointer is over the widget, so a page with
    // several viewers (or a form) keeps behaving sanely.
    if (!this.element.matches(':hover')) return

    this.held.add(event.code)
    switch (event.code) {
      case 'Space': event.preventDefault(); this.toggle(); break
      case 'ArrowLeft': this.seek(this.time - 5); break
      case 'ArrowRight': this.seek(this.time + 5); break
      case 'Comma': this.cyclePlayer(-1); break
      case 'Period': this.cyclePlayer(1); break
      case 'Digit1': this.setMode('third-person'); break
      case 'Digit2': this.setMode('eye'); break
      case 'Digit3': this.setMode('free'); break
      default:
    }
  }

  private onKeyUp = (event: KeyboardEvent): void => {
    this.held.delete(event.code)
  }

  private cyclePlayer(direction: number): void {
    if (!this.replay?.players.length) return
    const slots = this.replay.players.map((p) => p.slot)
    const at = slots.indexOf(this.viewer.followSlot ?? slots[0])
    this.follow(slots[(at + direction + slots.length) % slots.length])
  }

  private bindInput(): void {
    const canvas = this.ui.canvas
    let dragging = false

    // With `autoplay` on nobody ever presses play, so the AudioContext would
    // stay suspended for the whole match. Any interaction with the widget is a
    // good enough gesture to start it.
    const wake = () => this.viewer.audio.resume()
    this.shadow.addEventListener('pointerdown', wake)
    this.shadow.addEventListener('keydown', wake)

    canvas.addEventListener('pointerdown', (event) => {
      dragging = true
      canvas.setPointerCapture(event.pointerId)
    })
    const stop = (event: PointerEvent) => {
      dragging = false
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    }
    canvas.addEventListener('pointerup', stop)
    canvas.addEventListener('pointercancel', stop)
    canvas.addEventListener('pointermove', (event) => {
      if (!dragging) return
      const yaw = event.movementX * 0.005
      const pitch = event.movementY * 0.005
      if (this.viewer.rig.mode === 'free') this.viewer.rig.lookFree(yaw, pitch)
      else this.viewer.rig.orbit(yaw, pitch)
    })
    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault()
        this.viewer.rig.zoom(event.deltaY * 0.0012)
      },
      { passive: false }
    )

    this.ui.play.addEventListener('click', () => this.toggle())
    this.ui.scrubber.addEventListener('input', () => {
      if (!this.replay) return
      this.seek((Number(this.ui.scrubber.value) / 1000) * this.replay.duration)
    })
    this.ui.speed.addEventListener('change', () => this.setSpeed(Number(this.ui.speed.value)))
    this.ui.brightness.addEventListener('input', () =>
      this.viewer.setBrightness(Number(this.ui.brightness.value))
    )
    this.ui.volume.addEventListener('input', () => this.setVolume(Number(this.ui.volume.value)))
    this.ui.mute.addEventListener('click', () => {
      // Remember the level so unmuting restores it rather than guessing.
      if (this.viewer.audio.volume > 0) {
        this.mutedFrom = this.viewer.audio.volume
        this.setVolume(0)
      } else {
        this.setVolume(this.mutedFrom)
      }
    })
    this.ui.mode.addEventListener('change', () => this.setMode(this.ui.mode.value as CameraMode))
    this.ui.follow.addEventListener('change', () => this.follow(Number(this.ui.follow.value)))
    this.ui.view2d.addEventListener('click', () => this.setView('2d'))
    this.ui.view3d.addEventListener('click', () => this.setView('3d'))

    window.addEventListener('keydown', this.onKeyDown)
    window.addEventListener('keyup', this.onKeyUp)
  }

  private buildDom(): CsViewer['ui'] {
    const canvas = document.createElement('canvas')
    canvas.className = 'scene-canvas'

    const loadingBar = el('div')
    const progress = el('div', 'progress')
    progress.append(loadingBar)
    const loadingStage = el('h2')
    loadingStage.textContent = 'Loading'
    const loadingPanel = el('div', 'panel')
    loadingPanel.append(loadingStage, progress)
    const loading = el('div', 'overlay')
    loading.hidden = true
    loading.append(loadingPanel)

    const errorText = el('p', 'error-text')
    const errorTitle = el('h2')
    errorTitle.textContent = 'Could not play this demo'
    const errorPanel = el('div', 'panel')
    errorPanel.append(errorTitle, errorText)
    const error = el('div', 'overlay')
    error.hidden = true
    error.append(errorPanel)

    const matchMap = el('div', 'match-map')
    matchMap.textContent = '—'
    const matchServer = el('div', 'match-server')
    const roster = el('div')
    const roundsTitle = el('div', 'section-title')
    roundsTitle.textContent = 'Rounds'
    roundsTitle.hidden = true
    const rounds = el('div')
    const feedTitle = el('div', 'section-title')
    feedTitle.textContent = 'Kills'
    feedTitle.hidden = true
    const feed = el('div')
    const sidebar = el('aside', 'sidebar')
    sidebar.hidden = true
    sidebar.append(matchMap, matchServer, roster, roundsTitle, rounds, feedTitle, feed)

    const banner = el('div', 'banner')
    const hud = el('div', 'hud')
    hud.append(banner)

    const play = el('button', 'icon-button') as HTMLButtonElement
    play.type = 'button'
    play.textContent = '▶'
    play.title = 'Play / pause'
    const time = el('span', 'time')
    time.textContent = '0:00'
    const duration = el('span', 'time')
    duration.textContent = '0:00'
    const scrubber = el('input', 'scrubber') as HTMLInputElement
    scrubber.type = 'range'
    scrubber.min = '0'
    scrubber.max = '1000'
    scrubber.value = '0'

    const speed = select(['0.25', '0.5', '1', '2', '4', '8'], String(this.options.speed), (v) => `${v}×`)
    const mode = select(['third-person', 'eye', 'free'], this.options.mode, (v) =>
      v === 'third-person' ? 'Third person' : v === 'eye' ? 'Player eyes' : 'Free camera'
    )
    const follow = document.createElement('select')

    const view2d = el('button') as HTMLButtonElement
    view2d.type = 'button'
    view2d.textContent = '2D'
    view2d.className = 'active'
    const view3d = el('button') as HTMLButtonElement
    view3d.type = 'button'
    view3d.textContent = '3D'
    const viewToggle = el('div', 'view-toggle')
    viewToggle.append(view2d, view3d)

    // GoldSrc maps bake their own lighting, and night maps like de_inferno are
    // genuinely dark. The engine had a gamma slider; so does this.
    const brightness = el('input', 'brightness') as HTMLInputElement
    brightness.type = 'range'
    brightness.min = '0.5'
    brightness.max = '3'
    brightness.step = '0.1'
    brightness.value = String(this.options.brightness)
    brightness.title = 'Brightness'

    const mute = el('button', 'icon-button') as HTMLButtonElement
    mute.type = 'button'
    mute.textContent = this.options.volume > 0 ? '🔊' : '🔇'
    mute.title = 'Mute / unmute'
    const volume = el('input', 'brightness') as HTMLInputElement
    volume.type = 'range'
    volume.min = '0'
    volume.max = '1'
    volume.step = '0.05'
    volume.value = String(this.options.volume)
    volume.title = 'Volume'

    const controls = el('footer', 'controls')
    controls.hidden = true
    controls.append(
      play,
      time,
      scrubber,
      duration,
      mute,
      volume,
      labelled('Speed', speed, true),
      labelled('Light', brightness, true),
      labelled('Camera', mode, false),
      labelled('View', viewToggle, false),
      labelled('Follow', follow, true)
    )

    const radarCanvas = document.createElement('canvas') // placeholder, real one created by RadarView
    this.shadow.append(canvas, sidebar, hud, controls, loading, error)

    return {
      canvas, radarCanvas, loading, loadingBar, loadingStage, error, errorText,
      sidebar, matchMap, matchServer, roster, feedTitle, feed, roundsTitle, rounds, banner,
      controls, play, time, duration, scrubber, speed, brightness, mute, volume, mode, follow,
      view2d, view3d
    }
  }
}

// --- small DOM helpers ----------------------------------------------------

function el(tag: string, className = ''): HTMLElement {
  const node = document.createElement(tag)
  if (className) node.className = className
  return node
}

function select(values: string[], selected: string, label: (value: string) => string): HTMLSelectElement {
  const node = document.createElement('select')
  for (const value of values) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label(value)
    if (value === selected) option.selected = true
    node.append(option)
  }
  return node
}

function labelled(text: string, control: HTMLElement, optional: boolean): HTMLElement {
  const label = el('label', 'control' + (optional ? ' optional' : ''))
  label.append(text, control)
  return label
}

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
