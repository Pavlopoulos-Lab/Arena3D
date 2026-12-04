// TIFF writer for Export → Image & 3D → TIFF. Browsers encode only PNG, JPEG
// and WebP (canvas.toBlob), and journals often ask for TIFF figures at
// 300 dpi, so the export writes one here: a little-endian TIFF 6.0 image, 8
// bits a sample, RGB (RGBA, unassociated alpha, only when a pixel is not
// opaque), LZW-compressed with horizontal differencing (Predictor 2), as
// Photoshop writes them and Preview, GIMP, ImageJ and libtiff read them.
// Differencing turns a flat background of any colour into runs of zeros,
// which LZW packs tightly; PackBits on interleaved RGB would only pack grey.

/** RGBA rows [y, y + count): 4 bytes a pixel, not premultiplied, as getImageData gives them. */
export type RowReader = (
  y: number,
  count: number
) => Uint8Array | Uint8ClampedArray

export interface TiffOptions {
  /** written to XResolution and YResolution, with ResolutionUnit inch */
  dpi?: number
  /** keep an alpha channel; by default only when some pixel is not opaque */
  alpha?: boolean
}

// TIFF field types
const ASCII = 2
const SHORT = 3
const LONG = 4
const RATIONAL = 5
const TYPE_BYTES: Record<number, number> = { 2: 1, 3: 2, 4: 4, 5: 8 }

const STRIP_BYTES = 64 * 1024 // uncompressed bytes in a strip, about
const BAND_BYTES = 16 * 1024 * 1024 // RGBA read from the source at a time

/** Rows of an RGBA array (width × height × 4 bytes, row by row). */
export function rgbaRows(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number
): RowReader {
  return (y, count) => rgba.subarray(y * width * 4, (y + count) * width * 4)
}

/**
 * Encode an image as a TIFF file. `rows` is read a band of rows at a time, so
 * a canvas can be read back in pieces rather than copied out whole.
 */
export function encodeTiff(
  width: number,
  height: number,
  rows: RowReader,
  { dpi = 300, alpha }: TiffOptions = {}
): Uint8Array<ArrayBuffer> {
  if (!(Number.isInteger(width) && Number.isInteger(height)))
    throw new RangeError(`TIFF size must be whole pixels: ${width} × ${height}`)
  if (width < 1 || height < 1)
    throw new RangeError(`TIFF size must be positive: ${width} × ${height}`)
  if (!(dpi > 0))
    throw new RangeError(`TIFF resolution must be positive: ${dpi}`)

  const bandRows = Math.max(1, Math.floor(BAND_BYTES / (width * 4)))
  const spp = (alpha ?? !opaque(height, bandRows, rows)) ? 4 : 3
  const rowBytes = width * spp
  const rowsPerStrip = Math.min(
    height,
    Math.max(1, Math.floor(STRIP_BYTES / rowBytes))
  )
  // each band read holds whole strips
  const bandStrips = Math.max(1, Math.floor(bandRows / rowsPerStrip))

  const lzw = new LzwEncoder(rowsPerStrip * rowBytes)
  const raw = new Uint8Array(rowsPerStrip * rowBytes)
  const strips: Uint8Array[] = []
  for (let y = 0; y < height; y += bandStrips * rowsPerStrip) {
    const bandHeight = Math.min(bandStrips * rowsPerStrip, height - y)
    const band = rows(y, bandHeight)
    if (band.length < bandHeight * width * 4)
      throw new RangeError(`TIFF rows ${y}–${y + bandHeight} are short`)
    for (let s = 0; s < bandHeight; s += rowsPerStrip) {
      const n = Math.min(rowsPerStrip, bandHeight - s)
      difference(band, s * width * 4, raw, n, width, spp)
      strips.push(lzw.encode(raw.subarray(0, n * rowBytes)))
    }
  }

  const offsets: number[] = []
  let at = 8 // after the header
  for (const strip of strips) {
    offsets.push(at)
    at += strip.length
  }
  const resolution = Number.isInteger(dpi)
    ? [dpi, 1]
    : [Math.round(dpi * 1000), 1000]
  const entries: [tag: number, type: number, values: number[]][] = [
    [256, LONG, [width]], // ImageWidth
    [257, LONG, [height]], // ImageLength
    [258, SHORT, new Array<number>(spp).fill(8)], // BitsPerSample
    [259, SHORT, [5]], // Compression: LZW
    [262, SHORT, [2]], // PhotometricInterpretation: RGB
    [273, LONG, offsets], // StripOffsets
    [277, SHORT, [spp]], // SamplesPerPixel
    [278, LONG, [rowsPerStrip]], // RowsPerStrip
    [279, LONG, strips.map((s) => s.length)], // StripByteCounts
    [282, RATIONAL, resolution], // XResolution
    [283, RATIONAL, resolution], // YResolution
    [284, SHORT, [1]], // PlanarConfiguration: chunky (RGBRGB…)
    [296, SHORT, [2]], // ResolutionUnit: inch
    [305, ASCII, [...'Arena3D'].map((c) => c.charCodeAt(0)).concat(0)], // Software
    [317, SHORT, [2]], // Predictor: horizontal differencing
  ]
  if (spp === 4) entries.push([338, SHORT, [2]]) // ExtraSamples: unassociated alpha

  // The IFD and the values too long for it go after the pixels, on even offsets.
  const ifd = at + (at % 2)
  let extra = ifd + 2 + 12 * entries.length + 4
  const size = (type: number, values: number[]) =>
    // a RATIONAL is given as two numbers, numerator and denominator
    (type === RATIONAL ? values.length / 2 : values.length) * TYPE_BYTES[type]
  let total = extra
  for (const [, type, values] of entries) {
    const n = size(type, values)
    if (n > 4) total += n + (n % 2)
  }

  const file = new Uint8Array(total)
  const view = new DataView(file.buffer)
  file.set([0x49, 0x49, 42, 0]) // "II": little-endian, then 42
  view.setUint32(4, ifd, true)
  for (let i = 0; i < strips.length; i++) file.set(strips[i], offsets[i])
  view.setUint16(ifd, entries.length, true)
  entries.forEach(([tag, type, values], i) => {
    const entry = ifd + 2 + 12 * i
    const n = size(type, values)
    view.setUint16(entry, tag, true)
    view.setUint16(entry + 2, type, true)
    view.setUint32(
      entry + 4,
      type === RATIONAL ? values.length / 2 : values.length,
      true
    )
    let to = entry + 8 // a value of 4 bytes or fewer sits in the entry itself
    if (n > 4) {
      view.setUint32(entry + 8, extra, true)
      to = extra
      extra += n + (n % 2)
    }
    values.forEach((v, j) => {
      if (type === ASCII) view.setUint8(to + j, v)
      else if (type === SHORT) view.setUint16(to + 2 * j, v, true)
      else view.setUint32(to + 4 * j, v, true) // LONG; RATIONAL as two LONGs
    })
  })
  view.setUint32(ifd + 2 + 12 * entries.length, 0, true) // no next IFD
  return file
}

function opaque(height: number, bandRows: number, rows: RowReader): boolean {
  for (let y = 0; y < height; y += bandRows) {
    const band = rows(y, Math.min(bandRows, height - y))
    for (let i = 3; i < band.length; i += 4) if (band[i] !== 255) return false
  }
  return true
}

// RGBA → RGB(A), each sample stored as the difference from the same sample
// of the pixel to its left (TIFF Predictor 2; the first pixel of a row as is).
// Uint8Array stores wrap modulo 256, as the predictor expects.
function difference(
  src: Uint8Array | Uint8ClampedArray,
  from: number,
  dst: Uint8Array,
  rowCount: number,
  width: number,
  spp: number
): void {
  let i = from
  let o = 0
  for (let row = 0; row < rowCount; row++) {
    let r0 = 0
    let g0 = 0
    let b0 = 0
    let a0 = 0
    for (let x = 0; x < width; x++, i += 4) {
      const r = src[i]
      const g = src[i + 1]
      const b = src[i + 2]
      dst[o++] = r - r0
      dst[o++] = g - g0
      dst[o++] = b - b0
      r0 = r
      g0 = g
      b0 = b
      if (spp === 4) {
        const a = src[i + 3]
        dst[o++] = a - a0
        a0 = a
      }
    }
  }
}

// TIFF LZW (TIFF 6.0 section 13), each strip on its own: codes written high
// bit first, starting at 9 bits; 256 clears the table, 257 ends the strip and
// new strings take codes from 258. Codes widen one code early ("early
// change"), as libtiff writes and every reader expects, and the table starts
// over when it reaches 4094 entries.
const CLEAR = 256
const EOI = 257
const FIRST = 258
const FULL = 4094

class LzwEncoder {
  // code of the string (prefix code << 8 | next byte); 0 = not in the table
  private readonly table = new Uint16Array(1 << 20)
  private readonly keys = new Int32Array(FULL) // entries to forget on a clear
  private readonly out: Uint8Array

  constructor(maxBytes: number) {
    // at worst one 12-bit code a byte, plus a clear every 3836 codes
    this.out = new Uint8Array(Math.ceil(maxBytes * 1.51) + 64)
  }

  encode(src: Uint8Array): Uint8Array {
    const { table, keys, out } = this
    let pos = 0
    let bits = 0 // bits waiting in `buffer`
    let buffer = 0
    let width = 9
    let next = FIRST
    let used = 0
    const put = (code: number) => {
      buffer = (buffer << width) | code
      bits += width
      while (bits >= 8) {
        bits -= 8
        out[pos++] = buffer >>> bits
      }
      buffer &= (1 << bits) - 1
    }
    const clear = () => {
      for (let i = 0; i < used; i++) table[keys[i]] = 0
      used = 0
      next = FIRST
      width = 9
    }

    put(CLEAR)
    let prefix = src[0]
    for (let i = 1; i < src.length; i++) {
      const byte = src[i]
      const key = (prefix << 8) | byte
      const code = table[key]
      if (code !== 0) {
        prefix = code
        continue
      }
      put(prefix)
      table[key] = next
      keys[used++] = key
      if (++next === FULL) {
        put(CLEAR)
        clear()
      } else if (next > (1 << width) - 1) width++
      prefix = byte
    }
    put(prefix)
    // the reader adds an entry for this last code too, and may widen
    if (++next > (1 << width) - 1 && width < 12) width++
    put(EOI)
    if (bits > 0) out[pos++] = buffer << (8 - bits)
    clear()
    return out.slice(0, pos)
  }
}
