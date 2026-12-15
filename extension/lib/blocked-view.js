// Fills in the blocked page (blocked.html). Shared by the extension, which
// shows the real page, and the dashboard, whose preview runs this same code
// on a copy of blocked.html (see scripts/shared.mjs). No chrome.* APIs here.
import { alwaysBlockedBy, localTime, nextChange, formatClock, siteOf } from './policy.js';

export const DEFAULT_MESSAGE = "Your organization doesn't allow this site right now.";
export const ALWAYS_MESSAGE = 'Your organization never allows this site.';

// `config` is a normalizeConfig() result and `date` the current time. `list`
// picks the version to show: a list name ('' for "Other") for "Always
// blocked", null for blocked by the rules; left out, it follows the settings.
// Returns the "Always blocked" list shown, or null.
export function renderBlockedPage(doc, { url, config, date, list }) {
  const $ = (id) => doc.getElementById(id);
  const web = /^https?:/.test(url);
  if (list === undefined) list = web ? alwaysBlockedBy(url, config) : null;
  const always = list !== null;

  $('url').textContent = url;
  $('tag').hidden = !always;
  $('tag').textContent = list ? 'Always blocked: ' + list : 'Always blocked';
  $('message').textContent = always ? ALWAYS_MESSAGE : config.blockMessage || DEFAULT_MESSAGE;
  // An always-blocked site can't be retried or temporarily allowed.
  $('retry').hidden = always;
  const canAllow = !always && web && !!config.overridePassword;
  $('tempAllow').hidden = !canAllow;
  if (canAllow) $('siteName').textContent = siteOf(new URL(url).hostname);

  const now = localTime(date, config.timezone);
  const next = !always && config.schedules.length ? nextChange(config, now) : null;
  $('next').hidden = !next;
  $('next').textContent = next ? 'Access rules change ' + formatClock(next, now) + '.' : '';
  return list;
}
