// UTILS
// -----------------------------------------------------------------------------
import { TYPES } from "@/core/model.js";
import { t } from "@/i18n/vue.js";
import { getLocale } from "@/i18n/index.js";

// SEPARATOR -------------------------------------------------------------------

/**
 * alphabetical order in the language of the interface: case and accents do not matter, numbers go as numbers
 * @return a negative number, zero or a positive one, as sort expects
 */
export const byName = (first, second) => String(first ?? "").localeCompare(String(second ?? ""), getLocale(), { sensitivity: "base", numeric: true });

/**
 * accounts by the name of their service, then by their own name
 * @param nameOf - (account) => name of its service
 */
export const byServiceName = (nameOf) => (first, second) => byName(nameOf(first), nameOf(second)) || byName(first.label, second.label);

/** the account needs attention; a snoozed one stays silent about it until its time comes */
export const isTroubled = (account) => !account.snoozed && (account.state === "login" || account.state === "broken");

// a snoozed account has nothing fresh: it is not checked and tells nothing
const fresh = (account, type) => (account.snoozed ? 0 : Math.max(0, (account.counts[type] ?? 0) - (account.seen?.[type] ?? 0)));
/** important and not yet marked read */
const loud = (account) => TYPES.reduce((sum, type) => sum + (account.prefs[type].mode === "now" ? fresh(account, type) : 0), 0);

/** news not yet marked read, in every type that is not switched off */
const unread = (account) => TYPES.reduce((sum, type) => sum + (account.prefs[type].mode !== "off" ? fresh(account, type) : 0), 0);

const CATEGORIES = ["messengers", "social", "mail", "dev", "other"];

/**
 * the popup list: a group "new" with the services that have unread news (important ones first), then the categories of the catalog
 * accounts of one service stand together as one entry, services go a to z inside a group
 * @param serviceOf - (id) => description of the service, with its name and group
 * @return [{ key, entries: [{ serviceId, accounts }] }]; key is "new" or a category
 */
export function groupForList(accounts, serviceOf) {
  const nameOf = (account) => serviceOf(account.serviceId).name;
  const services = new Map();

  for (const account of [...accounts].sort(byServiceName(nameOf))) {
    if (!services.has(account.serviceId)) services.set(account.serviceId, { serviceId: account.serviceId, accounts: [] });

    services.get(account.serviceId).accounts.push(account);
  }

  const entries = [...services.values()];
  const news = entries.filter((entry) => entry.accounts.some(unread));
  const loudFirst = (first, second) => Number(second.accounts.some(loud)) - Number(first.accounts.some(loud));
  const groups = [{ key: "new", entries: news.sort(loudFirst) }];

  for (const key of CATEGORIES) groups.push({ key, entries: entries.filter((entry) => !news.includes(entry) && (serviceOf(entry.serviceId).group ?? "other") === key) });

  return groups.filter((group) => group.entries.length);
}

/**
 * whether the account follows this type: the service knows it and the mode is not off
 * @param a - account
 * @param type - notification type
 * @param typesOf - (account) => types of its service
 * @return true — the account belongs to the filter
 */
export const supports = (account, type, typesOf) => typesOf(account).includes(type) && account.prefs[type].mode !== "off";

/**
 * popup filter numbers: how many enabled services follow each type
 * @param accounts - enabled accounts
 * @param typesOf - (account) => types of its service
 * @return { all, dm, reply, react }
 */
export function filterCounts(accounts, typesOf) {
  const out = { all: accounts.length, dm: 0, reply: 0, react: 0 };

  for (const account of accounts) {
    for (const type of ["dm", "reply", "react"]) if (supports(account, type, typesOf)) out[type]++;
  }

  return out;
}

export function loudTotal(accounts) {
  return accounts.filter((account) => account.state === "ok" && account.enabled).reduce((sum, account) => sum + loud(account), 0);
}

export function whenText(at, now) {
  const seconds = Math.max(0, (now - at) / 1000);

  if (seconds < 60) return t("when.now");
  if (seconds < 3600) return t("when.min", { n: Math.floor(seconds / 60) });
  if (seconds < 86400) return t("when.hour", { n: Math.floor(seconds / 3600) });

  return t("when.day", { n: Math.floor(seconds / 86400) });
}

export function clock(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const hostOf = (url) => {
  try { return new URL(url).host; } catch { return url; }
};

const two = (number) => String(number).padStart(2, "0");

/** 14:05, independent of the browser locale */
export const hhmm = (at) => {
  const date = new Date(at);

  return `${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** 16.11 14:05 */
export const stamp = (at) => {
  const date = new Date(at);

  return `${two(date.getDate())}.${two(date.getMonth() + 1)} ${hhmm(at)}`;
};

/** the time of today as 14:05, of another day as 16.11 14:05 */
export const untilText = (at, now) => (new Date(at).toDateString() === new Date(now).toDateString() ? hhmm(at) : stamp(at));

/** one line of the check log: what the check found or why it failed */
export const logText = (entry) => (entry.ok ? (entry.delta ? t("account.logDelta", { n: entry.delta }) : t("account.logOk")) : t(`account.logError.${entry.error ?? "rule"}`));