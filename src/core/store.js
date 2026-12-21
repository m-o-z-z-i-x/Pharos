// UTILS
// -----------------------------------------------------------------------------
import { browser } from "wxt/browser";
import { defaultSettings } from "./model.js";

// SEPARATOR -------------------------------------------------------------------

const KEYS = { accounts: "accounts", settings: "settings", digest: "digest" };

export const EXPORT_FORMAT = 1;

const area = () => browser.storage.local;

// writes read the whole list and put it back: two at once would lose one of them, so they go one after another
let writing = Promise.resolve();

const exclusive = (job) => {
  const run = writing.then(job);

  writing = run.catch(() => {});

  return run;
};

async function read() {
  const raw = await area().get(Object.values(KEYS));

  return {
    accounts: raw.accounts ?? [],
    settings: { ...defaultSettings(), ...(raw.settings ?? {}) },
    digest: raw.digest ?? [],
  };
}

export const store = {
  getAll: read,

  /** @param {import('./model.js').Account} account */
  putAccount: (account) => exclusive(async () => {
    const { accounts } = await read();
    const index = accounts.findIndex((stored) => stored.id === account.id);

    if (index === -1) accounts.push(account);
    else accounts[index] = account;

    await area().set({ accounts });
  }),

  putAccounts: (list) => exclusive(async () => {
    const { accounts } = await read();

    for (const account of list) {
      const index = accounts.findIndex((stored) => stored.id === account.id);

      if (index === -1) accounts.push(account);
      else accounts[index] = account;
    }

    await area().set({ accounts });
  }),

  removeAccount: (id) => exclusive(async () => {
    const { accounts } = await read();

    await area().set({ accounts: accounts.filter((stored) => stored.id !== id) });
  }),

  putSettings: (patch) => exclusive(async () => {
    const { settings } = await read();
    const next = { ...settings, ...patch };

    await area().set({ settings: next });

    return next;
  }),

  pushDigest: (items) => exclusive(async () => {
    if (!items.length) return;

    const { digest } = await read();

    await area().set({ digest: [...digest, ...items] });
  }),

  takeDigest: () => exclusive(async () => {
    const { digest } = await read();

    await area().set({ digest: [] });

    return digest;
  }),

  /**
   * settings and account list without secrets, for moving to another browser
   * @param inputOf - the non-secret connect fields of an account (the account number of a site), so it connects again by itself
   * @return the backup as json text
   */
  async exportSettings(inputOf = () => ({})) {
    const { accounts, settings } = await read();
    const safe = accounts.map(({ auth, log, counts, seen, error, awaitingLogin, placeholder, snoozeUntil, ...rest }) => ({ ...rest, input: inputOf({ ...rest, auth }) }));

    return JSON.stringify({ format: EXPORT_FORMAT, settings, accounts: safe }, null, 2);
  },

  wipe: () => exclusive(() => area().clear()),
};