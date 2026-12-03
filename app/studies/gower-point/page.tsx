import place from "@/public/posts/0008-st-heliers-beach-gower-point/0008-st-heliers-beach-gower-point.json"

import { linkPreview } from "@/lib/preview"
import Post from "@/components/Post"

const title = "Gower Point, St Heliers · Field study"
const now = "/studies/gower-point/2026-12-03.jpg"
const preview = "/studies/gower-point/compare.jpg"
const caption =
  "Boris photographed the beach towards Gower Point on 3 December 2026. The distant island crest lines up closely. The nearer point shifts as the divider crosses it."

export const metadata = {
  title,
  description: caption,
  ...linkPreview({
    path: "/studies/gower-point",
    title,
    description: caption,
    picture: { src: preview, w: 1200, h: 934, alt: title },
  }),
}

export default function GowerPointStudy() {
  const archive = place.archive
  return (
    <Post
      post={{
        ...place,
        name: title,
        status: "complete",
        publishedAt: "2026-12-03",
        a_imageUrl: now,
        ba_imageUrl: preview,
        description: [
          "1959",
          `Photographed about 1959. ${place.description}`,
          `${archive.photographer}. ${archive.credit}. ${archive.rights}.`,
          archive.sourceUrl.replace(/^https?:\/\//, ""),
          "",
          "2026",
          caption,
        ].join("\n"),
      }}
      nearby={[]}
    />
  )
}
