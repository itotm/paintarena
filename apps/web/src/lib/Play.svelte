<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { compile, Debugger, message, MIN_STACK, recordMatch, ROBOT_CLASSES, rulesForClass, smallestClass, type DebugMode, type DebugStop, type Entrant, type MatchOptions, type Replay, type RobotClassId } from "@paintarena/engine";
  import Editor, { type CostInfo } from "./Editor.svelte";
  import Arena from "./Arena.svelte";
  import RichText from "./RichText.svelte";
  import DebugPanel from "./DebugPanel.svelte";
  import { i18n } from "./i18n.svelte.ts";
  import { samples, sample } from "./samples.ts";
  import { library, resolveRef, sampleRef, userRef, type RobotRef } from "./library.svelte.ts";
  import RobotBar from "./RobotBar.svelte";
  import { load, save } from "./storage.ts";
  import { forbiddenCalls, missionOpponents, missionOptions, missionRules, missionsFor, playMission, type Mission } from "./missions.ts";
  import { progress } from "./progress.svelte.ts";
  import { theme } from "./theme.svelte.ts";
  import { STAIN_TICKS, WALL_PAINT, type Hit } from "./robotArt.ts";

  interface Props {
    /** Current mission, or null for free play. */
    mission: Mission | null;
    onopen: (id: string | null) => void;
  }
  let { mission, onopen }: Props = $props();

  const COLORS = ["#ff7a1a", "#2f9bff", "#1fcf8c", "#b46bff"];
  const TICKS_PER_SECOND = 30;
  const SPEEDS = [1, 2, 5, 10, 30];
  const t = i18n.t;

  // --- code: in free play that of the robot chosen in the library,
  // in missions one per mission (the component is recreated when the
  // mission changes) ---
  // svelte-ignore state_referenced_locally
  const m = mission;
  // in the basic path a mission with its own starter code keeps its own code
  const basicStarter = !!m?.basic?.starter && progress.path === "basic";
  const sourceKey = m ? "mission." + m.id + (basicStarter ? ".basic" : "") : "";
  const starter = () => (m && m.starter[i18n.lang]) || sample("first")!.source;
  let source = $state(m ? (load(sourceKey) ?? starter()) : library.current.source);
  // class (code and memory limits): chosen in free play, Standard in missions
  const savedClass = load("class");
  let klass = $state<RobotClassId>(ROBOT_CLASSES.some((c) => c.id === savedClass) ? (savedClass as RobotClassId) : "standard");
  const rules = $derived(m ? missionRules(m) : rulesForClass(klass));
  const compiled = $derived(compile(source, rules));
  const fits = $derived(compiled.program ? smallestClass(compiled.program.size, compiled.program.globals) : null);
  // samples compiled in the chosen class: those that do not fit cannot be chosen
  const errorCount = $derived(compiled.diagnostics.filter((d) => d.severity === "error").length);
  const warningCount = $derived(compiled.diagnostics.length - errorCount);
  const firstError = $derived(compiled.diagnostics.find((d) => d.severity === "error"));
  // functions the mission does not allow (it teaches what they do)
  const forbidden = $derived(m ? forbiddenCalls(m, source) : []);
  const canFight = $derived(compiled.ok && !forbidden.length);

  // the robot whose code is in the editor: the code is saved there even if
  // the library has meanwhile chosen another robot (an import ends later)
  let editingId = m ? "" : library.current.id;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: string | null = null;
  function flushMission() {
    clearTimeout(saveTimer);
    if (pending !== null) save(sourceKey, pending);
    pending = null;
  }
  $effect(() => {
    // save the code on every change (delayed); only `source` is tracked
    const s = source;
    untrack(() => {
      if (!m) { library.setSource(editingId, s); return; }
      // the untouched starter code is not saved: it follows the language
      if (s === starter() && load(sourceKey) === null) return;
      pending = s;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flushMission, 400);
    });
  });
  // leaving the mission, or closing the page, saves what has been typed
  onDestroy(flushMission);
  function onPageHidden() {
    if (document.visibilityState === "hidden") flushMission();
  }

  // robot changed in the library: the editor restarts with its code
  function onLibraryChange() {
    editingId = library.current.id;
    source = library.current.source;
    breakpoints = [];
  }

  // --- participants: 2 to 4, chosen among one's own robots and the samples ---
  // "e" means the robot open in the editor, whichever it is
  const EDITOR: RobotRef = "e";
  function savedSlots(): RobotRef[] {
    const valid = (r: unknown) => typeof r === "string" && (r === "" || r === EDITOR || !!resolveRef(r));
    try {
      const v = JSON.parse(load("participants") ?? "");
      if (Array.isArray(v) && v.length === 4 && v.every(valid) && v.filter(Boolean).length) return v;
    } catch { /* value missing or corrupted */ }
    return [EDITOR, sampleRef("sprinkler"), sampleRef("wanderer"), ""];
  }
  let slots = $state<RobotRef[]>(savedSlots());

  function refSource(ref: RobotRef) {
    if (ref === EDITOR) return { name: library.current.name, source };
    return resolveRef(ref);
  }
  // compile the robots in the chosen class (cached: sources rarely change)
  const okCache = new Map<string, boolean>();
  function fitsRules(src: string): boolean {
    if (okCache.size > 500) okCache.clear();
    const key = rules.robotClass + "\u0000" + src;
    let ok = okCache.get(key);
    if (ok === undefined) okCache.set(key, (ok = compile(src, rules).ok));
    return ok;
  }
  const slotOk = $derived(slots.map((ref) => {
    if (!ref) return false;
    if (ref === EDITOR) return compiled.ok;
    const r = resolveRef(ref);
    return !!r && fitsRules(r.source);
  }));
  const readyCount = $derived(slotOk.filter(Boolean).length);
  let matchColors = $state.raw<string[]>(COLORS);
  let notice = $state("");
  let dragging = $state(false);
  // notices (imported robots, etc.) stay a few seconds in place of the code status
  $effect(() => {
    if (!notice) return;
    const id = setTimeout(() => (notice = ""), 4000);
    return () => clearTimeout(id);
  });

  async function dropFiles(e: DragEvent) {
    dragging = false;
    if (m || !e.dataTransfer?.files.length) return;
    e.preventDefault();
    const { added, skipped } = await library.importFiles(e.dataTransfer.files);
    onLibraryChange();
    notice = [added.length ? t("imported", added.join(", ")) : "", skipped.length ? t("importSkipped", skipped.join(", ")) : ""].filter(Boolean).join(" · ");
  }
  let editorIndex = $state(0);
  let seed = $state(m && !m.randomSeed ? 1 : Math.floor(Math.random() * 1_000_000));
  let replay = $state.raw<Replay | null>(null);
  // robots and options of the match, to play it again step by step
  let setup: { entrants: Entrant[]; opts: MatchOptions } | null = null;
  let replaySource = $state("");
  let missionOk = $state<boolean | null>(null);
  let tick = $state(0);
  let playing = $state(false);
  const savedSpeed = Number(load("speed"));
  let speed = $state(SPEEDS.includes(savedSpeed) ? savedSpeed : 1);
  /** Long lines of code wrap instead of scrolling sideways. */
  let wrap = $state(load("editor.wrap") === "1");
  let hintsShown = $state(0);

  const frame = $derived(replay ? replay.frames[Math.min(tick, replay.frames.length - 1)] : null);
  const lastTick = $derived(replay ? replay.frames.length - 1 : 0);
  const names = $derived(replay ? replay.names : [m ? t("myRobot") : library.current.name]);
  const atEnd = $derived(!!replay && tick >= lastTick);

  function fight() {
    if (m) {
      if (!canFight) return;
      const me: Entrant = { name: t("myRobot"), program: compiled.program! };
      matchColors = COLORS;
      editorIndex = 0;
      if (m.randomSeed) seed = Math.floor(Math.random() * 1_000_000);
      const others = missionOpponents(m, i18n.lang, (id) => sample(id)?.source);
      setup = { entrants: [me, ...others], opts: missionOptions(m, seed) };
      replay = playMission(m, setup.entrants, seed, true);
      missionOk = m.check(replay);
    } else {
      const entrants: Entrant[] = [], colors: string[] = [];
      editorIndex = -1;
      slots.forEach((ref, i) => {
        const r = ref ? refSource(ref) : null;
        if (!r || !slotOk[i]) return;
        if (editorIndex < 0 && (ref === EDITOR || ref === userRef(library.currentId))) editorIndex = entrants.length;
        const c = ref === EDITOR || r.source === source ? compiled : compile(r.source, rules);
        // identical names (the same robot twice): they get numbered
        const same = entrants.filter((e) => e.name === r.name || e.name.startsWith(r.name + " #")).length;
        entrants.push({ name: same ? `${r.name} #${same + 1}` : r.name, program: c.program! });
        colors.push(COLORS[i]);
      });
      if (entrants.length < 2) return;
      save("participants", JSON.stringify(slots));
      matchColors = colors;
      setup = { entrants, opts: { seed, rules } };
      replay = recordMatch(entrants, { ...setup.opts, profile: true });
    }
    replaySource = source;
    tick = 0;
    // step by step, the match starts paused at the robot's first line
    playing = !debugOn;
  }

  // the mission counts as completed only when the replay reaches the end (no spoilers)
  $effect(() => {
    if (m && missionOk && atEnd) progress.complete(m.id);
  });

  // timed playback of the match, with requestAnimationFrame
  $effect(() => {
    if (!playing || !replay) return;
    const end = replay.frames.length - 1;
    let last = performance.now(), acc = 0, raf = 0;
    const loop = (now: number) => {
      acc += ((now - last) / 1000) * TICKS_PER_SECOND * speed;
      last = now;
      const n = Math.floor(acc);
      if (n > 0) {
        acc -= n;
        if (dbg) {
          // step by step the match stops at the breakpoints
          remember();
          const stop = dbg.runTo(Math.min(tick + n, end), breakpointSet);
          tick = dbg.ticks;
          dbgVersion++;
          if (stop === "breakpoint") { dbgStop = stop; playing = false; return; }
        } else tick = Math.min(tick + n, end);
        if (tick >= end) { playing = false; return; }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  });

  function togglePlay() {
    if (!replay) return;
    if (tick >= lastTick) tick = 0;
    dbgStop = null;
    playing = !playing;
  }

  // --- step by step: the robot in the editor runs one line at a time ---
  let debugOn = $state(false);
  let breakpoints = $state<number[]>([]);
  const breakpointSet = $derived(new Set(breakpoints));
  // the debugger plays the same match as the replay again, kept at the same tick
  let dbg = $state.raw<Debugger | null>(null);
  let dbgReplay: Replay | null = null;
  let dbgVersion = $state(0);
  let dbgStop = $state<DebugStop | null>(null);
  let dbgCrossed = $state(false);
  let dbgPrevious = $state.raw(new Map<string, Int32Array>());
  const debugReady = $derived(debugOn && !!replay && editorIndex >= 0 && source === replaySource);

  $effect(() => {
    const t = tick, ready = debugReady, r = replay;
    untrack(() => {
      if (!ready || !r || !setup) { dbg = null; dbgReplay = null; return; }
      if (!dbg || dbgReplay !== r || dbg.ticks > t || (dbg.inTick && dbg.ticks !== t)) {
        dbg = new Debugger(setup.entrants, setup.opts, editorIndex, r.frames.length - 1);
        dbgReplay = r;
        dbgStop = null;
        dbgCrossed = false;
        dbgPrevious = new Map();
      }
      if (dbg.ticks < t) dbg.runTo(t);
      dbgVersion++;
    });
  });

  const dbgView = $derived.by(() => {
    void dbgVersion;
    const d = dbg;
    if (!d) return null;
    const stack = d.callStack();
    return {
      line: d.line, tick: d.ticks + 1, cycles: d.cycles, stack, globals: d.globals(),
      locals: stack.length ? d.locals(stack[0]) : [], atEnd: d.atEnd,
    };
  });

  /** Keeps the values of the variables, to mark those the next step changes. */
  function remember() {
    const v = dbgView;
    if (!v) return;
    const map = new Map<string, Int32Array>();
    for (const g of v.globals) map.set(":" + g.name, g.values);
    for (const l of v.locals) map.set(v.stack[0].fn + ":" + l.name, l.values);
    dbgPrevious = map;
  }

  function debugStep(mode: DebugMode) {
    if (!dbg || dbg.atEnd) return;
    playing = false;
    remember();
    const before = dbg.ticks;
    dbgStop = dbg.step(mode, breakpointSet);
    // the line went on in the next tick: the robot had run out of cycles
    dbgCrossed = mode !== "tick" && dbgStop === "line" && dbg.ticks > before && dbg.inTick;
    tick = dbg.ticks;
    dbgVersion++;
  }

  function onKey(e: KeyboardEvent) {
    // F8 and F9: browsers keep F10 (menu bar) and F11 (full screen) for themselves
    if (!dbg || (e.key !== "F8" && e.key !== "F9") || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    debugStep(e.key === "F8" ? "over" : "into");
  }

  const dbgMessage = $derived.by(() => {
    void dbgVersion;
    const d = dbg;
    if (!debugOn) return "";
    if (!d) return !replay ? t("dbgStart") : source !== replaySource ? t("dbgEdited") : editorIndex < 0 ? t("dbgNotPlaying") : "";
    switch (dbgStop) {
      case "breakpoint": return t("dbgBreakpoint", d.line);
      case "error":
        for (const e of replay?.frames[d.match.tick]?.events ?? [])
          if (e.t === "error" && e.robot === editorIndex) return message("R_RESTART", [{ code: e.code, args: e.args }, e.line], i18n.lang);
        break;
      case "halt": return message("R_HALT", [], i18n.lang);
      case "out": case "idle":
        return d.robot.out ? `${names[editorIndex]} ${t("wentOut")}` : message("R_HALT", [], i18n.lang);
    }
    if (d.atEnd) return t("dbgEnd");
    return dbgCrossed ? t("dbgCrossed") : "";
  });


  // --- console: messages up to the current tick ---
  interface LogEntry { id: number; tick: number; robot: number; text: string; kind: "print" | "error" | "info" }
  const log = $derived.by((): LogEntry[] => {
    if (!replay) return [];
    const out: LogEntry[] = [];
    let id = 0;
    for (const f of replay.frames) {
      for (const e of f.events) {
        if (e.t === "print") out.push({ id: id++, tick: f.tick, robot: e.robot, text: e.text, kind: "print" });
        else if (e.t === "error") out.push({ id: id++, tick: f.tick, robot: e.robot, kind: "error", text: message("R_RESTART", [{ code: e.code, args: e.args }, e.line], i18n.lang) });
        else if (e.t === "out") out.push({ id: id++, tick: f.tick, robot: e.robot, kind: "info", text: t("wentOut") });
        else if (e.t === "halt") out.push({ id: id++, tick: f.tick, robot: e.robot, kind: "info", text: message("R_HALT", [], i18n.lang) });
      }
    }
    return out;
  });
  const visibleLog = $derived.by(() => {
    let n = 0;
    while (n < log.length && log[n].tick <= tick) n++;
    return log.slice(Math.max(0, n - 200), n);
  });

  function scrollToEnd(node: HTMLElement) {
    void visibleLog.length; // reruns when new messages arrive
    node.scrollTop = node.scrollHeight;
  }

  // --- paint: every hit received, and the splashes on the floor ---
  const paintEvents = $derived.by(() => {
    const hits: { tick: number; by: number; a: number }[][] = replay ? replay.names.map(() => []) : [];
    const splashes: { tick: number; owner: number; x: number; y: number; seed: number }[] = [];
    if (replay) for (const f of replay.frames) for (const e of f.events) {
      if (e.t === "paint") hits[e.robot].push({ tick: f.tick, by: e.by, a: e.amount });
      else if (e.t === "splash") splashes.push({ tick: f.tick, owner: e.robot, x: e.x / 1000, y: e.y / 1000, seed: f.tick * 7 + e.robot + 1 });
    }
    return { hits, splashes };
  });
  const hits = $derived<Hit[][]>(paintEvents.hits.map((list) => list.filter((h) => h.tick <= tick)));
  const stains = $derived(paintEvents.splashes.filter((st) => st.tick <= tick && tick - st.tick < STAIN_TICKS)
    .map((st) => ({ ...st, age: tick - st.tick })));

  const marks = $derived.by(() => {
    if (!replay) return [];
    const out: { robot: number; x: number; y: number }[] = [];
    for (let k = Math.max(0, tick - 20); k <= tick && k < replay.frames.length; k++)
      for (const e of replay.frames[k].events) if (e.t === "mark") out.push({ robot: e.robot, x: e.x, y: e.y });
    return out;
  });

  const resultText = $derived.by(() => {
    if (!replay || !atEnd || m) return "";
    const r = replay.result;
    return r.reason === "victory" ? t("winner", replay.names[r.winner]) : r.reason === "draw" ? t("draw") : t("timeout");
  });

  const missionText = $derived.by(() => {
    if (!m || !replay || !atEnd || missionOk === null) return "";
    if (missionOk) return t("success");
    const me = replay.frames[replay.frames.length - 1].robots[0];
    return me.out ? t("failOut") : replay.result.reason === "timeout" ? t("failTimeout", replay.result.ticks) : t("failGeneric");
  });

  const cyclesLastTick = $derived.by(() => {
    if (!replay || !frame || tick === 0) return frame?.robots.map(() => 0) ?? [];
    const prev = replay.frames[tick - 1];
    return frame.robots.map((r, i) => r.cycles - prev.robots[i].cycles);
  });

  // --- profile: where the user's robot spends its cycles ---
  const profile = $derived.by(() => {
    const prof = editorIndex >= 0 ? replay?.profiles[editorIndex] : null;
    if (!replay || !prof || source !== replaySource || !compiled.ok) return null;
    const p = compiled.program!;
    const perLine = new Float64Array(p.lineCost.length);
    let total = 0;
    for (let pc = 0; pc < p.size; pc++) { perLine[p.lines[pc]] += prof[pc]; total += prof[pc]; }
    if (!total) return null;
    const heat = perLine.map((v) => v / total);
    const lines = source.split("\n");
    const top = [...heat.keys()].filter((l) => heat[l] > 0).sort((a, b) => heat[b] - heat[a]).slice(0, 5)
      .map((l) => ({ line: l, share: heat[l], code: (lines[l - 1] ?? "").trim() }));
    return { heat, top };
  });

  const costs = $derived<CostInfo>(
    compiled.ok
      ? { cost: compiled.program!.lineCost, dynamic: compiled.program!.lineDynamic, heat: profile?.heat ?? null }
      : { cost: null, dynamic: null, heat: null },
  );



  // --- sizes: on a wide screen everything must stay in view, and the
  // arena takes all the height the playback controls leave free ---
  let innerWidth = $state(1920);
  let gridW = $state(0), slotW = $state(0), slotH = $state(0);
  const wide = $derived(innerWidth >= 1280);
  const remPx = 16;
  const arenaSize = $derived.by(() => {
    if (!wide) return Math.max(240, Math.min(slotW, 900));
    // space left free by the side columns at their minimum width
    const maxByWidth = gridW - 2 * 12 - (24 + 17) * remPx;
    return Math.max(240, Math.floor(Math.min(slotH, maxByWidth)));
  });

  const pathMissions = $derived(missionsFor(progress.path));
  const index = $derived(m ? pathMissions.findIndex((x) => x.id === m.id) : -1);
  const next = $derived(index >= 0 && index + 1 < pathMissions.length ? pathMissions[index + 1] : null);
</script>

<svelte:window bind:innerWidth onpagehide={flushMission} onkeydown={onKey} />
<svelte:document onvisibilitychange={onPageHidden} />

{#snippet usage(label: string, used: number, max: number)}
  {@const unlimited = max >= 100_000}
  {@const pct = unlimited ? 0 : Math.round((used / max) * 100)}
  <span class={["inline-flex items-center gap-1.5 font-mono text-xs", pct >= 80 ? "text-hot" : "text-muted"]}
    title="{label}: {used} / {unlimited ? '∞' : max}">
    {label} {used}/{unlimited ? "∞" : max}
    {#if !unlimited}
      <span class="inline-block h-[3px] w-18 overflow-hidden bg-surface-3">
        <span class={["block h-full", pct >= 80 ? "bg-hot" : "bg-accent"]} style:width="{Math.min(100, Math.max(pct, 2))}%"></span>
      </span>
    {/if}
  </span>
{/snippet}

<!-- participants or mission, and the button that starts the match: beside
     the arena on a narrow screen, at the top of the side column on a wide one -->
{#snippet wrapToggle()}
  <button class={["ml-auto grid size-8 flex-none place-items-center p-0", wrap && "border-accent bg-accent-soft text-accent"]}
    aria-pressed={wrap} onclick={() => { wrap = !wrap; save("editor.wrap", wrap ? "1" : "0"); }} title={t("wrapHint")} aria-label={t("wrap")}>
    <svg viewBox="0 0 16 16" aria-hidden="true" class="size-4">
      <path d="M2 3.5h12M2 8h10a2.25 2.25 0 0 1 0 4.5H8.5M2 12.5h3.5" fill="none" stroke="currentColor" stroke-width="1.4" /><path d="M9.5 10.5v4l-2.6-2z" fill="currentColor" />
    </svg>
  </button>
{/snippet}

{#snippet setupBar()}
  {@const fightTitle = m ? (!compiled.ok ? t("fixErrors") : forbidden.length ? t("forbidden", forbidden.join(", ")) : "") : readyCount < 2 ? t("needTwo") : ""}
  {#if m}
    <div class="flex min-h-8 flex-none items-center gap-2">
      <span class="flex min-w-0 flex-1 items-center gap-2.5 font-tech text-base font-semibold tracking-wide">
        <span class="flex-none rounded-xs border border-accent px-1.5 text-[0.68rem] uppercase tracking-[0.14em] text-accent">{t("missionN", index + 1)}</span>
        <!-- on a wide screen the title is in the mission panel just below -->
        {#if !wide}<span class="truncate">{m.title[i18n.lang]}</span>{/if}
      </span>
      <button class="btn-primary flex-none" onclick={fight} disabled={!canFight} title={fightTitle}>{t("fight")}</button>
    </div>
  {:else}
    <div class="@container grid flex-none gap-1.5">
      <div class="grid grid-cols-2 gap-1.5">
        {#each slots as _, i (i)}
          <span class="flex min-w-0 items-center gap-1.5" style:--c={COLORS[i]}>
            <span class="diamond size-[7px]"></span>
            <select class={["min-w-0 flex-1 px-1.5", slots[i] && !slotOk[i] && "border-bad text-bad"]} bind:value={slots[i]}
              aria-label={t("participantN", i + 1)} title={slots[i] && !slotOk[i] ? t("slotInvalid") : ""}>
              <option value="">{t("none")}</option>
              <option value={EDITOR}>✎ {library.current.name}</option>
              <optgroup label={t("myRobots")}>
                {#each library.robots as r (r.id)}<option value={userRef(r.id)}>{r.name}</option>{/each}
              </optgroup>
              <optgroup label={t("examples")}>
                {#each samples() as s (s.id)}<option value={sampleRef(s.id)}>{s.title}</option>{/each}
              </optgroup>
            </select>
          </span>
        {/each}
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <!-- in a narrow column the labels stay only for screen readers (and in the tooltips) -->
        <label class="flex items-center gap-1.5" title="{t('robotClass')}: {t('classHint')}"><span class="label-tech @max-[24rem]:sr-only">{t("robotClass")}</span>
          <select bind:value={klass} onchange={() => save("class", klass)}>
            {#each ROBOT_CLASSES as c (c.id)}
              <option value={c.id}>{message("CLASS_" + c.id, [], i18n.lang)}</option>
            {/each}
          </select>
        </label>
        <span class="flex items-center gap-1.5">
          <label class="flex items-center gap-1.5" title={t("seed")}><span class="label-tech @max-[24rem]:sr-only">{t("seed")}</span>
            <input class="w-22 font-mono text-sm" type="number" bind:value={seed} /></label>
          <button class="grid size-8 place-items-center p-0" onclick={() => (seed = Math.floor(Math.random() * 1_000_000))} title={t("newSeed")} aria-label={t("newSeed")}>
            <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5"><path d="M13.3 6.2A5.5 5.5 0 1 0 13.5 10" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M14 2.5v4.2H9.8z" fill="currentColor" /></svg>
          </button>
        </span>
        <button class="btn-primary ml-auto" onclick={fight} disabled={readyCount < 2} title={fightTitle}>{t("fight")}</button>
      </div>
    </div>
  {/if}
{/snippet}

<div class="grid min-h-0 grid-cols-1 gap-3 md:grid-cols-2 xl:h-full xl:grid-cols-[minmax(24rem,3fr)_var(--arena)_minmax(17rem,2fr)]"
  style:--arena="{arenaSize}px" bind:clientWidth={gridW}>
  <!-- editor -->
  <section class="flex min-h-0 min-w-0 flex-col gap-2">
    {#if m}
      <div class="flex min-h-8 flex-wrap items-center gap-2.5">
        <h2 class="panel-title text-[0.8rem] text-ink" style:--mk={COLORS[0]}>{t("myRobot")}</h2>
        <button class="px-2.5 py-0.5 text-xs" onclick={() => (source = starter())}>{t("resetCode")}</button>
        <span class="text-xs text-dim">{t("undoHint")}</span>
        {@render wrapToggle()}
      </div>
    {:else}
      <div class="flex items-start gap-1.5">
        <div class="min-w-0 flex-1"><RobotBar onchange={onLibraryChange} onnotice={(text) => (notice = text)} /></div>
        {@render wrapToggle()}
      </div>
    {/if}
    <div class={["relative h-[70vh] xl:h-auto xl:min-h-0 xl:flex-1", dragging && "outline outline-dashed outline-accent"]}
      role="region" aria-label={t("editorLabel")}
      ondragover={(e) => { if (!m && e.dataTransfer?.types.includes("Files")) { e.preventDefault(); dragging = true; } }}
      ondragleave={() => (dragging = false)}
      ondrop={dropFiles}>
      {#key m ? "" : library.currentId}
        <Editor bind:value={source} diagnostics={compiled.diagnostics} {costs} lang={i18n.lang} basic={progress.path === "basic"}
          debug={debugOn} execLine={dbgView?.line ?? 0} bind:breakpoints {wrap} />
      {/key}
    </div>
    {#if dbgView}
      <!-- step by step: the buttons stay under the code -->
      <div class="flex min-h-6 flex-wrap items-center gap-2">
        <button class="flex items-center gap-1.5 px-2.5 py-0.5 text-xs" onclick={() => debugStep("over")} disabled={dbgView.atEnd} title={t("stepLineHint")}>
          <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5"><path d="M3 9.5a5 5 0 0 1 10 0" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M14.6 6.6l-1.3 4.2-3.6-2.5z" fill="currentColor" /><circle cx="8" cy="13.5" r="1.5" fill="currentColor" /></svg>
          {t("stepLine")}
        </button>
        <button class="flex items-center gap-1.5 px-2.5 py-0.5 text-xs" onclick={() => debugStep("into")} disabled={dbgView.atEnd} title={t("stepIntoHint")}>
          <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5"><path d="M8 1.5v7" stroke="currentColor" stroke-width="1.6" /><path d="M4.5 6.5h7L8 10.5z" fill="currentColor" /><circle cx="8" cy="13.5" r="1.5" fill="currentColor" /></svg>
          {t("stepInto")}
        </button>
        <button class="flex items-center gap-1.5 px-2.5 py-0.5 text-xs" onclick={() => debugStep("tick")} disabled={dbgView.atEnd} title={t("stepTickHint")}>
          <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5"><path d="M2 8h8" stroke="currentColor" stroke-width="1.6" /><path d="M8.5 4.5v7l4-3.5z" fill="currentColor" /><path d="M13 3h1.6v10H13z" fill="currentColor" /></svg>
          {t("stepTick")}
        </button>
        <span class={["ml-auto font-mono text-xs", dbgView.cycles <= 0 ? "text-hot" : "text-muted"]}>{t("dbgCycles", dbgView.tick, dbgView.cycles, rules.cyclesPerTick)}</span>
      </div>
    {:else}
      <div class={["flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1 text-[0.8rem]", errorCount > 0 ? "text-bad" : "text-muted"]}>
        {#if notice}
          <span class="size-[7px] flex-none rounded-full bg-accent"></span><span class="text-ink">{notice}</span>
        {:else if firstError}
          <span class="size-[7px] flex-none rounded-full bg-bad shadow-[0_0_6px_var(--bad)]"></span>
          {t("errors", errorCount)} — {t("line")} {firstError.line}: {message(firstError.code, firstError.args, i18n.lang)}
        {:else if forbidden.length}
          <span class="size-[7px] flex-none rounded-full bg-bad shadow-[0_0_6px_var(--bad)]"></span>
          <span class="text-bad">{t("forbidden", forbidden.join(", "))}</span>
        {:else if compiled.program}
          <span class="size-[7px] flex-none rounded-full bg-ok shadow-[0_0_6px_var(--ok)]"></span>
          {@render usage(t("codeUsage"), compiled.program.size, rules.maxCodeSize)}
          {@render usage(t("memUsage"), compiled.program.globals, rules.memorySize - MIN_STACK)}
          {#if fits}<span class="font-mono text-xs">{t("fitsClass", message("CLASS_" + fits, [], i18n.lang))}</span>{/if}
          {#if warningCount}<span class="font-mono text-xs text-hot">{t("warnings", warningCount)}</span>{/if}
        {/if}
      </div>
    {/if}
  </section>

  <!-- arena: only the field and the playback controls, so that it is as large as possible -->
  <section class="flex min-h-0 min-w-0 flex-col gap-2">
    {#if !wide}{@render setupBar()}{/if}

    <div class="min-w-0 xl:min-h-0 xl:flex-1" bind:clientWidth={slotW} bind:clientHeight={slotH}>
      <Arena {frame} {names} colors={matchColors} size={arenaSize} {marks} zones={m?.zones} {hits} {stains} outLabel={t("outLabel")} label={t("arena")} themeKey={theme.resolved} />
    </div>

    <div class="flex min-h-8 flex-none items-center gap-2">
      <button class="grid size-8 flex-none place-items-center p-0" onclick={togglePlay} disabled={!replay}
        title={playing ? t("pause") : t("playBtn")} aria-label={playing ? t("pause") : t("playBtn")}>
        <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5">
          {#if playing}<path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor" />{:else}<path d="M4 2.5v11l9-5.5z" fill="currentColor" />{/if}
        </svg>
      </button>
      <button class="grid size-8 flex-none place-items-center p-0" onclick={() => { tick = 0; }} disabled={!replay} title={t("restart")} aria-label={t("restart")}>
        <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5"><path d="M3 3h2v10H3zM13 3v10L6 8z" fill="currentColor" /></svg>
      </button>
      <input class="min-w-12 flex-1 accent-accent" type="range" min="0" max={lastTick} bind:value={tick} disabled={!replay} aria-label={t("tick")} />
      <span class="whitespace-nowrap font-mono text-xs text-muted">T {String(tick).padStart(5, "0")} / {String(lastTick).padStart(5, "0")}</span>
      <select class="flex-none" bind:value={speed} onchange={() => save("speed", String(speed))} aria-label={t("speed")} title={t("speed")}>
        {#each SPEEDS as s (s)}<option value={s}>{s}×</option>{/each}
      </select>
      <button class={["flex flex-none items-center gap-1.5 px-2.5 text-xs", debugOn && "border-accent bg-accent-soft text-accent"]}
        aria-pressed={debugOn} onclick={() => (debugOn = !debugOn)} title={t("stepModeHint")}>
        <svg viewBox="0 0 16 16" aria-hidden="true" class="size-3.5">
          <path d="M3 4h10M3 8h6M3 12h10" stroke="currentColor" stroke-width="1.6" /><path d="M11 5.5v5l3.5-2.5z" fill="currentColor" />
        </svg>
        {t("stepMode")}
      </button>
    </div>
  </section>

  <!-- side column -->
  <aside class="flex min-h-0 min-w-0 flex-col gap-2 overflow-y-auto md:col-span-2 xl:col-span-1">
    {#if wide}{@render setupBar()}{/if}

    {#if m}
      <div class="panel min-h-24 flex-[0_1_auto] overflow-y-auto px-3.5 pt-2.5 pb-3 text-[0.88rem] [&_code]:rounded-xs [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:text-[0.88em] [&_p]:my-1.5 [&_p]:leading-normal">
        <div class="flex items-center justify-between">
          <button class="btn-link text-xs" onclick={() => onopen(null)}>{t("allMissions")}</button>
          {#if progress.has(m.id)}
            <span class="rounded-xs border border-ok px-1.5 font-tech text-[0.7rem] uppercase tracking-[0.12em] text-ok">{t("done")}</span>
          {/if}
        </div>
        <h3 class="mt-1.5 mb-1 text-lg">{m.title[i18n.lang]}</h3>
        <RichText text={m.intro[i18n.lang]} />
        <div class="my-2.5 rounded-xs border border-accent/45 bg-accent-soft px-2.5 py-2">
          <span class="panel-title mr-1 inline-flex text-accent">{t("goal")}</span> {m.goal[i18n.lang]}
        </div>
        {#each m.hints.slice(0, hintsShown) as h, i (i)}
          <div class="my-1.5 rounded-xs border border-dashed border-line-strong px-2.5 py-1.5 [&_p]:inline">
            <span class="panel-title mr-1 inline-flex text-hot" style:--mk="var(--hot)">{t("hintN", i + 1)}</span> <RichText text={h[i18n.lang]} />
          </div>
        {/each}
        {#if hintsShown < m.hints.length}
          <button class="px-2.5 py-0.5 text-xs" onclick={() => hintsShown++}>+ {t("showHint")}</button>
        {/if}
      </div>
    {/if}

    {#if missionText}
      <div class={["panel flex flex-none flex-col items-center gap-2 p-2.5 text-center font-tech font-bold tracking-wide",
        missionOk ? "border-ok/55 bg-ok/10 text-lg text-ok" : "border-bad/45 bg-bad/8 text-[0.92rem] text-bad"]}>
        <span>{missionText}</span>
        {#if missionOk && next}<button class="btn-primary" onclick={() => onopen(next.id)}>{t("nextMission")}</button>{/if}
      </div>
    {:else if resultText}
      <div class="panel flex-none p-2.5 text-center font-tech text-lg font-bold tracking-wide">{resultText}</div>
    {/if}

    {#if debugOn}
      <div class="panel flex min-h-36 flex-[1_1_auto] flex-col">
        <h3 class="panel-title border-b border-line px-3 py-2" style:--mk="var(--hot)">{dbgView ? t("variables") : t("stepMode")}</h3>
        <div class="min-h-0 flex-1 overflow-y-auto px-3 py-1.5">
          {#if dbgMessage}<p class={["mt-0 mb-1.5 text-xs", dbgStop === "error" ? "text-bad" : "text-hot"]}>{dbgMessage}</p>{/if}
          {#if dbgView}
            <DebugPanel stack={dbgView.stack} globals={dbgView.globals} locals={dbgView.locals} previous={dbgPrevious} />
          {:else}
            <p class="m-0 text-xs text-dim">{t("stepModeHint")}</p>
          {/if}
        </div>
      </div>
    {/if}

    {#if frame}
      <div class="grid flex-none grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-1.5">
        {#each frame.robots as r, i (i)}
          <div class={["panel px-2.5 pt-1.5 pb-2", r.out && "opacity-60"]} style:--c={matchColors[i]}>
            <div class="flex min-w-0 items-center gap-2 font-tech text-[0.9rem] font-semibold tracking-wide">
              <span class="diamond shadow-[0_0_6px_var(--c)]"></span><span class="truncate">{names[i]}</span>
              <span class="ml-auto font-mono text-xs">{r.paint}%</span>
            </div>
            <!-- paint on the robot, split by who threw it -->
            <div class="mt-1.5 mb-1 flex h-1.5 overflow-hidden bg-surface-3" title={t("paintOf", r.paint)}>
              {#each r.paintBy as amount, k (k)}
                {#if amount > 0}<div class="h-full" style:width="{amount}%" style:background={matchColors[k] ?? WALL_PAINT}></div>{/if}
              {/each}
            </div>
            <!-- step by step the cards are smaller, to leave room for the variables -->
            {#if !debugOn || r.out}
              <div class="flex flex-wrap gap-x-3 font-mono text-[0.68rem] text-muted">
                {#if r.out}<span class="font-semibold text-(--c)">{t("outOfGame")}</span>
                {:else}<span>{t("speedLabel")} {r.speed}%</span><span>{cyclesLastTick[i]} {t("cyclesTick")}</span>{/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {:else if !m && !debugOn}
      <p class="m-0 text-xs text-dim">{t("noMatch")}</p>
    {/if}

    {#if profile && !debugOn}
      <details class="panel min-h-20 flex-[0_8_auto] overflow-y-auto px-3 py-2 text-[0.85rem]" open>
        <summary class="cursor-pointer list-none"><span class="panel-title" style:--mk="var(--hot)">{t("profile")}</span></summary>
        <p class="mt-1 mb-0 text-xs text-dim">{t("profileHint")}</p>
        <ol class="mt-1.5 grid list-none gap-0.5 p-0">
          {#each profile.top as p (p.line)}
            <li class="flex min-w-0 items-baseline gap-2">
              <span class="min-w-12 bg-linear-to-r from-hot/40 from-(--w) to-transparent to-(--w) px-1 text-right font-mono text-xs font-bold"
                style:--w="{Math.round(p.share * 100)}%">{Math.round(p.share * 100)}%</span>
              <span class="whitespace-nowrap font-mono text-[0.72rem] text-dim">{t("line")} {p.line}</span>
              <code class="truncate text-[0.78rem]">{p.code}</code>
            </li>
          {/each}
        </ol>
      </details>
    {/if}

    <div class={["panel flex flex-col", debugOn ? "min-h-24 xl:flex-[0_1_9rem]" : "min-h-28 xl:flex-1"]}>
      <h3 class="panel-title border-b border-line px-3 py-2">{t("console")}</h3>
      <div class="max-h-56 overflow-y-auto px-3 py-1.5 font-mono text-[0.74rem] leading-normal xl:max-h-none xl:min-h-0 xl:flex-1" {@attach scrollToEnd}>
        {#each visibleLog as e (e.id)}
          <div class={[e.kind === "error" && "text-bad", e.kind === "info" && "text-muted"]}>
            <span class="text-dim">{String(e.tick).padStart(5, "0")}</span> <b style:color={matchColors[e.robot]}>{names[e.robot]}</b> {e.text}
          </div>
        {:else}
          <div class="text-xs text-dim">{t("consoleEmpty")}</div>
        {/each}
      </div>
    </div>
  </aside>
</div>
