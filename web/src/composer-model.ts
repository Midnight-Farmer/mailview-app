/** Display helpers for the composer shell. Wire payloads stay in app.js. */

export type SendAsChoice = {
  value: string
  name: string
  email: string
  color: string
}

type Recipient = { raw: string; email: string }
export type ReplyRecipients = { to: Recipient[]; cc: Recipient[] }

function displayName(address: Recipient): string {
  const name = address.raw.split('<', 1)[0].trim().replace(/^"|"$/g, '').trim()
  return name || address.email
}

/** Use the addresses already parsed for sending, including quoted names with commas. */
export function recipientLine({ to, cc }: ReplyRecipients): string {
  if (!to.length) return ''
  const copies = cc.length ? ` · Cc ${cc.map(displayName).join(', ')}` : ''
  return `To ${to.map(displayName).join(', ')}${copies}`
}

export function replyTitle(count: number): string {
  return count > 1 ? `Reply all · ${count} recipients` : 'Reply'
}

/** Same words as the old From `<option>` text. */
export function sendAsLabel(name: string, email: string): string {
  const n = name.trim()
  return n ? `${n} <${email}>` : email
}

export const REMIND_OPTIONS = [
  { value: '', label: 'Off' },
  { value: '1', label: 'in 1 day' },
  { value: '2', label: 'in 2 days' },
  { value: '3', label: 'in 3 days' },
  { value: '7', label: 'in 1 week' },
] as const

