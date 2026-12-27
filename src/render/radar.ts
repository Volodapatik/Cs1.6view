import { teamAt, type Replay, type ReplayPlayer } from '../demo/replay.ts'
import { samplePlayer, createPose, TEAM_COLORS } from './players.ts'
import type { PlayerPose } from './players.ts'

export interface OverviewMeta {
  image: string
  minX: number
  maxX: number
  minY: number
  maxY: number
}

interface LoadedOverview {
  image: HTMLImageElement
  meta: OverviewMeta
}

const POSE: PlayerPose = createPose()

export class RadarView {
  readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private overview: LoadedOverview | null = null
  private overviewFailed = false
  private replay: Replay | null = null
  private followSlot: number | null = null
  private showNames = true

  constructor() {
    this.canvas = document.createElement('canvas')
    this.canvas.className = 'radar-canvas'
    const ctx = this.canvas.getContext('2d')
    if (!ctx) throw new Error('2D canvas not supported')
    this.ctx = ctx
  }

  setReplay(replay: Replay | null): void {
    this.replay = replay
  }

  setFollowSlot(slot: number | null): void {
    this.followSlot = slot
  }

  setShowNames(show: boolean): void {
    this.showNames = show
  }

  async loadOverview(assetBaseUrl: string, mapName: string): Promise<void> {
    this.overview = null
    this.overviewFailed = false
    const metaUrl = `${assetBaseUrl}/maps/${mapName}.overview.json`
    try {
      const res = await fetch(metaUrl)
      if (!res.ok) throw new Error(String(res.status))
      const meta = (await res.json()) as OverviewMeta
      const img = await loadImage(resolveUrl(meta.image, metaUrl))
      this.overview = { image: img, meta }
    } catch (err) {
      console.warn('Radar overview unavailable:', err)
      this.overviewFailed = true
    }
  }

  resize(width: number, height: number, dpr: number): void {
    const w = Math.max(1, Math.floor(width * dpr))
    const h = Math.max(1, Math.floor(height * dpr))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
  }

  render(time: number): void {
    const { ctx, canvas } = this
    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = '#11161c'
    ctx.fillRect(0, 0, w, h)

    const ov = this.overview
    if (!ov) {
      ctx.fillStyle = '#a8b3c2'
      ctx.font = `${Math.round(14 * (window.devicePixelRatio || 1))}px system-ui, sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(
        this.overviewFailed ? 'No 2D overview for this map (3D mode still available).' : 'Loading map overview…',
        w / 2,
        h / 2
      )
      // Still draw players in world coords if we have bounds guess? skip.
      if (!ov) this.drawPlayersOnly(time, w, h)
      return
    }

    const { image, meta } = ov
    const pad = 16 * (window.devicePixelRatio || 1)
    const availW = w - pad * 2
    const availH = h - pad * 2
    const scale = Math.min(availW / image.width, availH / image.height)
    const dw = image.width * scale
    const dh = image.height * scale
    const ox = (w - dw) / 2
    const oy = (h - dh) / 2
    
    ctx.save()
    ctx.globalAlpha = 0.95
    ctx.drawImage(image, ox, oy, dw, dh)
    ctx.restore()

    // border
    ctx.strokeStyle = 'rgba(255,255,255,0.12)'
    ctx.lineWidth = Math.max(1, (window.devicePixelRatio || 1))
    ctx.strokeRect(ox, oy, dw, dh)

    this.drawPlayers(time, meta, ox, oy, dw, dh)
  }

  private worldToCanvas(x: number, y: number, meta: OverviewMeta, ox: number, oy: number, dw: number, dh: number): [number, number] {
    const px = ((x - meta.minX) / (meta.maxX - meta.minX)) * dw + ox
    const py = ((meta.maxY - y) / (meta.maxY - meta.minY)) * dh + oy
    return [px, py]
  }

  private drawPlayers(time: number, meta: OverviewMeta, ox: number, oy: number, dw: number, dh: number): void {
    if (!this.replay) return
    const dpr = window.devicePixelRatio || 1
    const ctx = this.ctx
    const players: Array<{ player: ReplayPlayer; pose: PlayerPose; team: number; x: number; y: number }> = []

    for (const player of this.replay.players) {
      samplePlayer(player, time, POSE)
      if (!POSE.present) continue
      // Quake position back from three-space: viewer stores quake coords in track but samplePlayer writes three.js position.
      // We need quake coords. samplePlayer sets position as quakeToVector(x,y,z).
      // Easier to read from track directly. But we can inverse: threeToQuake.
      const qx = POSE.position.x
      const qy = -POSE.position.z
      const [cx, cy] = this.worldToCanvas(qx, qy, meta, ox, oy, dw, dh)
      const team = teamAt(player, time)
      players.push({ player, pose: { ...POSE, position: POSE.position.clone() }, team, x: cx, y: cy })
    }

    // Draw non-followed first, followed last.
    players.sort((a, b) => (a.player.slot === this.followSlot ? 1 : 0) - (b.player.slot === this.followSlot ? 1 : 0))

    for (const { player, pose, team, x, y } of players) {
      const color = colorHex(TEAM_COLORS[team] ?? TEAM_COLORS[0])
      const isFollowed = player.slot === this.followSlot
      const r = (isFollowed ? 6 : 5) * dpr

      // view direction
      const yaw = (pose.yaw * Math.PI) / 180
      const dx = Math.cos(yaw)
      const dy = -Math.sin(yaw)
      ctx.beginPath()
      ctx.moveTo(x, y)
      ctx.lineTo(x + dx * r * 2.4, y + dy * r * 2.4)
      ctx.strokeStyle = color
      ctx.lineWidth = 2 * dpr
      ctx.stroke()

      // dot
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()
      ctx.strokeStyle = isFollowed ? '#ffffff' : 'rgba(0,0,0,0.75)'
      ctx.lineWidth = (isFollowed ? 2 : 1.5) * dpr
      ctx.stroke()

      // name
      if (this.showNames) {
        ctx.font = `${isFollowed ? 'bold ' : ''}${Math.round(11 * dpr)}px system-ui, sans-serif`
        ctx.textAlign = 'left'
        ctx.textBaseline = 'bottom'
        const label = player.name || `#${player.slot}`
        const tx = x + r + 4 * dpr
        const ty = y - r - 2 * dpr
        ctx.lineWidth = 3 * dpr
        ctx.strokeStyle = 'rgba(0,0,0,0.85)'
        ctx.strokeText(label, tx, ty)
        ctx.fillStyle = isFollowed ? '#ffffff' : '#e6edf5'
        ctx.fillText(label, tx, ty)
      }
    }

    // legend / count
    const alive = players.length
    ctx.font = `${Math.round(11 * dpr)}px system-ui, sans-serif`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.fillStyle = 'rgba(255,255,255,0.75)'
    ctx.fillText(`Alive: ${alive}`, ox + 8 * dpr, oy + 8 * dpr)
  }

  private drawPlayersOnly(time: number, w: number, h: number): void {
    // No overview metadata; show nothing meaningful (fallback handled by message).
    void time; void w; void h;
  }
}

function colorHex(n: number): string {
  return `#${n.toString(16).padStart(6, '0')}`
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`Failed to load image: ${src}`))
    img.src = src
  })
}

function resolveUrl(path: string, base: string): string {
  try {
    return new URL(path, base).toString()
  } catch {
    // base might be relative; resolve against document
    try {
      const absBase = new URL(base, location.href).toString()
      return new URL(path, absBase).toString()
    } catch {
      return path
    }
  }
}
