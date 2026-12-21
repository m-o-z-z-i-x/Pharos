// UTILS
// -----------------------------------------------------------------------------
import { createAccount, TYPES, MAX_ACCOUNTS } from "@/core/model.js";
import { markSeen, isNew } from "@/core/diff.js";
import { openedNews } from "@/core/opened.js";
import { badgeFor } from "@/core/badge.js";
import { isQuiet, nextQuietChange } from "@/core/quiet.js";
import { nextWake, isSnoozed, snoozeEnd } from "@/core/schedule.js";
import { summarizeDigest } from "@/core/digest.js";
import { EXPORT_FORMAT } from "@/core/store.js";
import { runDue } from "./runner.js";
import { buildInstant, buildProblem, buildDigest, buildConnectResult, setBadge } from "./notify.js";
import { DriverError } from "@/drivers/contract.js";
import { t } from "@/i18n";

// SEPARATOR -------------------------------------------------------------------

const LOGIN_TIMEOUT_MS = 10 * 60_000;

// lines of the digest that a system notification shows whole, and that fit the popup without pushing the list away
const DIGEST_LINES = 4;
const DIGEST_LINES_POPUP = 3;

// services restored from a backup side by side, as many as the checks run at once
const RESTORE_LANES = 5;

// an account that was never signed in: from a backup, or one a check broke before its first sign-in
const isWaiting = (account) => account.placeholder || ((account.state === "login" || account.state === "broken") && !account.baselined);

// a snoozed account is never "new": it is not checked, its numbers are old
const publicAccount = ({ auth, ...rest }, now) => {
  const snoozed = isSnoozed(rest, now);

  return { ...rest, snoozed, isNew: !snoozed && isNew(rest) };
};

const serviceMeta = (driver) => ({
  id: driver.id, name: driver.name, mono: driver.mono, group: driver.group, method: driver.method,
  api: driver.api, multi: driver.multi, types: driver.types, fields: driver.fields, rule: Boolean(driver.rule),
  hostsPreview: driver.rule ? driver.hosts({}) : null, version: driver.version ?? null, addAccountUrl: driver.addAccountUrl ?? null,
});

/**
 * everything the background does, without browser wiring, so it can be tested
 * @param {Object} deps
 */
export function createService({ browser, registry, store, ctx, now, sleep, notifier, loadCatalog, onCatalog }) {
  let catalogInfo = null;
  let busy = Promise.resolve();

  /** serialize state-changing work so two checks never interleave */
  const exclusive = (task) => {
    const run = busy.then(task, task);

    busy = run.catch(() => {});

    return run;
  };

  const nameOf = (account) => registry.get(account.serviceId)?.name ?? account.serviceId;

  /**
   * take the access to these sites back, each on its own: the browser refuses a whole call that names a required permission
   * (the dev build holds its local server), and one site that will not go must not keep the others
   * @param origins - match patterns
   */
  async function revokeSites(origins) {
    const required = new Set(browser.runtime?.getManifest?.().host_permissions ?? []);

    await Promise.all([...new Set(origins)].filter((origin) => origin !== "<all_urls>" && !required.has(origin)).map((origin) => browser.permissions.remove({ origins: [origin] }).catch(() => false)));
  }

  // an account still waiting for its server has no address to give: that must not stop a removal or the wipe
  const hostsOf = (account) => {
    try {
      return registry.get(account.serviceId)?.hosts({ ...account.auth, auth: account.auth }) ?? [];
    } catch {
      return [];
    }
  };

  async function refreshBadge() {
    const { accounts, settings } = await store.getAll();

    await setBadge(browser, badgeFor(accounts, settings, isQuiet(settings, new Date(now())), now()));
  }

  /** one alarm for the next thing to do; creating it again replaces the old one */
  async function scheduleTick() {
    const { accounts, settings, digest } = await store.getAll();
    const date = new Date(now());
    const when = nextWake({ accounts, settings, digest, now: now(), quietChange: nextQuietChange(settings, date) });

    await browser.alarms?.create?.("tick", { when });
  }

  async function check(only) {
    const { accounts, settings } = await store.getAll();
    const quiet = isQuiet(settings, new Date(now()));
    // an account of a backup that was never signed in has no token: checking it would only break it
    const result = await runDue({ now: now(), accounts: accounts.filter((account) => !account.placeholder), getDriver: (id) => registry.get(id), ctx, quiet, sleep, only });

    await store.putAccounts(result.accounts);
    await store.pushDigest(result.toDigest);

    for (const { account, events, sender } of result.instant) {
      await notifier.show(buildInstant(account, nameOf(account), events, settings, quiet, sender), settings.sound.name);
    }

    if (settings.notifyProblems) for (const account of result.problems) await notifier.show(buildProblem(account, nameOf(account)));
    await refreshBadge();

    return result;
  }

  // several accounts of one service are told apart by their own names
  const describerOf = (accounts) => (id) => {
    const account = accounts.find((candidate) => candidate.id === id);

    if (!account) return null;

    const name = nameOf(account);
    const alone = accounts.filter((candidate) => candidate.serviceId === account.serviceId).length === 1;

    return { name: alone || !account.label || account.label === name ? name : `${name} ${account.label}`, mail: registry.get(account.serviceId)?.group === "mail" };
  };

  async function flushDigest({ force = false } = {}) {
    const { accounts, settings } = await store.getAll();

    if (!force && isQuiet(settings, new Date(now()))) return { ok: true, sent: false };
    if (!force && now() - (settings.lastDigestAt ?? 0) < settings.digestEvery * 60_000) return { ok: true, sent: false };

    await store.putSettings({ lastDigestAt: now() });

    const items = await store.takeDigest();

    const summary = summarizeDigest(items, describerOf(accounts), DIGEST_LINES);

    if (summary) await notifier.show(buildDigest(summary));

    return { ok: true, sent: Boolean(summary) };
  }

  // the same signed-in identity must not be added twice; a generic label (the service name) says nothing about who it is
  const sameIdentity = (account, serviceId, label, driver) =>
    account.serviceId === serviceId && Boolean(label) && label !== driver.name && account.label?.toLowerCase() === label.toLowerCase();

  // the browser closes the popup while it shows the permission prompt, so the popup leaves what it wanted to
  // connect here first; once the permission is granted this finishes the job and says how it went
  const PENDING_TTL = 10 * 60_000;
  const memory = browser.storage?.session ?? browser.storage.local;
  const pendingKey = "pendingConnect";

  // pick: the person still has to choose which account of the browser to connect
  async function queueConnect({ serviceId, input, pick = false }) {
    await memory.set({ [pendingKey]: { serviceId, input: input ?? {}, pick, at: now() } });

    return { ok: true };
  }

  async function takePending() {
    const { [pendingKey]: pending } = await memory.get(pendingKey);

    await memory.remove(pendingKey);

    return pending && now() - pending.at < PENDING_TTL ? pending : null;
  }

  // the permission was granted: if the popup is still alive it takes the pending connect itself within a moment
  async function resumeConnect({ wait = 1500 } = {}) {
    await sleep(wait);

    const pending = await takePending();

    if (!pending) return { ok: true, resumed: false };

    const driver = registry.get(pending.serviceId);

    if (!driver) return { ok: false };

    // the choice of an account needs a page: the settings open on the connect panel of this service
    if (pending.pick) {
      await browser.tabs.create({ url: browser.runtime.getURL(`options.html#connect=${encodeURIComponent(pending.serviceId)}`) });

      return { ok: true, resumed: true, status: "pick" };
    }

    const result = await exclusive(() => connect({ serviceId: pending.serviceId, input: pending.input, fromQueue: true }));

    await notifier.show(buildConnectResult(driver.name, result, pending.serviceId), settingsSound());

    return { ok: true, resumed: true, status: result.status };
  }

  const settingsSound = () => "soft";

  async function connect({ serviceId, input, fromQueue = false }) {
    // the popup is alive and connects by itself: the queued copy must not run a second time
    if (!fromQueue) await memory.remove(pendingKey);

    const driver = registry.get(serviceId);

    if (!driver) return { status: "error", error: "unknown-service" };

    const { settings } = await store.getAll();
    const field = driver.fields?.[0];

    // an account still waiting for its sign-in is this very connect, not a second account of the service
    const placeholderOf = (accounts) => accounts.find((candidate) => candidate.serviceId === serviceId && isWaiting(candidate) && candidate.label === driver.name && (!field || String(candidate.auth?.[field.key]) === String(input?.[field.key] ?? field.default ?? "")));

    try {
      const { auth, label } = await driver.connect(ctx, input ?? {});
      const { accounts } = await store.getAll();
      const placeholder = placeholderOf(accounts);
      const others = accounts.filter((candidate) => candidate !== placeholder);
      // a service with one account per browser can not get a second one, even when its name is unknown
      const taken = driver.multi ? others.some((candidate) => sameIdentity(candidate, serviceId, label, driver)) : others.some((candidate) => candidate.serviceId === serviceId);

      if (taken) return { status: "error", error: "duplicate", detail: label };

      // signed in on the site already: the waiting account is finished here instead of being reported as added twice
      if (placeholder) {
        await store.putAccount({ ...placeholder, auth, label, state: "pending", error: null, awaitingLogin: null, nextCheckAt: 0, placeholder: false });
        await check([placeholder.id]);

        if (placeholder.awaitingLogin?.tabId != null) await browser.tabs.remove(placeholder.awaitingLogin.tabId).catch(() => {});

        return { status: "ok", accountId: placeholder.id };
      }

      if (others.filter((candidate) => candidate.serviceId === serviceId).length >= MAX_ACCOUNTS) return { status: "error", error: "limit" };

      const account = createAccount({ serviceId, label, auth, interval: settings.defaultInterval, defaults: driver.defaults });

      await store.putAccount(account);
      await check([account.id]);

      return { status: "ok", accountId: account.id };
    } catch (thrown) {
      const failure = thrown instanceof DriverError ? thrown : new DriverError("rule", String(thrown?.message ?? thrown));

      if (failure.kind !== "login" || !driver.loginUrl) return { status: "error", error: failure.kind, detail: failure.detail };

      // a second try while the first one still waits for the sign-in goes on with the same account
      const waiting = placeholderOf((await store.getAll()).accounts);

      if (waiting) return { status: "login-required", accountId: waiting.id };

      const auth = field ? { [field.key]: String(input?.[field.key] ?? field.default ?? "") } : {};
      const account = { ...createAccount({ serviceId, label: driver.name, auth, interval: settings.defaultInterval, defaults: driver.defaults }), state: "login", error: { kind: "login" } };

      await store.putAccount(account);
      await refreshBadge();

      return { status: "login-required", accountId: account.id };
    }
  }

  /** open the sign-in page once and remember it; loginTick finishes the job, so it survives the worker sleeping */
  async function awaitLogin({ accountId }) {
    const { accounts } = await store.getAll();
    const account = accounts.find((candidate) => candidate.id === accountId);
    const driver = account && registry.get(account.serviceId);

    if (!driver?.loginUrl) return { status: "error", error: "no-login-url" };
    if (account.awaitingLogin && account.awaitingLogin.until > now()) return { status: "waiting" };

    const tab = await browser.tabs.create({ url: driver.loginUrl({ ...account.auth, auth: account.auth }), active: true });

    await store.putAccount({ ...account, awaitingLogin: { tabId: tab?.id ?? null, until: now() + LOGIN_TIMEOUT_MS } });
    await browser.alarms?.create?.("login", { periodInMinutes: 0.5 });

    return { status: "waiting" };
  }

  async function loginTick() {
    const { accounts } = await store.getAll();
    const waiting = accounts.filter((account) => account.awaitingLogin);

    for (const account of waiting) {
      const driver = registry.get(account.serviceId);

      if (!driver || now() > account.awaitingLogin.until) {
        await store.putAccount({ ...account, awaitingLogin: null });
        continue;
      }

      try {
        const { auth, label } = await driver.connect(ctx, account.auth);

        // signed in as someone already connected: the placeholder goes away, the window reports the duplicate
        if (accounts.some((other) => other.id !== account.id && sameIdentity(other, account.serviceId, label, driver))) {
          await store.removeAccount(account.id);

          if (account.awaitingLogin.tabId != null) await browser.tabs.remove(account.awaitingLogin.tabId).catch(() => {});

          continue;
        }

        await store.putAccount({ ...account, auth, label, state: "pending", error: null, awaitingLogin: null, nextCheckAt: 0, placeholder: false });
        await check([account.id]);

        if (account.awaitingLogin.tabId != null) await browser.tabs.remove(account.awaitingLogin.tabId).catch(() => {});
      } catch (thrown) {
        // a bot check passes by itself: the sign-in is still awaited
        if (thrown?.kind === "login" || thrown?.detail === "bot-check") continue;
        await store.putAccount({ ...account, awaitingLogin: null, error: { kind: thrown?.kind ?? "rule", detail: thrown?.detail ?? "" } });
      }
    }

    if (!waiting.length || !(await store.getAll()).accounts.some((account) => account.awaitingLogin)) await browser.alarms?.clear?.("login");
  }

  /**
   * a tab for each account with important news, all marked read
   * the popup closes once a tab takes the focus, so the background opens them behind and shows the first at the end
   * @param ids - the accounts the window shows, in its order
   */
  async function openImportant({ ids = [] }) {
    const { accounts } = await store.getAll();
    const news = ids.map((id) => accounts.find((account) => account.id === id)).filter((account) => account?.enabled && publicAccount(account, now()).isNew && registry.get(account.serviceId));

    if (!news.length) return { ok: true, opened: 0 };

    await store.putAccounts(news.map((account) => markSeen(account)));
    await refreshBadge();

    const urls = [...new Set(news.map((account) => registry.get(account.serviceId).openUrl(account)))];
    const tabs = [];

    for (const url of urls) tabs.push(await browser.tabs.create({ url, active: false }));

    await browser.tabs.update(tabs[0].id, { active: true });

    return { ok: true, opened: tabs.length };
  }

  /** the person looks at the notifications of a service on its site: what this page shows is read, as after «mark as read» */
  async function siteOpened(url) {
    const { accounts, settings } = await store.getAll();

    if (!settings.readOnOpen) return;

    const siteOf = (account) => {
      const driver = registry.get(account.serviceId);

      return driver && { openUrl: driver.openUrl(account), hosts: driver.rule ? driver.hosts({}) : [], pages: driver.pages ?? null };
    };

    const read = openedNews(url, accounts.filter((account) => account.enabled && !account.placeholder), siteOf);

    if (!read.length) return;

    await store.putAccounts(read.map(({ account, types }) => markSeen(account, types)));
    await refreshBadge();
  }

  async function notificationClicked(id) {
    const [kind, accountId] = String(id).split(":");

    await browser.notifications?.clear?.(id);

    const { accounts } = await store.getAll();
    const account = accounts.find((candidate) => candidate.id === accountId);
    const options = (hash) => browser.tabs.create({ url: browser.runtime.getURL(`options.html#${hash}`) });

    if (kind === "login" && account) {
      // the sign-in page opens at once and loginTick finishes the connect, as the button of the panel does
      const result = await awaitLogin({ accountId: account.id });

      if (result.status !== "waiting") await options(`login=${encodeURIComponent(account.id)}`);
    } else if (kind === "account" && account) {
      await options(`account=${encodeURIComponent(account.id)}`);
    } else if (kind === "connect" && registry.get(accountId)) {
      await options(`connect=${encodeURIComponent(accountId)}`);
    } else if (kind === "acc" && account) {
      const driver = registry.get(account.serviceId);

      if (driver) await browser.tabs.create({ url: driver.openUrl(account) });

      await store.putAccount(markSeen(account));
      await refreshBadge();
    } else if (kind === "problem" && account) {
      // a lost sign-in goes straight to signing in again, any other trouble to the settings of this account
      const hash = account.state === "login" ? "login" : "account";

      await options(`${hash}=${encodeURIComponent(account.id)}`);
    } else {
      await browser.runtime.openOptionsPage();
    }
  }

  async function removeAccount({ id }) {
    const { accounts } = await store.getAll();
    const gone = accounts.find((account) => account.id === id);

    if (!gone) return { ok: true };

    await store.removeAccount(id);

    const stillUsed = new Set(accounts.filter((account) => account.id !== id).flatMap(hostsOf));
    const free = hostsOf(gone).filter((host) => !stillUsed.has(host));

    await revokeSites(free);

    await refreshBadge();

    return { ok: true };
  }

  async function setAccount({ id, patch }) {
    const { accounts } = await store.getAll();
    const account = accounts.find((candidate) => candidate.id === id);

    if (!account) return { ok: false, error: "not-found" };

    const allowed = {};

    for (const key of ["interval", "enabled", "label", "extras"]) if (key in patch) allowed[key] = patch[key];

    const prefs = { ...account.prefs };

    for (const t of TYPES) if (patch.prefs?.[t]) prefs[t] = { ...prefs[t], ...patch.prefs[t] };

    await store.putAccount({ ...account, ...allowed, prefs });
    await refreshBadge();

    return { ok: true };
  }

  // the fields a person types or picks to connect, minus passwords: enough to connect the same account again
  const inputOf = (account) => {
    const input = {};

    for (const field of registry.get(account.serviceId)?.fields ?? []) {
      if (field.kind !== "password" && account.auth?.[field.key] != null) input[field.key] = String(account.auth[field.key]);
    }

    return input;
  };

  /**
   * silence one account for an hour or until tomorrow's morning; "off" brings it back at once
   * @param id - account id
   * @param until - "hour", "tomorrow" or "off"
   */
  async function snoozeAccount({ id, until }) {
    const { accounts, settings } = await store.getAll();
    const account = accounts.find((candidate) => candidate.id === id);

    if (!account || !["hour", "tomorrow", "off"].includes(until)) return { ok: false, error: "not-found" };

    // bringing it back makes it due now, so the check does not wait for the old schedule
    await store.putAccount({ ...account, snoozeUntil: until === "off" ? 0 : snoozeEnd(until, settings, new Date(now())), ...(until === "off" ? { nextCheckAt: 0 } : {}) });
    await refreshBadge();

    return { ok: true };
  }

  const readBackup = (json) => {
    let data;

    try { data = JSON.parse(json); } catch { return { error: "parse" }; }

    return data?.format === EXPORT_FORMAT ? { data } : { error: "format" };
  };

  // a service with one account per browser has the same account whatever its name became
  const ownOf = (accounts, imported) => {
    const multi = registry.get(imported.serviceId)?.multi;

    return accounts.find((account) => !isWaiting(account) && account.serviceId === imported.serviceId && (!multi || account.label?.toLowerCase() === imported.label?.toLowerCase()));
  };

  const withImported = (account, imported) => ({
    ...account,
    prefs: imported.prefs ?? account.prefs,
    interval: imported.interval ?? account.interval,
    extras: imported.extras ?? account.extras,
    enabled: imported.enabled ?? account.enabled,
  });

  // the account of a file waits for its sign-in like one from the «Add» button that found the site signed out
  const placeholderFor = (accounts, imported, driver) => {
    const field = driver.fields?.[0];
    const value = String(imported.input?.[field?.key] ?? field?.default ?? "");

    return accounts.find((account) => account.serviceId === imported.serviceId && isWaiting(account) && account.label === driver.name && (!field || String(account.auth?.[field.key]) === value));
  };

  const newPlaceholder = (driver, imported, interval) => {
    const field = driver.fields?.[0];
    const auth = field ? { [field.key]: String(imported.input?.[field.key] ?? field.default ?? "") } : {};

    return { ...createAccount({ serviceId: imported.serviceId, label: driver.name, auth, interval, defaults: driver.defaults }), state: "login", error: { kind: "login" }, placeholder: true };
  };

  async function importSettings({ json }) {
    const { data, error } = readBackup(json);

    if (error) return { ok: false, error };

    await store.putSettings(data.settings ?? {});

    const stored = await store.getAll();
    const { settings } = stored;
    const missing = [];

    // an earlier import left empty accounts of api services that nobody could finish: they go, the service is asked for again below
    for (const account of stored.accounts) {
      const driver = registry.get(account.serviceId);

      if (driver && driver.method !== "browser" && isWaiting(account) && account.label === driver.name) await store.removeAccount(account.id);
    }

    const { accounts } = await store.getAll();

    for (const imported of data.accounts ?? []) {
      const own = ownOf(accounts, imported);
      const driver = registry.get(imported.serviceId);
      const browserSide = driver?.method === "browser";

      if (own) {
        await store.putAccount(withImported(own, imported));
        continue;
      }

      // auto: the browser's own sign-in is enough, so such a service waits in the list for it;
      // an api service needs a password or a token that never goes into the file: it is only named, the person connects it
      if (browserSide) {
        const waiting = placeholderFor(accounts, imported, driver);

        if (waiting) {
          // one a past check broke is waiting again, as a new one would be
          await store.putAccount({ ...withImported(waiting, imported), placeholder: true, state: "login", error: { kind: "login" } });
        } else {
          const placeholder = withImported(newPlaceholder(driver, imported, settings.defaultInterval), imported);

          await store.putAccount(placeholder);
          accounts.push(placeholder);
        }
      }

      missing.push({ serviceId: imported.serviceId, label: imported.label, name: driver?.name ?? imported.label, auto: browserSide });
    }

    await refreshBadge();

    return { ok: true, missing };
  }

  // the number of an account on a multi-account site can change between browsers, so it is found again by its name;
  // signed out of the site at all, the saved number waits for a sign-in like a fresh connect does
  async function restoreInput(driver, imported, lists = new Map()) {
    const field = driver.fields?.[0]?.key;
    const saved = imported.input ?? {};

    if (!driver.multi || !field || !driver.listAccounts || !imported.label || imported.label === driver.name) return saved;

    try {
      if (!lists.has(driver.id)) lists.set(driver.id, driver.listAccounts(ctx));

      const list = await lists.get(driver.id);
      const found = list.find((item) => item.label?.toLowerCase() === imported.label.toLowerCase());

      if (found) return { ...saved, [field]: found.value };

      return list.some((item) => item.label) ? null : saved;
    } catch {
      return saved;
    }
  }

  /**
   * finish the accounts that a backup left waiting for their sign-in, all at once, with the sign-ins the browser already has
   * services go side by side, the accounts of one service one by one, as the checks do
   * @return lists of service names: connected, still waiting for a sign-in on the site, failed
   */
  async function restoreAccounts({ json }) {
    const { data, error } = readBackup(json);

    if (error) return { ok: false, error };

    const result = { ok: true, connected: [], login: [], failed: [] };
    const outcomes = [];
    const groups = new Map();
    // the list of the accounts on a site is asked once, whoever of the file needs it
    const lists = new Map();

    (data.accounts ?? []).forEach((imported, index) => {
      if (registry.get(imported.serviceId)?.method === "browser") groups.set(imported.serviceId, [...(groups.get(imported.serviceId) ?? []), { imported, index }]);
    });

    const restoreOne = async ({ imported, index }) => {
      const driver = registry.get(imported.serviceId);
      const waiting = placeholderFor((await store.getAll()).accounts, imported, driver);

      if (!waiting) return;

      const field = driver.fields?.[0]?.key;
      const input = await restoreInput(driver, imported, lists);

      // that account of the site is not signed in here: connecting its old number would add somebody else
      if (!input) { outcomes[index] = { list: "login", name: driver.name }; return; }

      // the number can differ in this browser: the waiting account follows it, so the connect finishes this very account
      if (field && String(input[field]) !== String(waiting.auth?.[field])) await store.putAccount({ ...waiting, auth: { ...waiting.auth, [field]: String(input[field]) } });

      const connected = await connect({ serviceId: imported.serviceId, input, fromQueue: true });

      // the same account is connected already: the waiting copy is not needed
      if (connected.error === "duplicate") await store.removeAccount(waiting.id);

      const list = connected.status === "ok" || connected.error === "duplicate" ? "connected" : connected.status === "login-required" ? "login" : "failed";

      outcomes[index] = { list, name: driver.name };
    };

    const queue = [...groups.values()];
    const lane = async () => {
      while (queue.length) for (const item of queue.shift()) await restoreOne(item);
    };

    await Promise.all(Array.from({ length: Math.min(RESTORE_LANES, queue.length) }, lane));

    // the answer keeps the order of the file, not the order the sites answered in
    for (const outcome of outcomes) {
      if (outcome && !result[outcome.list].includes(outcome.name)) result[outcome.list].push(outcome.name);
    }

    await refreshBadge();

    return result;
  }

  async function getState() {
    const { accounts, settings, digest } = await store.getAll();

    catalogInfo ??= await loadCatalog().catch(() => null);
    // a snoozed account keeps its old due time: counted in, the window would say "checking" until the snooze ends
    const next = accounts.filter((account) => account.enabled && !isSnoozed(account, now())).map((account) => account.nextCheckAt).sort((first, second) => first - second)[0] ?? null;

    return {
      accounts: accounts.map((account) => {
        let openUrl = null;

        try { openUrl = registry.get(account.serviceId)?.openUrl(account) ?? null; } catch { openUrl = null; }

        return { ...publicAccount(account, now()), openUrl };
      }),

      settings,
      digest: summarizeDigest(digest, describerOf(accounts), DIGEST_LINES_POPUP),
      nextRunAt: next,
      quiet: isQuiet(settings, new Date(now())),
      services: registry.list().map(serviceMeta),
      catalog: catalogInfo && { version: catalogInfo.catalog.version, source: catalogInfo.source, checkedAt: catalogInfo.checkedAt, verified: catalogInfo.verified },
    };
  }

  const handlers = {
    getState,

    // "Check now" means now: every enabled account, not only those whose time has come
    checkNow: (message) => exclusive(async () => {
      // a snoozed account is left alone even when asked for by name
      const accountIds = (await store.getAll()).accounts.filter((account) => !isSnoozed(account, now()) && (message.accountId ? account.id === message.accountId : account.enabled)).map((account) => account.id);

      if (accountIds.length) await check(accountIds);

      return { ok: true };
    }),

    // the accounts the browser is signed in to, so the window offers a choice instead of asking for a number
    listAccounts: async ({ serviceId }) => {
      const driver = registry.get(serviceId);
      const field = driver?.fields?.[0]?.key;

      if (!driver?.listAccounts || !field) return { ok: true, accounts: [] };

      const { accounts } = await store.getAll();
      const used = new Set(accounts.filter((account) => account.serviceId === serviceId).map((account) => String(account.auth?.[field])));

      try {
        const found = await driver.listAccounts(ctx);

        return { ok: true, accounts: found.map((item) => ({ ...item, connected: used.has(item.value) })) };
      } catch (thrown) {
        return { ok: false, accounts: [], error: thrown?.kind ?? "network" };
      }
    },

    queueConnect: (message) => queueConnect(message),
    // the window survived the permission prompt and goes on by itself
    dropQueued: async () => {
      await memory.remove(pendingKey);

      return { ok: true };
    },
    resumeConnect: (message) => resumeConnect(message),
    connect: (message) => exclusive(() => connect(message)),
    awaitLogin: (message) => exclusive(() => awaitLogin(message)),
    // the window waiting for a sign-in asks for it every few seconds instead of the half-minute alarm
    loginTick: () => exclusive(async () => { await loginTick(); return { ok: true }; }),

    markSeen: (message) => exclusive(async () => {
      const { accounts } = await store.getAll();
      const account = accounts.find((candidate) => candidate.id === message.accountId);

      if (account) await store.putAccount(markSeen(account));
      await refreshBadge();

      return { ok: true };
    }),

    setSettings: (message) => exclusive(async () => { const saved = await store.putSettings(message.patch); await refreshBadge(); return { ok: true, settings: saved }; }),
    openImportant: (message) => exclusive(() => openImportant(message)),
    setAccount: (message) => exclusive(() => setAccount(message)),
    snoozeAccount: (message) => exclusive(() => snoozeAccount(message)),
    removeAccount: (message) => exclusive(() => removeAccount(message)),
    flushDigest: () => exclusive(() => flushDigest({ force: true })),
    exportSettings: async () => ({ ok: true, json: await store.exportSettings(inputOf) }),
    importSettings: (message) => exclusive(() => importSettings(message)),
    restoreAccounts: (message) => exclusive(() => restoreAccounts(message)),

    // the rules as downloaded, for the read-only view in the settings
    getRules: async () => {
      catalogInfo ??= await loadCatalog().catch(() => null);

      return { ok: true, rules: catalogInfo?.catalog.rules ?? [] };
    },

    reloadCatalog: async () => {
      try {
        catalogInfo = await loadCatalog({ force: true });

        onCatalog?.(catalogInfo.catalog);

        return { ok: true };
      } catch {
        return { ok: false, error: "catalog" };
      }
    },

    // everything this browser keeps, as it lies in the storage; secrets never leave the background, so they and the
    // cached catalog are shown by their size only
    // the parts are shown one by one: every account apart, then each other key of the storage
    storedData: async () => {
      const raw = await browser.storage.local.get(null);
      const bytes = (value) => new TextEncoder().encode(JSON.stringify(value ?? null)).length;
      const hidden = (value) => { const length = JSON.stringify(value ?? "").length; return t("opt.privacy.hidden", { n: length }, length); };
      const shown = (key, value) => {
        if (key === "catalogCache" && value?.text) return { ...value, text: t("opt.privacy.catalogText", { kb: Math.ceil(value.text.length / 1024) }) };

        return value;
      };

      const accounts = (raw.accounts ?? []).map((account) => ({
        id: account.id,
        serviceId: account.serviceId,
        label: account.label,
        bytes: bytes(account),
        json: JSON.stringify({ ...account, auth: Object.fromEntries(Object.entries(account.auth ?? {}).map(([key, value]) => [key, hidden(value)])) }, null, 2),
      }));

      const parts = Object.keys(raw).filter((key) => key !== "accounts").sort().map((key) => ({ key, bytes: bytes(raw[key]), json: JSON.stringify(shown(key, raw[key]), null, 2) }));

      return { ok: true, bytes: bytes(raw), accounts, parts };
    },

    wipe: () => exclusive(async () => {
      const { accounts } = await store.getAll();
      // every site the browser has granted, not only those of the accounts left: an account removed earlier leaves its access behind
      const granted = (await Promise.resolve(browser.permissions.getAll?.()).catch(() => null))?.origins ?? [];

      await revokeSites([...accounts.flatMap(hostsOf), ...granted]);

      // sign-in tabs the extension opened are of no use without their accounts
      for (const account of accounts) {
        if (account.awaitingLogin?.tabId != null) await browser.tabs.remove(account.awaitingLogin.tabId).catch(() => {});
      }

      await store.wipe();
      await memory.remove(pendingKey);
      await browser.alarms?.clearAll?.();

      const shown = await Promise.resolve(browser.notifications?.getAll?.()).catch(() => null);

      for (const id of Object.keys(shown ?? {})) await Promise.resolve(browser.notifications.clear(id)).catch(() => {});

      await refreshBadge();

      return { ok: true };
    }),
  };

  // reading never moves the next wake
  const READ_ONLY = new Set(["getState", "getRules", "exportSettings", "storedData", "queueConnect", "dropQueued", "listAccounts"]);

  return {
    resumeConnect,

    async handle(message) {
      const handler = handlers[message?.type];

      if (!handler) return { ok: false, error: "unknown-message" };

      const answer = await handler(message);

      if (!READ_ONLY.has(message.type)) await exclusive(scheduleTick);

      return answer;
    },

    /** everything that is due, then the alarm for the next time */
    tick: () => exclusive(async () => {
      await loginTick();
      await check();
      await flushDigest();
      await scheduleTick();
    }),

    loginTick: () => exclusive(() => loginTick()),
    scheduleTick: () => exclusive(scheduleTick),
    siteOpened: (url) => exclusive(() => siteOpened(url)),
    notificationClicked: (id) => exclusive(() => notificationClicked(id)),
    refreshBadge,
  };
}