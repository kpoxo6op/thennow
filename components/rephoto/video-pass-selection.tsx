"use client"

import { useEffect, useEffectEvent, useState } from "react"

import type { Archive } from "@/lib/rephoto/align"
import {
  selectPassFrame,
  type SelectedFrame,
} from "@/lib/rephoto/pass-selection"
import type { ReferenceLines } from "@/lib/rephoto/reference-lines"
import type { VideoPass } from "@/lib/rephoto/video-pass"

export function VideoPassSelection({
  pass,
  guide,
  archive,
  thenSrc,
  onUse,
  onBack,
}: {
  pass: VideoPass
  guide: ReferenceLines | null
  thenSrc: string
  archive: Archive | null
  onUse: (frame: SelectedFrame) => void
  onBack: () => void
}) {
  const [failed, setFailed] = useState(false)
  const deliver = useEffectEvent(onUse)
  useEffect(() => {
    const controller = new AbortController()
    void selectPassFrame(pass, guide, archive, thenSrc, controller.signal)
      .then((choice) => {
        if (!controller.signal.aborted) deliver(choice)
        else {
          choice.canvas.width = 0
          choice.canvas.height = 0
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [pass, guide, archive, thenSrc])
  return (
    <section className="fixed inset-0 z-[60] grid place-content-center gap-4 bg-black p-4 text-center text-white">
      <p role="status">
        {failed
          ? "This video couldn’t be read. Try another pass or take a photo."
          : "Finding the best frame…"}
      </p>
      <button type="button" className="min-h-11 underline" onClick={onBack}>
        Back to camera
      </button>
    </section>
  )
}
