/** A heading like "Go to" is visible alongside a command but isn't part of its name. */
export type Rankable = {
  label: string
  group?: string
}

/**
 * Filter and rank commands for the palette.
 * Empty query keeps the original order.
 * Otherwise: exact label, then label prefix, then a word prefix, then a
 * substring (earlier in the label ranks first). Original order breaks ties.
 * A query that matches nothing returns an empty list.
 */
export function rankActions<T extends Rankable>(actions: readonly T[], query: string): readonly T[] {
  const q = query.trim().toLowerCase()
  if (!q) return actions
  const scored: { item: T; score: number; index: number }[] = []
  actions.forEach((item, index) => {
    const score = scoreLabel(item.label, q)
    if (score !== null) scored.push({ item, score, index })
    else if (item.group && `${item.group} ${item.label}`.toLowerCase().startsWith(q)) {
      scored.push({ item, score: 5, index })
    }
  })
  scored.sort((a, b) => a.score - b.score || a.index - b.index)
  return scored.map(row => row.item)
}

function scoreLabel(label: string, q: string): number | null {
  const text = label.toLowerCase()
  // The ellipsis signals another step, not a character the user needs to type.
  if (text === q || text === `${q}…`) return 0
  if (text.startsWith(q)) return 1
  const at = text.indexOf(q)
  if (at < 0) return null
  for (let i = at; i !== -1; i = text.indexOf(q, i + 1)) {
    if (!/[\p{L}\p{N}]/u.test(text[i - 1])) return 2
  }
  return 3 + at / 1000
}
