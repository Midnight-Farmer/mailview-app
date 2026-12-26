import { describe, expect, it } from 'vitest'
import { REMIND_OPTIONS, recipientLine, replyTitle, sendAsLabel } from './composer-model'

describe('sendAsLabel', () => {
  it('uses name and email when a name is set', () => {
    expect(sendAsLabel('Me', 'me@example.com')).toBe('Me <me@example.com>')
  })

  it('uses the email alone when the name is blank', () => {
    expect(sendAsLabel('  ', 'me@example.com')).toBe('me@example.com')
    expect(sendAsLabel('', 'alt@example.com')).toBe('alt@example.com')
  })
})

describe('reply recipients', () => {
  const mara = { raw: 'Mara Wren <mara@example.org>', email: 'mara@example.org' }
  const jo = { raw: 'Jo Okafor <jo@example.org>', email: 'jo@example.org' }

  it('uses the current recipient count as people are added or removed', () => {
    expect(replyTitle(0)).toBe('Reply')
    expect(replyTitle(1)).toBe('Reply')
    expect(replyTitle(2)).toBe('Reply all · 2 recipients')
    expect(replyTitle(3)).toBe('Reply all · 3 recipients')
  })

  it('names the people receiving the reply and its copies', () => {
    expect(recipientLine({ to: [mara], cc: [jo] })).toBe('To Mara Wren · Cc Jo Okafor')
  })

  it('preserves quoted names and bare email addresses', () => {
    const to = [{ raw: '"Vale, Jo" <jo@example.org>', email: 'jo@example.org' }, { raw: '<lee@example.org>', email: 'lee@example.org' }]
    expect(recipientLine({ to, cc: [] })).toBe('To Vale, Jo, lee@example.org')
  })

  it('leaves the fields open if a reply has no To address', () => {
    expect(recipientLine({ to: [], cc: [jo] })).toBe('')
  })
})

describe('REMIND_OPTIONS', () => {
  it('keeps the values the send path reads', () => {
    expect(REMIND_OPTIONS.map(o => o.value)).toEqual(['', '1', '2', '3', '7'])
  })
})
