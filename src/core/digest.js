// UTILS
// -----------------------------------------------------------------------------
import { TYPES } from "./model.js";
import { t } from "@/i18n";

// SEPARATOR -------------------------------------------------------------------

/**
 * what came and where: a line per account, the ones with the most news first
 * @param {{accountId: string, type: string, delta: number}[]} items
 * @param {(accountId: string) => {name: string, mail: boolean}|null} describe - null for an account that is gone: its events are left out
 * @param {number} limit - how many lines fit, the accounts past them are only named
 * @returns {{title: string, lines: string[], total: number}|null}
 */
export function summarizeDigest(items, describe, limit = Infinity) {
  const byAccount = new Map();

  for (const { accountId, type, delta } of items) {
    const known = byAccount.get(accountId) ?? { about: describe(accountId), sums: {}, total: 0 };

    known.sums[type] = (known.sums[type] ?? 0) + delta;
    known.total += delta;
    byAccount.set(accountId, known);
  }

  const known = [...byAccount.values()].filter(({ about }) => about).sort((first, second) => second.total - first.total);

  if (!known.length) return null;

  const line = ({ about, sums }) => {
    // a direct message of a mailbox is a letter
    const parts = TYPES.filter((type) => sums[type]).map((type) => t(`types.count.${type === "dm" && about.mail ? "letter" : type}`, { n: sums[type] }, sums[type]));

    return `${about.name}: ${parts.join(", ")}`;
  };

  const total = known.reduce((sum, account) => sum + account.total, 0);
  const rest = known.slice(limit).map(({ about }) => about.name);
  const lines = known.slice(0, limit).map(line);

  if (rest.length) lines.push(t("notify.more", { list: rest.join(", ") }));

  return { title: t("digest.title", { n: total }, total), lines, total };
}