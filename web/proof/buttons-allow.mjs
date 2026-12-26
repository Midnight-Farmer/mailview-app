// Controls that the walk does not press at a size, each with its reason. Keep this list short:
// buttons.mjs fails when a control is missing here, when a control named here gets pressed, when
// one that is "not shown" at a size does show, and when one named for some sizes is pressed at none.
const any = (...parts) => { const re = new RegExp(parts.join('|')); return e => re.test(e.id.slice(e.file.length + 1)) || re.test(e.id) }
const only = (...types) => e => e.events.every(t => types.includes(t))
const rules = [
  { why: 'macOS window and menu; no such window in the test browser', match: e => e.native },
  { why: 'the colour panel of the system is outside the page; the walk gives its answer to the page', match: any('#accentCustom$', '#bgCustom$', "field\\.id === '(accent|bg)Custom'$", '#settings input$') },
  { why: 'only Android sends this for its Back button; elsewhere the Escape key is handled first', match: any('^#paletteRoot cancel') },

  { size: 'phone', why: 'needs a keyboard', match: e => !!(e.key || e.after) || only('keydown')(e) || any('^ui/thread.js document click$')(e) },
  { size: 'phone', why: 'needs a mouse', match: e => any('^(d wheel|window pointer|#cvBody .cv-col pointerdown|d auxclick|#cvBody dblclick|button pointermove|#tabs contextmenu)')(e) },
  { size: 'phone', why: 'Chrome does not send the menu event for the finger of a test', match: any('^(box|week) contextmenu') },
  { size: 'phone', why: 'a finger opens the phone command list only from the list, where no conversation or draft is open',
    match: any("^palette: '(Done|Snooze|Labels|Unsubscribe|Send'|Send later|Remind me|Move to inbox|Trash|Star /|Mark read|Mute conv|Cycle|Watch|Silence|Use default|Block|Next message|Previous message|Person panel|Dark /|View att|Load images|Reply|Forward|Quick reply|New event from|Return to draft)", '^palette: label \\(2\\)') },
  { size: 'phone', hidden: true, why: 'only on the Mac that holds the accounts and runs the agents',
    match: any('^\\.icon-btn click', '#agentOffer', "^Retry: '(load Slack|load your devices|remove this account|add this account)", 'data-page="accounts"', "b\\.id === 'devPair'", 'd\\.unpair', "settingsAdd'", 'dataset\\.(rm|calOn)', "#setCal'\\)\\.closest", '#setStandby$', "'Add account'", 'data-unpair', 'data-slack-off', '\\.slack-add', '#addAccount', 'Remove account', 'data-add-account') },
  { size: 'phone', why: 'drafts of an agent and Slack workspaces are handled on the Mac; here the same field and page have nothing of them',
    match: any('S\\.compose\\?\\.agent$', 'c\\.replacing', '#cBody beforeinput', '#setSlack') },
  { size: 'phone', why: 'can be read here, but changed only on the Mac', match: any('#setVault$') },
  { size: 'phone', hidden: true, why: 'shown only at desktop size; a phone has its own button for it',
    match: any('#(sorterBtn|agendaBtn|composeBtn|commandsBtn|helpBtn|settingsBtn|sideToggle|moreViews|cvNext|cvPrev|cCancel|welcomeKeys) ', '#cSendOptions click$', '#cClose click \\(2\\)', '^#tabs click', 'account-menu', "'Show in All inboxes'", 'data-ract', 'data-pick', 'grammar-popover.tsx (document pointerdown|button mousedown)', '#pickHeader click b', 'data-cgroup', '#chatConv \\[data-cflag\\]', 'imgbar \\[data-img="always"\\]', '^listBox click (not )?(ra|!r\\.row\\.sid && e\\.shiftKey)', '#chatBody click b\\?\\.dataset\\.(flag|act)', '^#event mousedown', 'data-browser', '^VIEWS: week', 'Insert link click \\(2\\)', 'IconButton click \\(3\\)', '^ui/chats.js b click$') },

  { size: 'desktop', why: 'a finger movement or the Back button of a phone', match: e => e.phone || e.events.every(t => /^(touch|popstate)/.test(t)) || any('pull to refresh', 'drag down to close', 'pointercancel')(e) },
  { size: 'desktop', hidden: true, why: 'shown only at phone size; a desktop has its own button or key for it',
    match: any('#(agScrim|cvScrim|srScrim|psScrim|evFootCancel|cvRange|discardSavedDraft|settingsBack|sideClose|sideScrim|sideBtn|titleMenu|searchScope|phone(?!Views)\\w+|searchBtn|cancelSearch|composeFab|dismissGuide|selectMode|backBtn|prevThread|nextThread|welcomeClose|cFilesToggle) ', "#cvPop click b\\?\\.", 'grammar-popover.tsx window keydown', "^document keydown sheetOpen", '^listBox pointerdown', 'getMonth\\(\\)', "dataset\\.pact === 'reply'", '^#search keydown phone', 'data-cback', 'data-cmore', '^c\\.(starred|muted|unread) \\?', "^'(Group|Open in browser)'", "'All inboxes' : f", "'(Insert link|Discard draft)'", '#cSendOptions (mousedown|click \\(2\\))', '#cClose click$') },
  { size: ['desktop', 'phone'], why: 'closes the drawer that the sidebar is between phone and desktop size', match: any('\\.side-foot') },
]
// Between the two, the sidebar is a drawer: these are pressed there once more.
export const inDrawer = any('\\.side-foot', '#(sideToggle|sideScrim|agendaBtn|composeBtn|commandsBtn|helpBtn|settingsBtn|moreViews|addAccount) ', '^views: (inbox|starred|drafts)', 'data-mode=', '^#tabs click', 'account-menu', '#splits click')
const rule = (e, size) => rules.find(r => (!r.size || r.size.includes(size)) && r.match(e))
export const allowed = (e, size) => rule(e, size)?.why || ''
export const hidden = (e, size) => !!rule(e, size)?.hidden
export const sized = (e, size) => !!rule(e, size)?.size
