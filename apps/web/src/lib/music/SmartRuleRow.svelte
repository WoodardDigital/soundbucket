<script lang="ts">
import { onDestroy } from "svelte";
import { api } from "../api/client";
import Icon from "../ui/Icon.svelte";
import {
  ALBUM_TYPES,
  DAY_PRESETS,
  FIELDS,
  isPickerField,
  OP_LABELS,
  opsFor,
  type RuleDraft,
  type RuleField,
  valueKind,
  withField,
} from "./smart-rules";

/** One rule row of the smart playlist editor: field, operator and a value control for that field. */
let {
  rule,
  n,
  error = null,
  libraries,
  canRemove,
  onchange,
  onremove,
}: {
  rule: RuleDraft;
  /** 1-based position, for the accessible names. */
  n: number;
  error?: string | null;
  libraries: { id: string; name: string }[];
  canRemove: boolean;
  /** The row with its edit applied (same `id`). */
  onchange: (next: RuleDraft) => void;
  onremove: () => void;
} = $props();

const kind = $derived(valueKind(rule.field, rule.op));
const ops = $derived(opsFor(rule.field));
const pick = $derived(isPickerField(rule.field) && (rule.op === "is" || rule.op === "isNot"));
const errId = $derived(`sr-err-${rule.id}`);
const listId = $derived(`sr-list-${rule.id}`);

const patch = (p: Partial<RuleDraft>) => onchange({ ...rule, ...p });
const input = (e: Event) => (e.currentTarget as HTMLInputElement | HTMLSelectElement).value;

// "is" / "is not" on a name field suggests what the library has (debounced search).
let suggestions = $state<string[]>([]);
let timer: ReturnType<typeof setTimeout> | undefined;
let seq = 0;

$effect(() => {
  const q = rule.text.trim();
  const field = rule.field;
  clearTimeout(timer);
  if (!pick || q.length === 0) {
    suggestions = [];
    return;
  }
  timer = setTimeout(async () => {
    const mine = ++seq;
    try {
      const r = await api.musicSearch(q, 8);
      if (mine !== seq) return;
      const names =
        field === "genre"
          ? (r.genres ?? []).map((g) => g.name)
          : field === "album"
            ? r.albums.map((a) => a.title)
            : r.artists.map((a) => a.name);
      suggestions = [...new Set(names)].slice(0, 8);
    } catch {
      suggestions = []; // suggestions are a convenience; a plain text value still works
    }
  }, 250);
});

onDestroy(() => clearTimeout(timer));
</script>

<div class="rule" class:bad={!!error}>
  <div class="line">
    <select
      class="input sel"
      aria-label="Rule {n} field"
      value={rule.field}
      onchange={(e) => onchange(withField(rule, input(e) as RuleField))}
    >
      {#each FIELDS as f (f.field)}<option value={f.field}>{f.label}</option>{/each}
    </select>
    <select
      class="input sel"
      aria-label="Rule {n} operator"
      value={rule.op}
      onchange={(e) => patch({ op: input(e) })}
    >
      {#each ops as op (op)}<option value={op}>{OP_LABELS[op]}</option>{/each}
    </select>
    <button
      type="button"
      class="rm"
      aria-label="Remove rule {n}"
      disabled={!canRemove}
      onclick={onremove}
    >
      <Icon name="trash" size={20} />
    </button>
  </div>

  <div class="line">
    {#if kind === "text"}
      <input
        class="input"
        class:invalid={!!error}
        type="text"
        maxlength="200"
        autocomplete="off"
        aria-label="Rule {n} value"
        aria-describedby={error ? errId : undefined}
        list={pick ? listId : undefined}
        value={rule.text}
        oninput={(e) => patch({ text: input(e) })}
      />
      {#if pick}
        <datalist id={listId}>
          {#each suggestions as s (s)}<option value={s}></option>{/each}
        </datalist>
      {/if}
    {:else if kind === "number"}
      <input
        class="input num"
        class:invalid={!!error}
        type="number"
        inputmode="decimal"
        aria-label={rule.op === "between" ? `Rule ${n} minimum` : `Rule ${n} value`}
        aria-describedby={error ? errId : undefined}
        value={rule.a}
        oninput={(e) => patch({ a: input(e) })}
      />
      {#if rule.op === "between"}
        <span class="and">and</span>
        <input
          class="input num"
          class:invalid={!!error}
          type="number"
          inputmode="decimal"
          aria-label="Rule {n} maximum"
          aria-describedby={error ? errId : undefined}
          value={rule.b}
          oninput={(e) => patch({ b: input(e) })}
        />
      {/if}
    {:else if kind === "days"}
      <input
        class="input num"
        class:invalid={!!error}
        type="number"
        min="1"
        max="3650"
        inputmode="numeric"
        aria-label="Rule {n} days"
        aria-describedby={error ? errId : undefined}
        value={rule.a}
        oninput={(e) => patch({ a: input(e) })}
      />
      <span class="and">days</span>
    {:else if kind === "bool"}
      <label class="toggle">
        <input
          type="checkbox"
          role="switch"
          aria-label="Rule {n} liked"
          checked={rule.flag}
          onchange={(e) => patch({ flag: e.currentTarget.checked })}
        />
        <span>{rule.flag ? "Liked" : "Not liked"}</span>
      </label>
    {:else if kind === "library"}
      <select
        class="input sel"
        class:invalid={!!error}
        aria-label="Rule {n} library"
        value={rule.text}
        onchange={(e) => patch({ text: input(e) })}
      >
        <option value="">Choose a library</option>
        {#each libraries as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
      </select>
    {:else if kind === "albumType"}
      <select
        class="input sel"
        aria-label="Rule {n} album type"
        value={rule.text}
        onchange={(e) => patch({ text: input(e) })}
      >
        {#each ALBUM_TYPES as t (t)}<option value={t}>{t}</option>{/each}
      </select>
    {:else}
      <span class="none">No value needed</span>
    {/if}
  </div>

  {#if kind === "days"}
    <div class="presets" role="group" aria-label="Rule {n} day presets">
      {#each DAY_PRESETS as d (d)}
        <button
          type="button"
          class="preset"
          class:on={rule.a === String(d)}
          aria-pressed={rule.a === String(d)}
          onclick={() => patch({ a: String(d) })}
        >
          {d} days
        </button>
      {/each}
    </div>
  {/if}

  {#if error}<p class="err" id={errId} role="alert">{error}</p>{/if}
</div>

<style>
  .rule {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .rule.bad {
    border-color: var(--danger-border);
  }
  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .sel {
    flex: 1;
    min-width: 0;
  }
  .num {
    flex: 1;
    min-width: 0;
  }
  .and,
  .none {
    font-size: 13px;
    color: var(--muted);
  }
  .rm {
    width: 48px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .rm:disabled {
    opacity: 0.35;
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 48px;
    font-size: 15px;
  }
  .toggle input {
    width: 22px;
    height: 22px;
    accent-color: var(--accent);
  }
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .preset {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 18px;
    background: var(--chip);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
  }
  .preset.on {
    background: var(--accent);
    color: var(--on-accent);
  }
  .err {
    margin: 0;
    font-size: 13px;
    color: var(--danger-text);
  }
</style>
