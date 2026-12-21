const minutes = (hhmm) => {
  const [hours, minute] = hhmm.split(":").map(Number);

  return hours * 60 + minute;
};

/**
 * the hours of one day. weekends may have their own: a day is named by the morning its window ends on,
 * so the night from friday to saturday is already a weekend one
 * @param day - a date of that day
 * @return { from, to }
 */
export function hoursOf(settings, day) {
  const hours = settings.quietHours;
  const weekend = day.getDay() === 0 || day.getDay() === 6;

  return hours.split && weekend ? hours.weekend ?? hours : hours;
}

// windows of the days around the date: yesterday's may still run, the one two days on holds the next edge
function windows(settings, date) {
  if (!settings.quietHours?.on) return [];

  return [-1, 0, 1, 2].map((shift) => {
    const day = new Date(date);

    day.setDate(day.getDate() + shift);

    const { from, to } = hoursOf(settings, day);

    if (from === to) return null;

    const start = new Date(day);
    const end = new Date(day);

    start.setHours(0, minutes(from), 0, 0);
    end.setHours(0, minutes(to), 0, 0);

    // a window over midnight starts the evening before
    if (minutes(from) > minutes(to)) start.setDate(start.getDate() - 1);

    return { start: start.getTime(), end: end.getTime() };
  }).filter(Boolean);
}

const current = (settings, date) => windows(settings, date).filter(({ start, end }) => date.getTime() >= start && date.getTime() < end);

/** whether a quiet-hours window covers this moment */
export function hoursActive(settings, date) {
  return current(settings, date).length > 0;
}

/** the moment the current quiet-hours window ends, or the date itself outside the hours */
export function hoursEnd(settings, date) {
  return Math.max(date.getTime(), ...current(settings, date).map(({ end }) => end));
}

/**
 * the next moment quiet mode may switch by itself: a quiet-hours edge or the end of a skip
 * @return ms, or null when nothing switches by the clock
 */
export function nextQuietChange(settings, date) {
  const moments = [...windows(settings, date).flatMap(({ start, end }) => [start, end]), settings.quietSkipUntil ?? 0];
  const ahead = moments.filter((moment) => moment > date.getTime());

  return ahead.length ? Math.min(...ahead) : null;
}

/**
 * manual quiet mode, or the quiet hours unless the user switched them off until the window ends
 * @param settings - quietManual, quietHours, quietSkipUntil (ms, 0 when not skipping)
 */
export function isQuiet(settings, date) {
  if (settings.quietManual) return true;
  if (date.getTime() < (settings.quietSkipUntil ?? 0)) return false;

  return hoursActive(settings, date);
}