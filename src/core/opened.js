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

/** something arrived since the account was last marked read */
export const hasFresh = (account) => TYPES.some((type) => account.prefs[type].mode !== "off" && (account.counts[type] ?? 0) > (account.seen[type] ?? 0));

/**
 * the accounts whose site a tab shows
 * accounts of one site are told apart by the path (the n-th mailbox of google); when the path says nothing, none is taken
 * @param url - address of the tab
 * @param accounts - connected accounts
 * @param {(account: Object) => {openUrl: string, hosts: string[], numbered: boolean}|null} siteOf - numbered: the path holds the number of the account
 * @return the matching accounts, one of a service at most
 */
export function openedAccounts(url, accounts, siteOf) {
  const page = parse(url);

  if (!page) return [];

  const found = new Map();

  for (const account of accounts) {
    const site = siteOf(account);
    const home = parse(site?.openUrl);

    if (!home) continue;
    if (bare(home.host) !== bare(page.host) && !site.hosts.some((pattern) => covers(pattern, page.host))) continue;
    if (site.numbered && !page.pathname.startsWith(home.pathname)) continue;

    found.set(account.serviceId, [...(found.get(account.serviceId) ?? []), account]);
  }

  return [...found.values()].filter((list) => list.length === 1).flat();
}