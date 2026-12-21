<!-- ----------------------------------------------------------------------- -->
<!-- DESCRIPTION                                                             -->
<!-- ----------------------------------------------------------------------- -->
<!-- settings section "general": checks (interval, quiet hours), appearance (language, theme), shortcuts, backup file -->
<!-- ----------------------------------------------------------------------- -->

<script setup>
  // IMPORTS
  // ---------------------------------------------------------------------------
  import { computed, onMounted, ref } from "vue";
  import { browser } from "wxt/browser";
  import { useI18n } from "@/i18n/vue.js";
  import { INTERVALS } from "@/core/model.js";
  import { appStore } from "@/ui/stores/app.js";
  import { hostsFor } from "@/ui/hosts.js";
  import BaseSegmented from "@/ui/components/BaseSegmented.vue";
  import BaseHint from "@/ui/components/BaseHint.vue";

  // REACTIVE DATA
  // ---------------------------------------------------------------------------
  const { t } = useI18n();
  const app = appStore();
  const fileInput = ref(null);
  // offer: services of the loaded file that connect from the browser's sign-in; manual: those that need it by hand
  const backup = app.backup;

  // COMPUTED
  // ---------------------------------------------------------------------------
  const settings = computed(() => app.settings);
  const weekend = computed(() => settings.value.quietHours.weekend ?? { from: settings.value.quietHours.from, to: settings.value.quietHours.to });
  const hourRows = computed(() => {
    const hours = settings.value.quietHours;

    if (!hours.split) return [{ key: "all", label: "", hours }];

    return [{ key: "work", label: t("opt.general.workdays"), hours }, { key: "weekend", label: t("opt.general.weekends"), hours: weekend.value }];
  });
  const message = computed(() => backup.notes.map(({ key, list }) => t(`opt.general.${key}`, list ? { list: list.join(", ") } : {})).join(". "));

  // METHODS
  // ---------------------------------------------------------------------------
  const set = (patch) => app.act("setSettings", { patch });
  const okTime = (value) => /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);

  // an incomplete or invalid time is not saved: the field is still being typed
  // a nested reactive object can not be sent to the background in firefox: the weekend hours are copied too
  const setHours = (patch) => {
    const hours = settings.value.quietHours;
    const own = hours.weekend || patch.split ? { weekend: { ...weekend.value } } : {};

    set({ quietHours: { ...hours, ...own, ...patch } });
  }

  const setTime = (row, key, value) => {
    if (!okTime(value)) return;

    setHours(row === "weekend" ? { weekend: { ...weekend.value, [key]: value } } : { [key]: value });
  }
  // the first split starts from the common hours, not from a made up pair
  const setSplit = (split) => setHours({ split });

  // local date for the file name: toISOString would give the UTC day
  const today = () => {
    const date = new Date();

    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  /**
   * shows the message of the backup section
   * @param notes - [{ key, list }]: dictionary keys under opt.general and the names to put into them
   * @param bad - the message tells of a failure
   */
  const say = (notes, bad = false) => {
    backup.notes = notes;
    backup.bad = bad;
  }

  const note = (key, list) => [{ key, list }];

  // the file is built in the page and handed to the browser download, nothing leaves the computer
  const saveFile = async () => {
    const exported = await app.act("exportSettings");

    if (!exported?.json) return say(note("saveError"), true);

    const url = URL.createObjectURL(new Blob([exported.json], { type: "application/json" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: `pharos-backup-${today()}.json` });

    link.click();

    setTimeout(() => URL.revokeObjectURL(url), 1000);

    say(note("saved"));
  }

  const importError = (error) => note(`importError.${error === "format" ? "format" : "parse"}`);
  const offerLabels = () => backup.offer.map((item) => item.label);

  // a plain array computed at once: the permission request has to stay inside the click
  const offerOrigins = () => [...new Set(backup.offer.flatMap(({ serviceId }) => {
    const service = app.services.find((candidate) => candidate.id === serviceId);

    return service ? hostsFor(service) : [];
  }))];

  // the input is reset so choosing the same file again still fires change
  const loadFile = async (event) => {
    const file = event.target.files?.[0];

    event.target.value = "";

    if (!file) return;

    const json = await file.text();
    const imported = await app.act("importSettings", { json });

    if (!imported.ok) return say(importError(imported.error), true);

    const missing = imported.missing ?? [];

    backup.manual = missing.filter((item) => !item.auto).map((item) => item.name);
    backup.offer = missing.filter((item) => item.auto).map(({ serviceId, name }) => ({ serviceId, label: name }));

    if (!backup.offer.length) return say(backup.manual.length ? note("importMissing", backup.manual) : note("imported"));

    // the services are added and wait for a sign-in; «Connect» finishes all of them that the browser is signed in to
    backup.json = json;
    say([{ key: "restoreOffer", list: [...new Set(offerLabels())] }, ...(backup.manual.length ? [{ key: "restoreManual", list: backup.manual }] : [])]);
  }

  // after a reinstall the browser forgets the access to the sites: one request covers every service of the file
  const allowAndRestore = async () => {
    let granted = false;

    try {
      granted = await browser.permissions.request({ origins: offerOrigins() });
    } catch (thrown) {
      console.error("permissions.request failed", thrown);
    }

    if (!granted) return say(note("restoreDenied"), true);

    await restore();
  }

  const restore = async () => {
    backup.busy = true;
    say(note("restoreBusy"));

    const result = await app.act("restoreAccounts", { json: backup.json });

    backup.busy = false;

    if (!result.ok) return say(note("restoreFailed", offerLabels()), true);

    backup.offer = [];
    backup.json = "";

    const notes = [
      { key: "restored", list: result.connected },
      { key: "restoreLogin", list: result.login },
      { key: "restoreFailed", list: result.failed },
      { key: "restoreManual", list: backup.manual },
    ].filter(({ list }) => list?.length);

    say(notes.length ? notes : note("imported"), Boolean(result.failed?.length));
  }

  // HOOKS
  // ---------------------------------------------------------------------------
  onMounted(() => { if (!app.st) app.refresh(); });
</script>

<!-- SEPARATOR ------------------------------------------------------------- -->

<template>
  <div v-if="settings" class="grid2">
    <section class="oc"><h3>{{ t("opt.general.interval") }}<BaseHint :text="t('hint.interval')" /></h3><p>{{ t("opt.general.intervalSub") }}</p>
      <BaseSegmented :items="INTERVALS.map((minutes) => ({ value: minutes, label: t('account.minutes', { n: minutes }) }))" :value="settings.defaultInterval" @pick="(value) => set({ defaultInterval: value })" />
    </section>

    <section class="oc"><h3>{{ t("opt.general.quiet") }}<BaseHint :text="t('hint.quiet')" /></h3><p>{{ t("opt.general.quietSub") }}</p>
      <label class="row2"><input class="sw" type="checkbox" :checked="settings.quietHours.on" @change="setHours({ on: $event.target.checked })">{{ t("opt.general.on") }}</label>
      <label class="row2" :class="{ off: !settings.quietHours.on }"><input class="sw" type="checkbox" data-act="split" :checked="Boolean(settings.quietHours.split)" :disabled="!settings.quietHours.on" @change="setSplit($event.target.checked)">{{ t("opt.general.split") }}<BaseHint :text="t('hint.weekend')" /></label>
      <div v-for="row in hourRows" :key="row.key" class="row2" :class="{ off: !settings.quietHours.on }" :data-row="row.key"><span v-if="row.label" class="day">{{ row.label }}</span>{{ t("opt.general.from") }}<input class="in time" :value="row.hours.from" maxlength="5" :disabled="!settings.quietHours.on" :aria-label="`${row.label} ${t('opt.general.from')}`.trim()" @change="setTime(row.key, 'from', $event.target.value)">{{ t("opt.general.to") }}<input class="in time" :value="row.hours.to" maxlength="5" :disabled="!settings.quietHours.on" :aria-label="`${row.label} ${t('opt.general.to')}`.trim()" @change="setTime(row.key, 'to', $event.target.value)"></div>
    </section>

    <section class="oc"><h3>{{ t("opt.general.look") }}</h3>
      <div class="pair2">
        <div><span class="lbl">{{ t("opt.general.lang") }}</span>
          <BaseSegmented :items="[{ value: 'ru', label: 'Русский' }, { value: 'en', label: 'English' }]" :value="settings.lang" @pick="(value) => set({ lang: value })" />
        </div>

        <div><span class="lbl">{{ t("opt.general.theme") }}</span>
          <BaseSegmented :items="[{ value: 'dark', label: t('opt.general.dark') }, { value: 'light', label: t('opt.general.light') }]" :value="settings.theme" @pick="(value) => set({ theme: value })" />
        </div>
      </div>

      <p>{{ t("opt.general.lookSub") }}</p>
    </section>

    <section class="oc"><h3>{{ t("opt.general.keys") }}</h3>
      <ul class="keys">
        <li><span>{{ t("opt.general.keyOpen") }}</span><span><kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>S</kbd></span></li>
        <li><span>{{ t("opt.general.keyCheck") }}</span><span><kbd>R</kbd></span></li>
        <li><span>{{ t("opt.general.keyQuiet") }}</span><span><kbd>Q</kbd></span></li>
      </ul>
    </section>

    <section class="oc wide"><h3>{{ t("opt.general.backup") }}<BaseHint :text="t('hint.backup')" /></h3>
      <p>{{ t("opt.general.backupSub") }}</p>

      <ol class="howto">
        <li>{{ t("opt.general.step1") }}</li>
        <li>{{ t("opt.general.step2") }}</li>
        <li>{{ t("opt.general.step3") }}</li>
      </ol>

      <div class="row2">
        <button class="btn" type="button" data-act="save" @click="saveFile">{{ t("opt.general.save") }}</button>
        <button class="btn ghost" type="button" data-act="load" @click="fileInput.click()">{{ t("opt.general.load") }}</button>
        <button v-if="backup.offer.length" class="btn" type="button" data-act="restore" :disabled="backup.busy" @click="allowAndRestore">{{ t("opt.general.restore") }}</button>
        <input ref="fileInput" type="file" accept=".json,application/json" hidden @change="loadFile">
      </div>

      <p v-if="message" class="hint" :class="backup.bad ? 'bad' : 'hi'" role="status">{{ message }}</p>
    </section>
  </div>
</template>

<!-- SEPARATOR ------------------------------------------------------------- -->

<style scoped>
  .hi {
    color: var(--hi);
  }

  .bad {
    color: var(--bad);
  }

  /* the times wait for the schedule to be turned on */
  .off {
    opacity: .45;
  }

  /* the times of both rows stand one under another */
  .day {
    min-width: 88px;
  }
</style>