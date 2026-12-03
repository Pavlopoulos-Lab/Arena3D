import { describe, expect, it } from 'vitest'
import { encodeTiff, rgbaRows } from './tiff'

// A minimal reader for what encodeTiff writes: one IFD, LZW with Predictor 2.
type Tags = Map<number, number[]>

function readTags(file: Uint8Array): Tags {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const ifd = view.getUint32(4, true)
  const tags: Tags = new Map()
  const bytes: Record<number, number> = { 2: 1, 3: 2, 4: 4, 5: 8 }
  for (let i = 0; i < view.getUint16(ifd, true); i++) {
    const e = ifd + 2 + 12 * i
    const type = view.getUint16(e + 2, true)
    const count = view.getUint32(e + 4, true)
    const at = count * bytes[type] > 4 ? view.getUint32(e + 8, true) : e + 8
    const values: number[] = []
    for (let j = 0; j < (type === 5 ? 2 * count : count); j++)
      values.push(
        type === 2
          ? view.getUint8(at + j)
          : type === 3
            ? view.getUint16(at + 2 * j, true)
            : view.getUint32(at + 4 * j, true)
      )
    tags.set(view.getUint16(e, true), values)
  }
  return tags
}

function lzwDecode(src: Uint8Array): number[] {
  const out: number[] = []
  let bit = 0
  let width = 9
  const read = () => {
    let v = 0
    for (let b = 0; b < width; b++, bit++)
      v = (v << 1) | ((src[bit >> 3] >> (7 - (bit & 7))) & 1)
    return v
  }
  const initial = () =>
    Array.from({ length: 258 }, (_, i) => (i < 256 ? [i] : []))
  let table = initial()
  let prev: number[] | null = null
  for (;;) {
    if (bit + width > src.length * 8) throw new Error('no end code')
    const code = read()
    if (code === 257) return out
    if (code === 256) {
      table = initial()
      width = 9
      prev = null
      continue
    }
    let entry: number[]
    if (prev === null) entry = table[code]
    else {
      if (code > table.length) throw new Error(`bad code ${code}`)
      entry = code < table.length ? table[code] : [...prev, prev[0]]
      table.push([...prev, entry[0]])
      if (table.length >= (1 << width) - 1 && width < 12) width++
    }
    out.push(...entry)
    prev = entry
  }
}

function decode(file: Uint8Array) {
  const tags = readTags(file)
  const [width] = tags.get(256)!
  const [height] = tags.get(257)!
  const [spp] = tags.get(277)!
  const samples: number[] = []
  tags.get(273)!.forEach((offset, i) => {
    const length = tags.get(279)![i]
    samples.push(...lzwDecode(file.subarray(offset, offset + length)))
  })
  expect(samples.length).toBe(width * height * spp)
  // undo the horizontal differencing
  for (let row = 0; row < height; row++)
    for (let i = row * width * spp + spp; i < (row + 1) * width * spp; i++)
      samples[i] = (samples[i] + samples[i - spp]) & 255
  return { tags, width, height, spp, samples }
}

// RGBA → the samples a TIFF of `spp` samples a pixel holds
const samplesOf = (rgba: Uint8Array, spp: number) =>
  Array.from(rgba).filter((_, i) => spp === 4 || i % 4 !== 3)

function image(width: number, height: number, f: (i: number) => number) {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < rgba.length; i++) rgba[i] = f(i)
  return rgba
}

describe('encodeTiff', () => {
  it('writes a little-endian RGB TIFF at 300 dpi', () => {
    // red, green / blue, white
    const rgba = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
    ])
    const file = encodeTiff(2, 2, rgbaRows(rgba, 2))
    expect([...file.subarray(0, 4)]).toEqual([0x49, 0x49, 42, 0]) // II*\0
    const { tags, width, height, spp, samples } = decode(file)
    expect([width, height, spp]).toEqual([2, 2, 3])
    expect(tags.get(258)).toEqual([8, 8, 8]) // BitsPerSample
    expect(tags.get(259)).toEqual([5]) // LZW
    expect(tags.get(262)).toEqual([2]) // RGB
    expect(tags.get(282)).toEqual([300, 1]) // XResolution
    expect(tags.get(283)).toEqual([300, 1]) // YResolution
    expect(tags.get(296)).toEqual([2]) // ResolutionUnit: inch
    expect(tags.get(317)).toEqual([2]) // Predictor
    expect(tags.has(338)).toBe(false) // no ExtraSamples
    expect(samples).toEqual(samplesOf(rgba, 3))
    // tags in ascending order, IFD on a word boundary
    const order = [...tags.keys()]
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(new DataView(file.buffer).getUint32(4, true) % 2).toBe(0)
  })

  it('keeps an alpha channel only when a pixel is not opaque', () => {
    const rgba = image(3, 2, (i) => (i % 4 === 3 ? (i === 7 ? 0 : 255) : i))
    const withAlpha = decode(encodeTiff(3, 2, rgbaRows(rgba, 3)))
    expect(withAlpha.spp).toBe(4)
    expect(withAlpha.tags.get(258)).toEqual([8, 8, 8, 8])
    expect(withAlpha.tags.get(338)).toEqual([2]) // unassociated alpha
    expect(withAlpha.samples).toEqual(samplesOf(rgba, 4))

    const forced = decode(encodeTiff(3, 2, rgbaRows(rgba, 3), { alpha: false }))
    expect(forced.spp).toBe(3)
    expect(forced.samples).toEqual(samplesOf(rgba, 3))
  })

  it('round-trips noise through many strips, wide codes and table clears', () => {
    // pseudo-random bytes do not compress: about a code a byte, so the codes
    // widen to 12 bits and the table starts over many times in each strip
    let seed = 7
    const random = () =>
      (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24
    const [w, h] = [301, 257]
    const rgba = image(w, h, (i) => (i % 4 === 3 ? 255 : random()))
    const file = encodeTiff(w, h, rgbaRows(rgba, w), { dpi: 600 })
    expect(file.length).toBeGreaterThan(w * h * 3) // LZW grows noise
    const { tags, samples } = decode(file)
    expect(tags.get(273)!.length).toBeGreaterThan(3) // several strips
    expect(tags.get(282)).toEqual([600, 1])
    expect(samples).toEqual(samplesOf(rgba, 3))
  })

  it('round-trips a gradient and packs a flat background tightly', () => {
    const [w, h] = [700, 90]
    const gradient = image(w, h, (i) =>
      i % 4 === 3 ? 255 : ((i >> 2) % w) + (i % 4) * 40
    )
    expect(decode(encodeTiff(w, h, rgbaRows(gradient, w))).samples).toEqual(
      samplesOf(gradient, 3)
    )

    const [W, H] = [1000, 1000]
    const flat = image(W, H, (i) => [27, 31, 42, 255][i % 4]) // dark blue-grey
    const file = encodeTiff(W, H, rgbaRows(flat, W))
    expect(file.length).toBeLessThan((W * H * 3) / 100)
    expect(decode(file).samples).toEqual(samplesOf(flat, 3))
  })

  it('reads the rows a band at a time', () => {
    const [w, h] = [2048, 2100] // 17 MB of RGBA: more than one 16 MB band
    const rgba = image(w, h, (i) => (i % 4 === 3 ? 255 : (i >> 6) & 255))
    const reads: number[] = []
    const rows = rgbaRows(rgba, w)
    encodeTiff(w, h, (y, n) => (reads.push(n), rows(y, n)), { alpha: false })
    expect(reads.length).toBeGreaterThan(1)
    expect(reads.reduce((a, b) => a + b, 0)).toBe(h)
  })

  it('refuses an empty or fractional size', () => {
    const rows = rgbaRows(new Uint8Array(4), 1)
    expect(() => encodeTiff(0, 1, rows)).toThrow(RangeError)
    expect(() => encodeTiff(1.5, 1, rows)).toThrow(RangeError)
    expect(() => encodeTiff(1, 1, rows, { dpi: 0 })).toThrow(RangeError)
  })
})
