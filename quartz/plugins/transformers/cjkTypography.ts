import { Root as HTMLRoot } from "hast"
import { toString } from "hast-util-to-string"
import { QuartzTransformerPlugin } from "../types"

export interface CJKTypographyOptions {
  autoDetect: boolean
  defaultLang: "zh" | "ja" | "ko" | null
  minCJKRatio: number
}

const defaultOptions: CJKTypographyOptions = {
  autoDetect: true,
  defaultLang: null,
  minCJKRatio: 0.3,
}

const CJK_REGEX = /[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g
const HAN_REGEX = /[\u4e00-\u9fff]/g
const HIRAGANA_REGEX = /[\u3040-\u309f]/g
const HANGUL_REGEX = /[\uac00-\ud7af]/g

function detectCJKLang(
  text: string,
  defaultLang: "zh" | "ja" | "ko" | null,
): string | undefined {
  const hangulCount = text.match(HANGUL_REGEX)?.length ?? 0
  const hiraganaCount = text.match(HIRAGANA_REGEX)?.length ?? 0
  const hanCount = text.match(HAN_REGEX)?.length ?? 0

  if (hangulCount > 0) {
    return "ko"
  } else if (hiraganaCount > hanCount * 0.1) {
    return "ja"
  } else if (hanCount > 0) {
    return defaultLang ?? "zh"
  }

  return undefined
}

export const CJKTypography: QuartzTransformerPlugin<Partial<CJKTypographyOptions>> = (
  userOpts,
) => {
  const opts: CJKTypographyOptions = { ...defaultOptions, ...userOpts }

  return {
    name: "CJKTypography",
    htmlPlugins() {
      return [
        () => {
          return (tree: HTMLRoot, file) => {
            // Explicit lang in frontmatter always takes precedence
            const frontmatterLang = file.data.frontmatter?.lang
            if (frontmatterLang) {
              file.data.lang = frontmatterLang
              return
            }

            if (!opts.autoDetect) return

            // Extract text content from the HTML tree
            const text = toString(tree)
            const cjkChars = text.match(CJK_REGEX)?.length ?? 0
            const totalChars = text.replace(/\s/g, "").length

            if (totalChars === 0) return

            const cjkRatio = cjkChars / totalChars
            if (cjkRatio >= opts.minCJKRatio) {
              const lang = detectCJKLang(text, opts.defaultLang)
              if (lang) {
                file.data.lang = lang
              }
            }
          }
        },
      ]
    },
  }
}

declare module "vfile" {
  interface DataMap {
    lang: string
  }
}
