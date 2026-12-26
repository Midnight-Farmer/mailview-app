import { describe, expect, it } from 'vitest'
import { rankActions } from './palette-rank'

const actions = [
  { id: 'reply', label: 'Reply', shortcut: 'r' },
  { id: 'reply-all', label: 'Reply all', shortcut: 'Enter' },
  { id: 'done', label: 'Mark done', shortcut: 'e' },
  { id: 'undone', label: 'Mark not done / unsnooze', shortcut: '⇧E' },
  { id: 'snooze', label: 'Snooze…', shortcut: 'h' },
  { id: 'star', label: 'Star', shortcut: 's' },
  { id: 'labels', label: 'Labels…', shortcut: 'l' },
  { id: 'inbox', label: 'Go to inbox', shortcut: 'g i' },
  { id: 'starred', label: 'Go to starred', shortcut: 'g s' },
  { id: 'sent', label: 'Go to sent', shortcut: 'g t' },
  { id: 'drafts', label: 'Go to drafts', shortcut: 'g d' },
  { id: 'done-view', label: 'Go to done', shortcut: 'g e' },
  { id: 'snoozed', label: 'Go to snoozed', shortcut: 'g h' },
  { id: 'waiting', label: 'Go to waiting for reply', shortcut: 'g w' },
  { id: 'compose', label: 'Compose', shortcut: 'c' },
  { id: 'settings', label: 'Settings', shortcut: '⌘,' },
]

describe('rankActions', () => {
  it('keeps the original order when the query is empty or blank', () => {
    expect(rankActions(actions, '').map(a => a.id)).toEqual(actions.map(a => a.id))
    expect(rankActions(actions, '   ').map(a => a.id)).toEqual(actions.map(a => a.id))
  })

  it('ranks an exact label above a prefix, and a word prefix above a substring', () => {
    const ranked = rankActions(
      [
        { id: 'sub', label: 'Restart later' },
        { id: 'word', label: 'Go to starred' },
        { id: 'prefix', label: 'Starred mail' },
        { id: 'exact', label: 'Star' },
      ],
      'star',
    ).map(a => a.id)
    expect(ranked).toEqual(['exact', 'prefix', 'word', 'sub'])
  })

  it('is case-insensitive and ignores surrounding space', () => {
    expect(rankActions(actions, '  SETTINGS ').map(a => a.id)).toEqual(['settings'])
  })

  it('finds the phase-1 actions by a short query', () => {
    expect(rankActions(actions, 'snooze').map(a => a.id)).toEqual(['snooze', 'snoozed', 'undone'])
    expect(rankActions(actions, 'inbox').map(a => a.id)).toEqual(['inbox'])
    expect(rankActions(actions, 'label').map(a => a.id)).toEqual(['labels'])
    expect(rankActions(actions, 'compose').map(a => a.id)).toEqual(['compose'])
    expect(rankActions(actions, 'waiting').map(a => a.id)).toEqual(['waiting'])
    expect(rankActions(actions, 'done').map(a => a.id)).toEqual(['done', 'undone', 'done-view'])
  })

  it('drops actions that do not match, and does not match on the shortcut', () => {
    expect(rankActions(actions, 'zzzz')).toEqual([])
    expect(rankActions(actions, '⌘,').map(a => a.id)).toEqual([])
  })

  it('keeps earlier actions ahead when scores tie', () => {
    const ranked = rankActions(actions, 'go to').map(a => a.id)
    expect(ranked).toEqual(['inbox', 'starred', 'sent', 'drafts', 'done-view', 'snoozed', 'waiting'])
  })
})
