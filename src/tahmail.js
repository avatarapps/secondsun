// Try a House: every e-mail to makers (and the inquiry the buyer sends them), in the maker's language.
// Languages: en (default), et, fi, sv, no, de. A text missing in a language falls back to English.
// Headings: "{house} is *ready*" — the part in *…* is set in the accent colour.
// The English texts are the ones Eva approved; the others say the same thing the way a local copywriter would.
import { MAIL_T } from './tahmailtext.js';

export const LANGS = ['en', 'et', 'fi', 'sv', 'no', 'de'];
export const langOk = (l) => LANGS.includes(l) ? l : 'en';
const escH = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => v[k] == null ? '' : String(v[k]));
const SERIF = "font-family:'Instrument Serif',Georgia,'Times New Roman',serif", SANS = "font-family:'Inter Tight',Helvetica,Arial,sans-serif";

// one text: t(lang, 'ready.subject', {house})
export function t(lang, key, v = {}) {
  const [k1, k2] = key.split('.');
  const pick = (l) => { const x = MAIL_T[l] && MAIL_T[l][k1]; return x && (k2 ? x[k2] : x); };
  const s = pick(langOk(lang)) ?? pick('en');
  if (Array.isArray(s)) return s;
  return s == null ? '' : fill(s, v);
}
const heading = (s) => escH(s).replace(/\*([^*]+)\*/g, `<i style="color:#A5532E">$1</i>`);
const plainHead = (s) => String(s).replace(/\*/g, '');

// the layout Eva approved 10.12 („Tootja kirjad.html“); body is HTML
export function makerHtml(lang, head, body, button, foot = '') {
  return `<!DOCTYPE html><html lang="${langOk(lang) === 'no' ? 'nb' : langOk(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#EEECE6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEECE6;margin:0;padding:0">
 <tr><td align="center" style="padding:40px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
   <tr><td style="${SERIF};font-size:26px;line-height:1;color:#1B1D1C;padding:0 0 28px;border-bottom:1px solid #1B1D1C">Try <i style="color:#A5532E">a</i> House</td></tr>
   <tr><td style="padding:36px 0 0;${SERIF};font-size:34px;line-height:1.15;color:#1B1D1C">${heading(head)}</td></tr>
   <tr><td style="padding:18px 0 0;${SANS};font-size:16px;line-height:1.6;color:#44484A">${body}</td></tr>${button ? `
   <tr><td style="padding:24px 0 0">
     <a href="${button.href}" style="display:inline-block;background:#1B1D1C;color:#F6F5F1;${SANS};font-size:16px;font-weight:500;text-decoration:none;padding:15px 22px">${escH(button.label)}</a>
   </td></tr>` : ''}
   <tr><td style="padding:40px 0 0;${SANS};font-size:12px;line-height:1.5;color:#6A6E70">Try a House · <a href="https://tryahouse.com" style="color:#6A6E70">tryahouse.com</a>${foot}</td></tr>
  </table>
 </td></tr>
</table></body></html>`;
}
const FOOT = '\n\nTry a House · tryahouse.com';

// a whole mail: {subject, text, html}. kind = a key of MAIL_T.en; v = values for {…}
export function mail(lang, kind, v = {}) {
  const T = (k) => t(lang, `${kind}.${k}`, v);
  const head = T('head'), body = T('body'), label = T('button');
  const button = v.href && label ? { href: v.href, label } : null;
  const bodyHtml = escH(body).replace(/\n/g, '<br>') + (v.extraHtml || '');
  return {
    subject: T('subject'),
    text: `${plainHead(head)}.\n\n${body}${v.extraText || ''}${button ? `\n\n${button.label}:\n${button.href}` : ''}${FOOT}`,
    html: makerHtml(lang, head, bodyHtml, button, v.footHtml || ''),
  };
}
