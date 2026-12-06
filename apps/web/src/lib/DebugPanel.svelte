<script lang="ts">
  import type { DebugFrame, DebugVar } from "@paintarena/engine";
  import { i18n } from "./i18n.svelte.ts";

  interface Props {
    /** Functions being run, the current one first. */
    stack: DebugFrame[];
    globals: DebugVar[];
    /** Variables of the current function. */
    locals: DebugVar[];
    /** Values before the last step ("function:name", "" for globals): what changed is marked. */
    previous: Map<string, Int32Array>;
  }
  let { stack, globals, locals, previous }: Props = $props();
  const t = i18n.t;

  /** Array elements shown before the "show all" button. */
  const SHORT = 8;
  /** Most array elements shown at all. */
  const MAX = 1024;
  let open = $state<Record<string, boolean>>({});

  const changed = (key: string, values: Int32Array, i: number) => {
    const p = previous.get(key);
    return !!p && p.length === values.length && p[i] !== values[i];
  };
</script>

{#snippet vars(list: DebugVar[], fn: string)}
  {#each list as v (v.name + ":" + v.line)}
    {@const key = fn + ":" + v.name}
    {#if v.size === 0}
      <div class="flex min-w-0 items-baseline gap-2">
        <span class="truncate text-muted">{v.name}</span>
        <span class={["ml-auto tabular-nums", changed(key, v.values, 0) && "font-bold text-hot"]}>{v.values[0]}</span>
      </div>
    {:else}
      {@const all = open[key]}
      {@const shown = Math.min(v.size, all ? MAX : SHORT)}
      <div class="min-w-0">
        <div class="flex items-baseline gap-2">
          <span class="text-muted">{v.name}[{v.size}]</span>
          {#if v.size > SHORT}
            <button class="btn-link ml-auto text-[0.68rem]" onclick={() => (open[key] = !all)}>{all ? "−" : "+"} {v.size}</button>
          {/if}
        </div>
        <div class="flex flex-wrap gap-x-2 pl-2">
          {#each { length: shown } as _, i (i)}
            <span class={["tabular-nums", changed(key, v.values, i) && "font-bold text-hot"]} title="{v.name}[{i}]">{v.values[i]}</span>
          {/each}
          {#if shown < v.size}<span class="text-dim">…</span>{/if}
        </div>
      </div>
    {/if}
  {/each}
{/snippet}

<div class="grid gap-1.5 font-mono text-[0.76rem]">
  {#if stack.length !== 1}
    <!-- functions being run, from main to the current one -->
    {@const chain = stack.length ? [...stack].reverse().map((f) => f.fn + "()").join(" › ") : t("startup")}
    <div class="truncate text-[0.72rem] text-dim" title={chain}>{chain}</div>
  {/if}
  {#if stack.length}
    <div class="grid gap-0.5">
      <div class="label-tech text-accent">{stack[0].fn}()</div>
      {#if locals.length}{@render vars(locals, stack[0].fn)}{:else}<span class="text-dim">{t("noVariables")}</span>{/if}
    </div>
  {/if}
  <div class="grid gap-0.5">
    <div class="label-tech">{t("globals")}</div>
    {#if globals.length}{@render vars(globals, "")}{:else}<span class="text-dim">{t("noVariables")}</span>{/if}
  </div>
</div>
