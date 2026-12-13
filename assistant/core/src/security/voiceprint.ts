import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/**
 * Shawn's voiceprint: speaker embeddings of his own speech, kept in
 * `~/.assistant/voiceprint.json` (owner-only, never in the repo). The App
 * gets one embedding per utterance from the voice service (a local
 * WeSpeaker model, `assistant/voice/assistant_voice/speaker.py`); Core
 * scores it against the centroid of these.
 *
 * `enrolled` comes from enrollment ("learn my voice") and only enrollment
 * replaces it. `learned` grows from his verified turns (confident ones only,
 * judged against the enrolled samples so the print can't drift), newest
 * last, capped.
 */
export interface VoiceSample {
  /** The model's embedding, any scale (it's normalized here). */
  embedding: number[]
  /** Which model made it: a print from another model can't be compared. */
  model: string
  /** How long the utterance was, ms. */
  speechMs: number
}

interface PrintFile {
  version: 1
  model: string
  dim: number
  enrolled: number[][]
  learned: number[][]
  enrolledAt: string
  updatedAt: string
}

export const MAX_LEARNED = 40

export function normalize(v: number[]): number[] {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n)
  return n > 0 ? v.map((x) => x / n) : v.slice()
}

export function dot(a: number[], b: number[]): number {
  let s = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) s += a[i] * b[i]
  return s
}

/** The normalized mean of normalized vectors. */
export function centroid(list: number[][]): number[] | null {
  if (!list.length) return null
  const dim = list[0].length
  const sum = new Array<number>(dim).fill(0)
  for (const v of list) {
    const u = normalize(v)
    for (let i = 0; i < dim; i++) sum[i] += u[i] ?? 0
  }
  return normalize(sum)
}

/** Cosine similarity of an embedding to a centroid (already normalized). */
export function cosine(embedding: number[], c: number[]): number {
  return dot(normalize(embedding), c)
}

const round = (v: number[]) => v.map((x) => Math.round(x * 1e5) / 1e5)

/**
 * Drops samples that don't sound like the rest (someone else talking during
 * enrollment, a clip of music): each is scored against the centroid of the
 * others, and one far below the median goes. Keeps at least two.
 */
export function dropOutliers(samples: number[][], margin = 0.2): number[][] {
  if (samples.length < 3) return samples
  const scores = samples.map((s, i) => cosine(s, centroid(samples.filter((_, j) => j !== i))!))
  const sorted = [...scores].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const kept = samples.filter((_, i) => scores[i] >= median - margin)
  return kept.length >= 2 ? kept : samples
}

export class Voiceprint {
  private data: PrintFile | null = null
  private mtime = -1
  private all: number[] | null = null
  private enrolledOnly: number[] | null = null

  constructor(readonly file: string) {
    this.reload()
  }

  /** Rereads the file when it changed on disk (deleted by hand to start over, say). */
  reload(): void {
    let m = -1
    try {
      m = statSync(this.file).mtimeMs
    } catch {}
    if (m === this.mtime) return
    this.mtime = m
    this.data = null
    if (m >= 0) {
      try {
        const j = JSON.parse(readFileSync(this.file, "utf8")) as PrintFile
        if (j && Array.isArray(j.enrolled) && j.enrolled.length && typeof j.model === "string") {
          this.data = { ...j, learned: Array.isArray(j.learned) ? j.learned : [] }
        }
      } catch {}
    }
    this.recompute()
  }

  private recompute() {
    this.all = this.data ? centroid([...this.data.enrolled, ...this.data.learned]) : null
    this.enrolledOnly = this.data ? centroid(this.data.enrolled) : null
  }

  get enrolled(): boolean {
    this.reload()
    return !!this.data
  }

  get model(): string | null {
    return this.data?.model ?? null
  }

  info(): { enrolled: number; learned: number; model: string; enrolledAt: string } | null {
    this.reload()
    if (!this.data) return null
    return { enrolled: this.data.enrolled.length, learned: this.data.learned.length, model: this.data.model, enrolledAt: this.data.enrolledAt }
  }

  /** The sample's score against the whole print, or null when it can't be compared (no print, another model). */
  score(sample: VoiceSample): number | null {
    this.reload()
    if (!this.data || !this.all || sample.model !== this.data.model || sample.embedding.length !== this.data.dim) return null
    return cosine(sample.embedding, this.all)
  }

  /** The score against the enrolled samples alone: what decides whether a turn may teach the print. */
  scoreEnrolled(sample: VoiceSample): number | null {
    if (!this.data || !this.enrolledOnly || sample.model !== this.data.model || sample.embedding.length !== this.data.dim) return null
    return cosine(sample.embedding, this.enrolledOnly)
  }

  /** A new print from enrollment, replacing any old one. */
  replace(model: string, samples: number[][]): void {
    const now = new Date().toISOString()
    this.data = { version: 1, model, dim: samples[0].length, enrolled: samples.map((s) => round(normalize(s))), learned: [], enrolledAt: now, updatedAt: now }
    this.save()
  }

  /** Adds one of his verified utterances (oldest learned ones go past the cap). */
  learn(sample: VoiceSample): void {
    if (!this.data || sample.model !== this.data.model) return
    this.data.learned.push(round(normalize(sample.embedding)))
    if (this.data.learned.length > MAX_LEARNED) this.data.learned.splice(0, this.data.learned.length - MAX_LEARNED)
    this.data.updatedAt = new Date().toISOString()
    this.save()
  }

  forget(): boolean {
    const had = !!this.data
    this.data = null
    this.recompute()
    try {
      unlinkSync(this.file)
    } catch {}
    this.mtime = -1
    return had
  }

  private save() {
    this.recompute()
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data) + "\n", { mode: 0o600 })
    renameSync(tmp, this.file)
    try {
      this.mtime = statSync(this.file).mtimeMs
    } catch {
      this.mtime = existsSync(this.file) ? 0 : -1
    }
  }
}
