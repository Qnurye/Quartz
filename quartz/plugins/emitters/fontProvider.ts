import { FullSlug, joinSegments } from "../../util/path"
import { QuartzEmitterPlugin } from "../types"
import { write } from "./helpers"
import { BuildCtx } from "../../util/ctx"
import { Features, transform } from "lightningcss"
import { processGoogleFonts } from "../../util/theme"
import fs from "fs"
import path from "path"
import { styleText } from "util"

export interface FontConfig {
  name: string
  source: "google" | "cdn" | "local"
  role: "latin" | "cjk" | "both"
  weights?: number[]
  includeItalic?: boolean
  // For source: 'google'
  googleFontName?: string
  // For source: 'cdn'
  cdnUrl?: string
  // For source: 'local'
  localPath?: string
  unicodeRanges?: string[]
  subset?: {
    enabled: boolean
    targetKB?: number
  }
}

interface FontProviderOptions {
  fonts: FontConfig[]
  enableCJKTypography: boolean
  outputFileName: string
}

const DEFAULT_SANS_SERIF =
  'system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol"'
const DEFAULT_MONO = "ui-monospace, SFMono-Regular, SF Mono, Menlo, monospace"

const defaultOptions: FontProviderOptions = {
  fonts: [],
  enableCJKTypography: true,
  outputFileName: "fonts",
}

function log(msg: string) {
  console.log(styleText("cyan", `[FontProvider] ${msg}`))
}

function warn(msg: string) {
  console.log(styleText("yellow", `[FontProvider] Warning: ${msg}`))
}

function validateFontConfig(font: FontConfig, index: number): boolean {
  if (!font.name) {
    warn(`Font at index ${index} has no name, skipping`)
    return false
  }

  if (!font.source) {
    warn(`Font "${font.name}" has no source type, skipping`)
    return false
  }

  if (!["google", "cdn", "local"].includes(font.source)) {
    warn(`Font "${font.name}" has invalid source "${font.source}", skipping`)
    return false
  }

  if (font.source === "cdn" && !font.cdnUrl) {
    warn(`Font "${font.name}" uses CDN source but has no cdnUrl, skipping`)
    return false
  }

  if (font.source === "local" && !font.localPath) {
    warn(`Font "${font.name}" uses local source but has no localPath, skipping`)
    return false
  }

  return true
}

// --- Google Fonts ---

function buildGoogleFontUrl(font: FontConfig): string {
  const weights = font.weights ?? [400, 600]
  const family = font.googleFontName ?? font.name

  let weightSpec: string
  if (font.includeItalic) {
    weightSpec = weights
      .flatMap((w) => [`0,${w}`, `1,${w}`])
      .sort()
      .join(";")
  } else {
    weightSpec = weights.join(";")
  }

  const italic = font.includeItalic ? "ital," : ""
  return `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:${italic}wght@${weightSpec}&display=swap`
}

async function fetchGoogleFont(
  font: FontConfig,
  ctx: BuildCtx,
): Promise<{ css: string; fontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> }> {
  const url = buildGoogleFontUrl(font)
  log(`Fetching Google Font: ${font.name}`)

  const response = await fetch(url, {
    headers: {
      // Request woff2 format
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch Google Font "${font.name}": HTTP ${response.status}`)
  }

  const stylesheet = await response.text()
  const baseUrl = ctx.cfg.configuration.baseUrl

  if (!baseUrl) {
    throw new Error(
      `baseUrl must be defined in configuration when using Google Fonts in FontProvider`,
    )
  }

  const { processedStylesheet, fontFiles } = await processGoogleFonts(stylesheet, baseUrl)

  const downloadedFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> = []
  for (const fontFile of fontFiles) {
    const res = await fetch(fontFile.url)
    if (!res.ok) {
      warn(`Failed to download font file ${fontFile.filename}, skipping`)
      continue
    }
    const buf = await res.arrayBuffer()
    downloadedFiles.push({
      slug: joinSegments("static", "fonts", fontFile.filename) as FullSlug,
      ext: `.${fontFile.extension}`,
      content: Buffer.from(buf),
    })
  }

  return { css: processedStylesheet, fontFiles: downloadedFiles }
}

// --- CDN Fonts ---

function resolveCDNUrl(
  font: FontConfig,
  weight: number,
  style: "normal" | "italic",
): string {
  const template = font.cdnUrl!
  return template
    .replace(/\{name\}/g, font.name.toLowerCase().replace(/\s+/g, "-"))
    .replace(/\{weight\}/g, weight.toString())
    .replace(/\{style\}/g, style)
}

function generateCDNFontFace(font: FontConfig): string {
  const weights = font.weights ?? [400]
  const styles: Array<"normal" | "italic"> = font.includeItalic
    ? ["normal", "italic"]
    : ["normal"]
  const declarations: string[] = []

  for (const weight of weights) {
    for (const style of styles) {
      const hasTemplates = font.cdnUrl!.includes("{")
      const url = hasTemplates ? resolveCDNUrl(font, weight, style) : font.cdnUrl!

      let unicodeRange = ""
      if (font.unicodeRanges && font.unicodeRanges.length > 0) {
        unicodeRange = `\n  unicode-range: ${font.unicodeRanges.join(", ")};`
      }

      declarations.push(`@font-face {
  font-family: "${font.name}";
  font-style: ${style};
  font-weight: ${weight};
  font-display: swap;
  src: url("${url}") format("woff2");${unicodeRange}
}`)
    }
  }

  return declarations.join("\n\n")
}

// --- Local Font Processing ---

async function processLocalFont(
  font: FontConfig,
  ctx: BuildCtx,
): Promise<{ css: string; fontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> }> {
  const quartzRoot = ctx.argv.directory
  const fontPath = path.resolve(quartzRoot, font.localPath!)

  if (!fs.existsSync(fontPath)) {
    throw new Error(
      `Local font file not found: ${fontPath}\nHint: Path is resolved relative to quartz root (${quartzRoot})`,
    )
  }

  const ext = path.extname(fontPath).toLowerCase()
  if (![".ttf", ".otf", ".woff2", ".woff"].includes(ext)) {
    throw new Error(
      `Unsupported font format "${ext}" for "${font.name}". Supported: .ttf, .otf, .woff2, .woff`,
    )
  }

  if (font.subset?.enabled) {
    return await sliceLocalFont(font, fontPath, ctx)
  }

  // No slicing: emit font file directly with a simple @font-face
  const fontFileName = path.basename(fontPath, ext)
  const fontExt = ext.startsWith(".") ? ext : `.${ext}`
  const weights = font.weights ?? [400]
  const styles: Array<"normal" | "italic"> = font.includeItalic
    ? ["normal", "italic"]
    : ["normal"]

  const fontData = await fs.promises.readFile(fontPath)
  const fontSlug = joinSegments("static", "fonts", fontFileName) as FullSlug

  const format =
    ext === ".woff2"
      ? "woff2"
      : ext === ".woff"
        ? "woff"
        : ext === ".ttf"
          ? "truetype"
          : "opentype"

  const baseUrl = ctx.cfg.configuration.baseUrl
  if (!baseUrl) {
    throw new Error(`baseUrl must be defined when using local fonts in FontProvider`)
  }

  let unicodeRange = ""
  if (font.unicodeRanges && font.unicodeRanges.length > 0) {
    unicodeRange = `\n  unicode-range: ${font.unicodeRanges.join(", ")};`
  }

  const css = weights
    .flatMap((weight) =>
      styles.map(
        (style) => `@font-face {
  font-family: "${font.name}";
  font-style: ${style};
  font-weight: ${weight};
  font-display: swap;
  src: url("https://${baseUrl}/static/fonts/${fontFileName}${fontExt}") format("${format}");${unicodeRange}
}`,
      ),
    )
    .join("\n\n")

  return {
    css,
    fontFiles: [{ slug: fontSlug, ext: fontExt, content: fontData }],
  }
}

async function sliceLocalFont(
  font: FontConfig,
  fontPath: string,
  ctx: BuildCtx,
): Promise<{ css: string; fontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> }> {
  const baseUrl = ctx.cfg.configuration.baseUrl
  if (!baseUrl) {
    throw new Error(`baseUrl must be defined when using local fonts with subsetting in FontProvider`)
  }

  // Check cache keyed by file mtime
  const cacheDir = path.join(ctx.argv.directory, ".quartz-cache", "font-slices")
  const stat = await fs.promises.stat(fontPath)
  const cacheKey = `${path.basename(fontPath)}-${stat.mtimeMs}`
  const cachePath = path.join(cacheDir, cacheKey)

  if (fs.existsSync(cachePath)) {
    log(`Using cached font slices for ${font.name}`)
    return await loadCachedSlices(font, cachePath, baseUrl)
  }

  // Try to import cn-font-split
  let fontSplit: any
  try {
    const mod = await import("cn-font-split")
    fontSplit = mod.fontSplit ?? mod.default?.fontSplit ?? mod.default
  } catch {
    throw new Error(
      `cn-font-split is required for local font subsetting but is not installed.\n` +
        `Install it with: pnpm add -D cn-font-split`,
    )
  }

  log(`Slicing ${font.name} (this may take 1-2 minutes)...`)

  await fs.promises.mkdir(cachePath, { recursive: true })

  await fontSplit({
    FontPath: fontPath,
    destFold: cachePath,
    targetType: "woff2",
    chunkSize: font.subset?.targetKB ?? 70,
    css: {
      fileName: "font",
      fontFamily: font.name,
    },
    reporter: false,
  })

  return await loadCachedSlices(font, cachePath, baseUrl)
}

async function loadCachedSlices(
  font: FontConfig,
  cachePath: string,
  baseUrl: string,
): Promise<{ css: string; fontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> }> {
  const fontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> = []

  const files = await fs.promises.readdir(cachePath)
  const woff2Files = files.filter((f) => f.endsWith(".woff2"))

  let totalSize = 0
  for (const file of woff2Files) {
    const data = await fs.promises.readFile(path.join(cachePath, file))
    totalSize += data.length
    const slug = joinSegments("static", "fonts", path.basename(file, ".woff2")) as FullSlug
    fontFiles.push({ slug, ext: ".woff2", content: data })
  }

  const cssFile = files.find((f) => f.endsWith(".css"))
  let css = ""
  if (cssFile) {
    css = await fs.promises.readFile(path.join(cachePath, cssFile), "utf-8")
    // Rewrite relative URLs to absolute
    css = css.replace(
      /url\(["']?([^"')]+\.woff2)["']?\)/g,
      (_match, filename) => {
        const basename = path.basename(filename, ".woff2")
        return `url("https://${baseUrl}/static/fonts/${basename}.woff2")`
      },
    )
  }

  log(`Generated ${woff2Files.length} font subsets for ${font.name} (${Math.round(totalSize / 1024)}KB)`)

  return { css, fontFiles }
}

// --- Font Stacks ---

function buildFontStacks(fonts: FontConfig[]): {
  title: string
  header: string
  body: string
  code: string
} {
  const latinFonts = fonts.filter((f) => f.role === "latin" || f.role === "both")
  const cjkFonts = fonts.filter((f) => f.role === "cjk" || f.role === "both")

  const latinStack = latinFonts.map((f) => `"${f.name}"`).join(", ")
  const cjkStack = cjkFonts.map((f) => `"${f.name}"`).join(", ")

  const sansStack = [latinStack, cjkStack, DEFAULT_SANS_SERIF].filter(Boolean).join(", ")
  const monoStack = [latinStack, DEFAULT_MONO].filter(Boolean).join(", ")

  return {
    title: sansStack,
    header: sansStack,
    body: sansStack,
    code: monoStack,
  }
}

function generateCSSVariableOverrides(fonts: FontConfig[]): string {
  const stacks = buildFontStacks(fonts)
  return `:root {
  --titleFont: ${stacks.title};
  --headerFont: ${stacks.header};
  --bodyFont: ${stacks.body};
  --codeFont: ${stacks.code};
}
`
}

// --- CJK Typography CSS ---

function generateCJKTypographyCSS(): string {
  return `@layer cjk-typography {
  [lang^="zh"] article {
    text-autospace: ideograph-alpha ideograph-numeric;
    text-spacing-trim: trim-start;
    hanging-punctuation: first last;
    line-break: strict;
    word-break: normal;
    overflow-wrap: break-word;
    font-feature-settings: "chws" 1;
    letter-spacing: 0.02em;
  }

  [lang^="zh"] article p {
    text-align: justify;
    text-justify: inter-character;
    text-wrap: pretty;
    line-height: 1.9;
  }

  [lang^="ja"] article {
    text-autospace: ideograph-alpha ideograph-numeric;
    text-spacing-trim: trim-start;
    hanging-punctuation: first last;
    line-break: strict;
    word-break: normal;
    overflow-wrap: break-word;
    font-feature-settings: "chws" 1;
  }

  [lang^="ja"] article p {
    text-align: justify;
    text-wrap: pretty;
    line-height: 1.8;
  }

  [lang^="ko"] article {
    word-break: keep-all;
    overflow-wrap: break-word;
    line-break: strict;
  }

  [lang^="ko"] article p {
    text-align: justify;
    text-wrap: pretty;
    line-height: 1.8;
  }
}
`
}

// --- Main Plugin ---

export const FontProviderEmitterName = "FontProvider"

export const FontProvider: QuartzEmitterPlugin<Partial<FontProviderOptions>> = (userOpts) => {
  const opts: FontProviderOptions = { ...defaultOptions, ...userOpts }

  return {
    name: FontProviderEmitterName,
    async *emit(ctx, _content, _resources) {
      if (opts.fonts.length === 0) {
        log("No fonts configured, emitting empty stylesheet")
        yield write({
          ctx,
          slug: opts.outputFileName as FullSlug,
          ext: ".css",
          content: "/* FontProvider: no fonts configured */\n",
        })
        return
      }

      // Validate fonts
      const validFonts = opts.fonts.filter((f, i) => validateFontConfig(f, i))
      if (validFonts.length === 0) {
        warn("No valid fonts after validation, emitting empty stylesheet")
        yield write({
          ctx,
          slug: opts.outputFileName as FullSlug,
          ext: ".css",
          content: "/* FontProvider: no valid fonts configured */\n",
        })
        return
      }

      log(`Processing ${validFonts.length} font(s)...`)

      const cssParts: string[] = []
      const allFontFiles: Array<{ slug: FullSlug; ext: string; content: Buffer }> = []

      for (const font of validFonts) {
        try {
          if (font.source === "google") {
            const result = await fetchGoogleFont(font, ctx)
            cssParts.push(result.css)
            allFontFiles.push(...result.fontFiles)
          } else if (font.source === "cdn") {
            cssParts.push(generateCDNFontFace(font))
          } else if (font.source === "local") {
            const result = await processLocalFont(font, ctx)
            cssParts.push(result.css)
            allFontFiles.push(...result.fontFiles)
          }
        } catch (err: any) {
          console.error(
            styleText(
              "red",
              `[FontProvider] Failed to process font "${font.name}": ${err.message}`,
            ),
          )
          continue
        }
      }

      // Emit font files
      for (const fontFile of allFontFiles) {
        yield write({
          ctx,
          slug: fontFile.slug,
          ext: fontFile.ext,
          content: fontFile.content,
        })
      }

      // Generate CSS variable overrides
      cssParts.push(generateCSSVariableOverrides(validFonts))

      // Add CJK typography layer if enabled
      if (opts.enableCJKTypography) {
        cssParts.push(generateCJKTypographyCSS())
      }

      const combinedCSS = cssParts.join("\n\n")

      // Process through lightningcss for minification
      let outputCSS: string
      try {
        outputCSS = transform({
          filename: `${opts.outputFileName}.css`,
          code: Buffer.from(combinedCSS),
          minify: true,
          targets: {
            safari: (15 << 16) | (6 << 8),
            ios_saf: (15 << 16) | (6 << 8),
            edge: 115 << 16,
            firefox: 102 << 16,
            chrome: 109 << 16,
          },
          include: Features.MediaQueries,
        }).code.toString()
      } catch (err: any) {
        warn(`CSS transform failed: ${err.message}, emitting untransformed CSS`)
        outputCSS = combinedCSS
      }

      yield write({
        ctx,
        slug: opts.outputFileName as FullSlug,
        ext: ".css",
        content: outputCSS,
      })

      log(`Emitted ${opts.outputFileName}.css (${Math.round(outputCSS.length / 1024)}KB)`)
    },
    getQuartzComponents: () => [],
  }
}
