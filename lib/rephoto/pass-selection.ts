import { align, prepareArchive, type Archive } from "./align"
import { releaseCanvas } from "./crop"
import type { Gray, LineCheck } from "./line-check"
import { corroborated } from "./line-feedback"
import { localMatcherReady } from "./local-matcher"
import type { Match } from "./match"
import { loadImage } from "./pixels"
import type { ReferenceLines } from "./reference-lines"
import type { VideoPass } from "./video-pass"

export type SelectedFrame = {
  canvas: HTMLCanvasElement
  time: number
  modelMatched: boolean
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
  for (const [x, y, u, v] of matches) {
    // A single central feature can straddle all four quadrant boundaries.
    // Only their outer areas can supply separated evidence for frame ranking.
    if (Math.abs(x - 0.5) < 0.15 || Math.abs(y - 0.5) < 0.1) continue
    quadrants[Number(x >= 0.5) + 2 * Number(y >= 0.5)].push(
      Math.hypot(u - x, (v - y) * aspect)
    )
  }
  const medians = quadrants
    .filter((q) => q.length >= 3)
    .map((q) => q.sort((a, b) => a - b)[Math.floor(q.length / 2)])
  return medians.length >= 3 ? Math.max(...medians) : Infinity
}

function prefer(a: Candidate, b: Candidate) {
  return (
    a.displacement - b.displacement ||
    b.corners - a.corners ||
    b.sharp - a.sharp
  )
}

export async function selectPassFrame(
  pass: VideoPass,
  guide: ReferenceLines | null,
  archive: Archive | null,
  thenSrc: string,
  signal: AbortSignal
): Promise<SelectedFrame> {
  const player = document.createElement("video")
  player.muted = true
  player.playsInline = true
  const src = URL.createObjectURL(pass.blob)
  const output = document.createElement("canvas")
  const thumbnail = document.createElement("canvas")
  thumbnail.width = 256
  thumbnail.height = Math.max(1, Math.round(thumbnail.width * pass.aspect))
  const gray = (source: HTMLImageElement | HTMLVideoElement): Gray => {
    const ctx = thumbnail.getContext("2d", { willReadFrequently: true })
    if (!ctx) throw new Error("Canvas unavailable")
    const { width, height } = thumbnail
    ctx.drawImage(source, 0, 0, width, height)
    const rgba = ctx.getImageData(0, 0, width, height).data
    const data = new Float32Array(width * height)
    for (let i = 0; i < data.length; i++)
      data[i] =
        (0.299 * rgba[i * 4] +
          0.587 * rgba[i * 4 + 1] +
          0.114 * rgba[i * 4 + 2]) /
        255
    return { width, height, data }
  }
  let delivered = false
  let modelArchive = archive
  const modelBudget = new AbortController()
  const stopModel = () => modelBudget.abort()
  signal.addEventListener("abort", stopModel, { once: true })
  let deadline: ReturnType<typeof setTimeout> | undefined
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
    const { width, height } = thumbnail
    if (guide || !modelArchive) {
      try {
        const image = await loadImage(thenSrc, signal, 3000)
        modelArchive ??= prepareArchive(image)
        if (guide) {
          worker = new Worker(new URL("./line-worker.ts", import.meta.url), {
            type: "module",
          })
          worker.postMessage({ archive: gray(image), guide })
        }
      } catch {
        signal.throwIfAborted()
      }
    }
    const duration = Math.min(
      pass.seconds,
      Number.isFinite(player.duration) ? player.duration : pass.seconds
    )
    // Check the midpoint, quarters and eighths in that order. Selection happens
    // on each decoded frame: keep its clean pixels before moving the decoder.
    let best: Candidate | undefined
    const until = performance.now() + 10000
    deadline = setTimeout(stopModel, 7500)
    output.width = player.videoWidth
    output.height = player.videoHeight
    const ctx = output.getContext("2d")
    if (!ctx) throw new Error("Canvas unavailable")
    for (
      let slices = 1;
      (slices === 1 || duration / slices >= 0.35) && performance.now() < until;
      slices *= 2
    ) {
      for (let i = 0; i < slices && performance.now() < until; i++) {
        const time = (duration * (i + 0.5)) / slices
        try {
          await seek(time)
        } catch {
          signal.throwIfAborted()
          continue
        }
        const live = gray(player)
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
        if (
          modelArchive &&
          localMatcherReady() &&
          !modelBudget.signal.aborted
        ) {
          const fit = await align(
            modelArchive,
            player,
            { width: player.videoWidth, height: player.videoHeight },
            modelBudget.signal,
            { server: false }
          ).catch(() => null)
          if (fit)
            candidate.displacement = displacement(fit.matches, pass.aspect)
        }
        signal.throwIfAborted()
        if (!best || prefer(candidate, best) < 0) {
          ctx.drawImage(player, 0, 0)
          best = candidate
        }
      }
    }
    if (!best) throw new Error("No decoded video frame")
    delivered = true
    return {
      canvas: output,
      time: best.time,
      modelMatched: Number.isFinite(best.displacement),
    }
  } finally {
    clearTimeout(deadline)
    signal.removeEventListener("abort", stopModel)
    modelBudget.abort()
    releaseCanvas(thumbnail)
    if (!delivered) releaseCanvas(output)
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
