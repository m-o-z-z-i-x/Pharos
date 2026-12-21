import { hoursOf } from "./quiet.js";

const JITTER_MS = 20_000;
// accounts due within this time are checked together, so the worker wakes once for them
const GROUP_MS = 60_000;
const WAKE_MIN_MS = 30_000;
const WAKE_MAX_MS = 60 * 60_000;
// until this hour a person awake still means the coming morning by "tomorrow"
const NIGHT_ENDS = 5;

/** a snoozed account is not checked and tells nothing until its time comes */
export const isSnoozed = (account, now) => (account.snoozeUntil ?? 0) > now;

/**
 * when a snooze ends: in an hour, or tomorrow when the quiet hours end (the morning)
 * after midnight "tomorrow" is the morning about to come, not the one a day later
 * @param kind - "hour" or "tomorrow"
 * @param date - the current moment
 * @return ms
 */
export function snoozeEnd(kind, settings, date) {
  if (kind === "hour") return date.getTime() + 60 * 60_000;

  // the morning of a day, with its own end of quiet hours when weekends differ
  const morning = (shift) => {
    const at = new Date(date);

    at.setDate(at.getDate() + shift);

    const [hours, minute] = (settings.quietHours ? hoursOf(settings, at).to : "08:00").split(":").map(Number);

    at.setHours(hours, minute, 0, 0);

    return at;
  };

  const today = morning(0);

  return (date.getHours() >= NIGHT_ENDS || today <= date ? morning(1) : today).getTime();
}

export function dueAccounts(accounts, now) {
  return accounts.filter((account) => account.enabled && !account.placeholder && !isSnoozed(account, now) && (account.nextCheckAt ?? 0) <= now + GROUP_MS);
}

/**
 * when the worker has something to do next: a check, a digest or a quiet-mode edge
 * the worker sleeps in between, so nothing wakes it every minute for nothing
 * @param quietChange - ms of the next quiet-mode edge or null
 * @return ms for the alarm
 */
export function nextWake({ accounts, settings, digest, now, quietChange }) {
  // an account waiting for its first sign-in has nothing to check, so it does not wake the worker;
  // a snoozed account wakes it when its snooze ends, not before
  const moments = accounts.filter((account) => account.enabled && !account.placeholder).map((account) => Math.max(account.nextCheckAt ?? 0, isSnoozed(account, now) ? account.snoozeUntil : 0));

  if (digest.length) moments.push((settings.lastDigestAt ?? 0) + settings.digestEvery * 60_000);
  if (quietChange) moments.push(quietChange);

  const soonest = moments.length ? Math.min(...moments) : now + WAKE_MAX_MS;

  return Math.min(Math.max(soonest, now + WAKE_MIN_MS), now + WAKE_MAX_MS);
}

export function planNext(account, now, random = Math.random) {
  return now + account.interval * 60_000 + Math.floor(random() * JITTER_MS);
}

const PROBLEM = { login: "login", rule: "broken", network: "broken" };

/**
 * a login or rule error is a problem at once; a network error only on the second in a row
 * problemNotice is true only on the transition from a healthy state into a problem
 */
export function applyError(account, failure, now) {
  const kind = PROBLEM[failure.kind] ? failure.kind : "rule";
  const failStreak = account.failStreak + 1;
  const wasHealthy = account.state === "ok" || account.state === "pending";
  const becomes = kind === "network" && failStreak < 2 ? account.state : PROBLEM[kind];
  const next = { ...account, failStreak, lastCheckAt: now, state: becomes, error: { kind, detail: failure.detail ?? "" } };
  const isProblem = becomes === "login" || becomes === "broken";

  return { account: next, problemNotice: wasHealthy && isProblem };
}