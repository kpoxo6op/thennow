import { align, type Archive } from "./align"
import type { Gray, LineCheck } from "./line-check"
import { corroborated } from "./line-feedback"
import { localMatcherReady } from "./local-matcher"
import type { Match } from "./match"
import { grayOf, loadImage } from "./pixels"
import type { ReferenceLines } from "./reference-lines"
import type { VideoPass } from "./video-pass"

export type SelectedFrame = {
  canvas: HTMLCanvasElement
  time: number
  landmarks: boolean
}
type Candidate = {
  time: number
  corners: number
  sharp: number
  displacement: number
}

// A match on one storefront must not conceal a jumping foreground. Measure the
// median archive-to-frame displacement in each populated quadrant, then use the worst.
function displacement(matches: Match[], aspect: number) {
  const quadrants: number[][] = [[], [], [], []]
  for (const [x, y, u, v] of matches)
    quadrants[Number(x >= 0.5) + 2 * Number(y >= 0.5)].push(
      Math.hypot(u - x, (v - y) * aspect)
    )
  const medians = quadrants
    .filter((q) => q.length >= 3)
    .map((q) => q.sort((a, b) => a - b)[Math.floor(q.length / 2)])
  return medians.length >= 3 ? Math.max(...medians) : Infinity
}

function prefer(a: Candidate, b: Candidate) {
  return (
    Number(b.corners >= 2) - Number(a.corners >= 2) ||
    a.displacement - b.displacement ||
    b.corners - a.corners ||
    b.sharp - a.sharp
  )
}

export async function selectPassFrame(
  pass: VideoPass,
  guide: ReferenceLines | null,
  archive: Archive | null,
  signal: AbortSignal
): Promise<SelectedFrame> {
  const player = document.createElement("video")
  player.muted = true
  player.playsInline = true
  const src = URL.createObjectURL(pass.blob)
  let worker: Worker | undefined
  const wait = (target: EventTarget, type: string, start: () => void) =>
    new Promise<Event>((resolve, reject) => {
      signal.throwIfAborted()
      const cleanup = () => {
        target.removeEventListener(type, ready)
        target.removeEventListener("error", fail)
        signal.removeEventListener("abort", fail)
        clearTimeout(timer)
      }
      const ready = (e: Event) => {
        cleanup()
        resolve(e)
      }
      const fail = () => {
        cleanup()
        reject(new Error("Frame analysis unavailable"))
      }
      const timer = setTimeout(fail, 3000)
      target.addEventListener(type, ready)
      target.addEventListener("error", fail)
      signal.addEventListener("abort", fail, { once: true })
      try {
        start()
      } catch {
        fail()
      }
    })
  const seek = async (time: number) => {
    signal.throwIfAborted()
    if (player.seeking || Math.abs(player.currentTime - time) > 0.001)
      await wait(player, "seeked", () => {
        player.currentTime = time
      })
    if (player.readyState < 2 || Math.abs(player.currentTime - time) > 0.12)
      throw new Error("Frame not decoded")
  }
  try {
    await wait(player, "loadeddata", () => {
      player.src = src
      player.load()
    })
    const width = 256,
      height = Math.round(width * pass.aspect)
    if (guide) {
      try {
        const reference = await grayOf(
          await loadImage(guide.image),
          width,
          height
        )
        if (reference) {
          worker = new Worker(new URL("./line-worker.ts", import.meta.url), {
            type: "module",
          })
          worker.postMessage({ archive: reference, guide })
        }
      } catch {
        /* The matcher and detail ranking can operate without traces. */
      }
    }
    const duration = Math.min(
      pass.seconds,
      Number.isFinite(player.duration) ? player.duration : pass.seconds
    )
    // Visit the midpoint, quarters, then eighths. Keep a candidate from each
    // third so a slower phone still compares different parts of the pass.
    const thirds: (Candidate | undefined)[] = []
    const until = performance.now() + 6000
    for (
      let slices = 1;
      (slices === 1 || duration / slices >= 0.35) && performance.now() < until;
      slices *= 2
    ) {
      for (let i = 0; i < slices && performance.now() < until; i++) {
        const time = (duration * (i + 0.5)) / slices
        await seek(time)
        const live = await grayOf(player, width, height)
        if (!live) continue
        const candidate = {
          time,
          sharp: detail(live),
          corners: 0,
          displacement: Infinity,
        }
        if (worker && guide) {
          const active = worker
          try {
            const event = await wait(active, "message", () =>
              active.postMessage(
                {
                  live,
                  crop: { cx: width / 2, cy: height / 2, width, rotation: 0 },
                  recognized: false,
                },
                [live.data.buffer]
              )
            )
            const check = (event as MessageEvent<LineCheck>).data
            const conflict = check.lines.some(
              (l) => l.distinctive && l.state === "off"
            )
            if (!conflict && corroborated(check, guide, pass.aspect))
              candidate.corners = new Set(
                check.lines
                  .filter((l) => l.distinctive && l.state === "on")
                  .map((l) => guide.features[l.index].corner)
                  .filter(Boolean)
              ).size
          } catch {
            signal.throwIfAborted()
            worker.terminate()
            worker = undefined
          }
        }
        const index = Math.min(2, Math.floor((3 * time) / duration))
        const former = thirds[index]
        if (!former || prefer(candidate, former) < 0) thirds[index] = candidate
      }
    }
    const candidates = thirds.filter((c): c is Candidate => !!c)
    if (!candidates.length) throw new Error("No decoded video frame")
    if (archive && localMatcherReady()) {
      const budget = new AbortController()
      const stop = () => budget.abort()
      const clock = setTimeout(stop, 6500)
      signal.addEventListener("abort", stop, { once: true })
      try {
        for (const c of candidates.sort(prefer)) {
          if (budget.signal.aborted) break
          await seek(c.time)
          const fit = await align(
            archive,
            player,
            { width: player.videoWidth, height: player.videoHeight },
            budget.signal,
            { server: false }
          ).catch(() => null)
          if (fit) c.displacement = displacement(fit.matches, pass.aspect)
        }
      } finally {
        clearTimeout(clock)
        signal.removeEventListener("abort", stop)
      }
    }
    const best = candidates.sort(prefer)[0]
    await seek(best.time)
    const canvas = document.createElement("canvas")
    canvas.width = player.videoWidth
    canvas.height = player.videoHeight
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Canvas unavailable")
    ctx.drawImage(player, 0, 0)
    return { canvas, time: best.time, landmarks: best.corners >= 2 }
  } finally {
    worker?.terminate()
    player.removeAttribute("src")
    player.load()
    URL.revokeObjectURL(src)
  }
}

function detail({ width, height, data }: Gray) {
  const edges = [0, 0, 0, 0],
    counts = [0, 0, 0, 0]
  for (let y = 1; y < height - 1; y += 2)
    for (let x = 1; x < width - 1; x += 2) {
      const i = y * width + x,
        q = Number(x >= width / 2) + 2 * Number(y >= height / 2)
      edges[q] += Math.abs(
        4 * data[i] -
          data[i - 1] -
          data[i + 1] -
          data[i - width] -
          data[i + width]
      )
      counts[q]++
    }
  const sorted = edges.map((v, i) => v / counts[i]).sort((a, b) => a - b)
  return (sorted[1] + sorted[2]) / 2
}
