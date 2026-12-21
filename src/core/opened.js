// UTILS
// -----------------------------------------------------------------------------
import { TYPES } from "./model.js";

// SEPARATOR -------------------------------------------------------------------

const parse = (url) => {
  try { return new URL(url); } catch { return null; }
};

const bare = (host) => host.replace(/^www\./, "");

// "https://*.pinterest.com/*" covers the country sites next to the main one
const covers = (pattern, host) => {
  const wanted = pattern.match(/^https?:\/\/\*\.([^/]+)\//)?.[1];

  return Boolean(wanted) && (host === wanted || host.endsWith(`.${wanted}`));
};

// "/messages" covers "/messages/12", not "/messages-help"; "/" covers the whole site
const under = (page, path) => {
  const base = path.replace(/\/$/, "");

  return page === base || page.startsWith(`${base}/`);
};

/**
 * the types whose news stand on this page of the site
 * without own pages it is the page the extension opens; a start page shows no notifications, so it reads nothing
 * @param pages - paths for every type together, or { type: paths }, or null
 */
function typesOn(path, home, pages) {
  const all = Array.isArray(pages) ? pages : pages ? null : home === "/" ? [] : [home];

  return TYPES.filter((type) => (all ?? pages[type] ?? []).some((candidate) => under(path, candidate)));
}

/**
 * the accounts whose notifications a tab shows, with something new among them
 * accounts of one site are told apart by the path (the n-th mailbox of google); when the path says nothing, none is taken
 * @param url - address of the tab
 * @param accounts - connected accounts
 * @param {(account: Object) => {openUrl: string, hosts: string[], pages: string[]|Object|null}|null} siteOf
 * @return [{ account, types }], one account of a service at most
 */
export function openedNews(url, accounts, siteOf) {
  const page = parse(url);

  if (!page) return [];

  const found = new Map();

  for (const account of accounts) {
    const site = siteOf(account);
    const home = parse(site?.openUrl);

    if (!home) continue;
    if (bare(home.host) !== bare(page.host) && !site.hosts.some((pattern) => covers(pattern, page.host))) continue;

    const types = typesOn(page.pathname, home.pathname, site.pages);

    if (types.length) found.set(account.serviceId, [...(found.get(account.serviceId) ?? []), { account, types }]);
  }

  const isFresh = ({ account, types }) => types.some((type) => (account.counts[type] ?? 0) > (account.seen[type] ?? 0));

  return [...found.values()].filter((list) => list.length === 1).flat().filter(isFresh);
}