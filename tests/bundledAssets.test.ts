import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const fontPath = join(root, 'src', 'renderer', 'assets', 'fonts', 'SourceHanSerifSC-VF.otf.woff2')

// WOFF2 known table tags (index -> tag), per the WOFF2 specification.
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post',
  'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea',
  'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
  'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]

function readBase128(bytes: Buffer, start: number): [number, number] {
  let value = 0
  let offset = start
  for (let index = 0; index < 5; index += 1) {
    const byte = bytes[offset]
    offset += 1
    value = value * 128 + (byte & 0x7f)
    if ((byte & 0x80) === 0) return [value, offset]
  }
  throw new Error('invalid UIntBase128 in WOFF2 table directory')
}

/**
 * Decompress a WOFF2 file and return its (decoded) table payloads by tag.
 * Only the table directory is interpreted; glyf/loca transforms stay opaque.
 */
function parseWoff2(bytes: Buffer): Map<string, Buffer> {
  expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2')
  const numTables = bytes.readUInt16BE(12)
  const totalCompressedSize = bytes.readUInt32BE(20)

  let offset = 48
  const entries: { tag: string; length: number }[] = []
  for (let index = 0; index < numTables; index += 1) {
    const flags = bytes[offset]
    offset += 1
    const tagIndex = flags & 0x3f
    let tag: string
    if (tagIndex === 0x3f) {
      tag = bytes.subarray(offset, offset + 4).toString('latin1')
      offset += 4
    } else {
      tag = WOFF2_KNOWN_TAGS[tagIndex]
      if (!tag) throw new Error(`unknown WOFF2 table tag index ${tagIndex}`)
    }
    let origLength: number
    ;[origLength, offset] = readBase128(bytes, offset)
    const transformVersion = flags >>> 6
    // For glyf/loca a transform version of 0 means "transformed"; for every
    // other table a non-zero version means "transformed".
    const transformed = tag === 'glyf' || tag === 'loca'
      ? transformVersion === 0
      : transformVersion !== 0
    let length = origLength
    if (transformed) [length, offset] = readBase128(bytes, offset)
    entries.push({ tag, length })
  }

  const payload = brotliDecompressSync(
    bytes.subarray(offset, offset + totalCompressedSize),
  )
  const tables = new Map<string, Buffer>()
  let tableOffset = 0
  for (const entry of entries) {
    tables.set(entry.tag, payload.subarray(tableOffset, tableOffset + entry.length))
    tableOffset += entry.length
  }
  return tables
}

interface FvarAxis {
  tag: string
  min: number
  default: number
  max: number
}

function readFvarAxes(tables: Map<string, Buffer>): FvarAxis[] {
  const fvar = tables.get('fvar')
  if (!fvar) throw new Error('fvar table missing')
  const axesArrayOffset = fvar.readUInt16BE(4)
  const axisCount = fvar.readUInt16BE(8)
  const axisSize = fvar.readUInt16BE(10)
  const axes: FvarAxis[] = []
  for (let index = 0; index < axisCount; index += 1) {
    const base = axesArrayOffset + index * axisSize
    axes.push({
      tag: fvar.subarray(base, base + 4).toString('latin1'),
      min: fvar.readInt32BE(base + 4) / 65536,
      default: fvar.readInt32BE(base + 8) / 65536,
      max: fvar.readInt32BE(base + 12) / 65536,
    })
  }
  return axes
}

/** Every codepoint mapped to a glyph by the best Unicode cmap subtable. */
function readCmapCoverage(tables: Map<string, Buffer>): Set<number> {
  const cmap = tables.get('cmap')
  if (!cmap) throw new Error('cmap table missing')
  const count = cmap.readUInt16BE(2)
  const records = Array.from({ length: count }, (_, index) => {
    const base = 4 + index * 8
    return {
      platform: cmap.readUInt16BE(base),
      encoding: cmap.readUInt16BE(base + 2),
      offset: cmap.readUInt32BE(base + 4),
    }
  })
  const preferred = [
    { platform: 3, encoding: 10 },
    { platform: 0, encoding: 4 },
    { platform: 3, encoding: 1 },
    { platform: 0, encoding: 3 },
  ]
  const record = preferred
    .map(want => records.find(item => item.platform === want.platform && item.encoding === want.encoding))
    .find(Boolean) ?? records[0]
  const subtable = cmap.subarray(record.offset)
  const format = subtable.readUInt16BE(0)
  const coverage = new Set<number>()

  if (format === 12) {
    const groups = subtable.readUInt32BE(12)
    for (let index = 0; index < groups; index += 1) {
      const base = 16 + index * 12
      const start = subtable.readUInt32BE(base)
      const end = subtable.readUInt32BE(base + 4)
      for (let code = start; code <= end; code += 1) coverage.add(code)
    }
    return coverage
  }

  if (format === 4) {
    const segmentCount = subtable.readUInt16BE(6) / 2
    const endBase = 14
    const startBase = endBase + segmentCount * 2 + 2
    const deltaBase = startBase + segmentCount * 2
    const rangeBase = deltaBase + segmentCount * 2
    for (let index = 0; index < segmentCount; index += 1) {
      const end = subtable.readUInt16BE(endBase + index * 2)
      const start = subtable.readUInt16BE(startBase + index * 2)
      const delta = subtable.readInt16BE(deltaBase + index * 2)
      const rangeOffset = subtable.readUInt16BE(rangeBase + index * 2)
      if (start === 0xffff) continue
      for (let code = start; code <= end; code += 1) {
        let glyph: number
        if (rangeOffset === 0) {
          glyph = (code + delta) & 0xffff
        } else {
          const glyphOffset = rangeBase + index * 2 + rangeOffset + (code - start) * 2
          glyph = subtable.readUInt16BE(glyphOffset)
          if (glyph !== 0) glyph = (glyph + delta) & 0xffff
        }
        if (glyph !== 0) coverage.add(code)
      }
    }
    return coverage
  }

  throw new Error(`unsupported cmap subtable format ${format}`)
}

let fontPromise: Promise<{ bytes: Buffer; tables: Map<string, Buffer>; coverage: Set<number> }> | null = null

function loadFont() {
  fontPromise ??= readFile(fontPath).then(bytes => {
    const tables = parseWoff2(bytes)
    return { bytes, tables, coverage: readCmapCoverage(tables) }
  })
  return fontPromise
}

function expectCovered(coverage: Set<number>, characters: string): void {
  const missing = [...characters].filter(char => !coverage.has(char.codePointAt(0)!))
  expect({ missing: missing.slice(0, 20) }).toEqual({ missing: [] })
}

describe('bundled serif font', () => {
  it('ships a subsetted WOFF2 file with the wOF2 signature between 1 MB and 8 MB', async () => {
    const info = await stat(fontPath)
    expect(info.size).toBeGreaterThan(1_000_000)
    expect(info.size).toBeLessThan(8_000_000)
    const header = await readFile(fontPath).then(bytes => bytes.subarray(0, 4).toString('latin1'))
    expect(header).toBe('wOF2')
  })

  it('keeps the complete wght variable axis', async () => {
    const { tables } = await loadFont()
    const axes = readFvarAxes(tables)
    expect(axes.filter(axis => axis.tag === 'wght')).toEqual([
      { tag: 'wght', min: 250, default: 250, max: 900 },
    ])
  })

  it('retains outline, variation and layout tables', async () => {
    const { tables } = await loadFont()
    const required = [
      'BASE', 'GDEF', 'GPOS', 'GSUB', 'HVAR', 'STAT', 'avar', 'cmap',
      'fvar', 'glyf', 'gvar', 'head', 'hhea', 'hmtx', 'loca', 'maxp',
      'name', 'OS/2', 'post', 'vhea', 'vmtx',
    ]
    expect(required.filter(tag => !tables.has(tag))).toEqual([])
  })

  it('covers core ASCII, Latin, CJK and UI symbol glyphs', async () => {
    const { coverage } = await loadFont()
    const ascii = Array.from({ length: 0x7f - 0x20 }, (_, index) => String.fromCodePoint(0x20 + index)).join('')
    expectCovered(coverage, ascii)
    expectCovered(coverage, 'éüñÅçßœ')
    expectCovered(coverage, '用量费用账号详情模型价格总计刷新设置加载暂无数据切换时间段小时天近优化内置思源宋体')
    expectCovered(coverage, '·—–…￥¥$×←→↑↓↔↕℃●○◆▲▶□■★☆±≈≠≤≥∞√∑−‰')
    expectCovered(coverage, '　！？：；（）【】《》、，。“”‘’')
  })

  it('covers all 6,763 GB2312 level 1 and 2 Han characters', async () => {
    const { coverage } = await loadFont()
    const decoder = new TextDecoder('gb18030')
    const hanzi = new Set<string>()
    for (let high = 0xb0; high <= 0xf7; high += 1) {
      for (let low = 0xa1; low <= 0xfe; low += 1) {
        const char = decoder.decode(Uint8Array.of(high, low))
        if (char.length === 1 && /\p{Script=Han}/u.test(char)) hanzi.add(char)
      }
    }
    expect(hanzi.size).toBe(6763)
    const missing = [...hanzi].filter(char => !coverage.has(char.codePointAt(0)!))
    expect({ count: missing.length, sample: missing.slice(0, 20) }).toEqual({ count: 0, sample: [] })
  })

  it('declares the variable face without a local() lookup and loads it first', async () => {
    const css = await readFile(join(root, 'src', 'renderer', 'styles', 'globals.css'), 'utf8')
    const face = css.slice(css.indexOf('@font-face'), css.indexOf('@theme static'))
    expect(face).toContain('font-family: "T3UsageBoard Serif SC"')
    expect(face).toContain('SourceHanSerifSC-VF.otf.woff2')
    expect(face).toContain('font-weight: 200 900')
    expect(face).toContain('font-display: block')
    expect(face).not.toContain('local(')
    expect(css).toMatch(/--font-sans:\s*"T3UsageBoard Serif SC",/)
  })

  it('allows self-hosted fonts through the content security policy', async () => {
    const config = await readFile(join(root, 'electron.vite.config.ts'), 'utf8')
    expect(config).toContain("font-src 'self';")
  })
})

describe('bundled font license', () => {
  it('includes the full OFL-1.1 text and Source Han attribution', async () => {
    const text = await readFile(join(root, 'THIRD_PARTY_LICENSES.md'), 'utf8')
    expect(text).toContain('Source Han Serif')
    expect(text).toContain('SIL OPEN FONT LICENSE Version 1.1')
    expect(text).toContain('PERMISSION & CONDITIONS')
    expect(text).toContain('TERMINATION')
    expect(text).toContain('Copyright 2014-2021 Adobe')
  })
})
