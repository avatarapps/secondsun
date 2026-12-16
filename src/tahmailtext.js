// Texts of tahmail.js. en = approved by Eva; the other languages are added by the translation step.
export const MAIL_T = {
  en: {
    upload: { subject: 'We got your drawings – {house}', head: '{house} is *in the works*',
      body: "It's usually ready within minutes, at most a few hours. We'll email you the link as soon as it is." },
    fix: { subject: '{house} is almost ready', head: '{house} is *almost ready*', body: 'To finish it we need:', button: 'Add the missing part' },
    ready: { subject: '{house} is ready', head: '{house} is *ready*', body: 'See {house} in 3D and on your own plot:', button: 'See {house}' },
    login: { subject: 'Your Try a House sign-in link', head: 'Your link is *here*',
      body: 'Sign in to Try a House. The link works for one hour. If you didn’t ask for it, ignore this e-mail.', button: 'Sign in' },
    team: { subject: 'You’re on the team at Try a House', head: 'Your team is *waiting*',
      body: '{from} added you to their houses on Try a House. The link works for 7 days. After that, ask for a new one at tryahouse.com/account — no password.', button: 'Sign in' },
    instr: { subject: 'How to put the houses on the website', head: 'Your website is *next*',
      body: '{from} asked us to send you how to put their houses on their website. Paste once. Every new house and every change appears on its own.',
      code: 'The code', orLink: 'Or link a button to:', questions: 'Questions? Reply to this e-mail.',
      guides: [
        ['WordPress', 'Edit the page, add a “Custom HTML” block, paste the code, then Update.'],
        ['Wix', 'Add → Embed Code → Embed HTML, paste the code, stretch it to full width and about 800 px high, then Publish.'],
        ['Squarespace', 'Edit the page, add a Code block, paste the code, then Save. If your plan has no Code block, use the link instead.'],
        ['Webflow', 'Add a Code Embed element, paste the code, Save & Close, then Publish.'],
      ] },
    // the prospect house: "Put it on your website — 7 days free" → this mail → the house is theirs → plan and card
    claim: { subject: 'Put {house} on your website', head: '{house} is *yours*',
      body: 'Confirm it’s you and {house} moves to your account, with every choice you made. Then pick a plan: the first 7 days are free. The link works for 24 hours.',
      button: 'Confirm and continue' },
    // the buyer's inquiry, to the maker (labels in the maker's language)
    inquiry: { subject: 'Inquiry: {house}', title: 'New inquiry for {house} from tryahouse.com', name: 'Name', email: 'E-mail', phone: 'Phone',
      plot: 'Plot', stage: 'Stage', when: 'When', photos: 'Plot photos', replyMail: 'Reply to this e-mail to write to {email} directly.', replyPhone: 'Call or text {phone} to answer.' },
    // follow-ups: DRAFTS, off until TAH_FOLLOWUP = "on"
    d1: { subject: '{house} on your own plot', head: '{house} is *on your plot*',
      body: 'Open {house} on your phone and stand it on a real plot, at real size. That’s what your buyers will do.', button: 'See {house}' },
    d3: { subject: '{house}: your buyers’ choices', head: '{house} is *yours to set*',
      body: 'Every cladding, colour and roof on {house} is yours to choose. Add what you sell, hide what you don’t.', button: 'See {house}' },
    d6: { subject: '{house}: the preview ends tomorrow', head: '{house} is *ending tomorrow*',
      body: 'Put {house} on your website and keep the link working. €149 a month, up to 5 houses.', button: 'Go live' },
    d9: { subject: '{house}: the preview has ended', head: '{house} is *paused*',
      body: 'The link to {house} is paused. Go live and it works again, on your own website too.', button: 'Go live' },
    unsub: { link: 'Unsubscribe', expiredT: 'Link expired', expired: 'This link no longer works. Write to hello@tryahouse.com and we’ll take you off the list.',
      doneT: 'You’re unsubscribed', done: 'We won’t send you more e-mails about your preview. Messages about your houses and your account still come.' },
  },
};
