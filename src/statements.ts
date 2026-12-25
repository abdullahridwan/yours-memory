// Shared by the compiler and the briefing. Also bundled into the hook, so nothing heavy may be imported here.
export const CUE = /\b(use[sd]?|using|switch\w*|instead|no longer|always|never|must|do not|don['’]?t|prefer\w*|decid\w+|let['’]?s|go(?:ing)? with|drop\w*|remove[sd]?|rename\w*|replac\w+|migrat\w+|revert\w*|moved? to|from now on|actually|only|scrap\w*|deprecat\w+|supersed\w+|convention|rule|keep|stick|make sure|avoid|should|chang\w+|chose|choose|stop|nvm|never ?mind|back to|call it|name it)\b/i

export function splitStatements(text: string): string[] {
  const plain = text.replace(/(```|~~~)[\s\S]*?(\1|$)/g, '\n')
  const out: string[] = []
  for (const raw of plain.split(/\r?\n/)) {
    if (/^\s*>/.test(raw)) continue
    const line = raw.replace(/^\s*(?:(?:[-*+•#]+|\d+[.)])\s+|\[[ xX]\]\s*)+/, '')
    for (const part of line.split(/(?<=[.!?])(?<!\b(?:e\.g|i\.e|vs|etc)\.)\s+/i)) {
      const s = part.trim()
      if (s.length >= 8 && /\p{L}/u.test(s)) out.push(s.slice(0, 400))
    }
  }
  return out
}
