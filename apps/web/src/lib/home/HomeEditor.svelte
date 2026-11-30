<script lang="ts">
import type { HomeLayout, Pin } from "@soundbucket/api";
import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Icon from "$lib/ui/Icon.svelte";
import Sheet from "$lib/ui/Sheet.svelte";
import { toast } from "$lib/ui/toast.svelte";
import {
  ADD_KINDS,
  addPinToRow,
  addRow,
  canAddRow,
  defaultTitle,
  effectiveLimit,
  KIND_LABEL,
  MAX_LIMIT,
  MAX_PINS,
  movePin,
  moveRow,
  pinKey,
  pinLabel,
  removePinFromRow,
  removeRow,
  renameRow,
  rowTitle,
  shiftRow,
  stepLimit,
  toggleHidden,
} from "./layout";
import { localEntries, type PickerEntry, searchEntries } from "./picker";
import { homeLayout } from "./store.svelte";

/** Home editor: rows (reorder, hide, size, rename, add, delete) and the pins inside pinned rows. */
let {
  open,
  onclose,
  onsaved,
  names = new Map(),
}: {
  open: boolean;
  onclose: () => void;
  /** Called after the layout was saved or reset, so Home reloads. */
  onsaved: () => void;
  /** Titles of pinned things by pin key (from the rows Home shows). */
  names?: Map<string, string>;
} = $props();

let draft = $state<HomeLayout>(homeLayout.layout);
let dirty = $state(false);
let saving = $state(false);
let editing = $state<string | null>(null); // a pinned row's id: its pins are shown
let picking = $state(false);
let adding = $state(false);
let confirmReset = $state(false);
let q = $state("");
let found = $state<PickerEntry[]>([]);
let dragId = $state<string | null>(null);
const learned = new Map<string, string>();

$effect(() => {
  if (open) {
    draft = homeLayout.layout;
    dirty = false;
    editing = null;
    picking = false;
    adding = false;
    confirmReset = false;
    q = "";
    found = [];
    learned.clear();
  }
});

const editingRow = $derived(draft.rows.find((r) => r.id === editing));
const label = (p: Pin) => learned.get(pinKey(p)) ?? pinLabel(p, names);

function change(next: HomeLayout): void {
  draft = next;
  dirty = true;
}

// ---- picker -------------------------------------------------------------------------------------
let searchToken = 0;
$effect(() => {
  const term = q;
  if (!picking) return;
  const mine = ++searchToken;
  const timer = setTimeout(async () => {
    const hits = await searchEntries(term).catch(() => []);
    if (mine === searchToken) found = hits;
  }, 250);
  return () => clearTimeout(timer);
});
const entries = $derived<PickerEntry[]>(
  picking
    ? [...localEntries(q, session.me?.libraries ?? []), ...found].filter(
        (e) => !(editingRow?.pins ?? []).some((p) => pinKey(p) === pinKey(e.pin)),
      )
    : [],
);

function pick(e: PickerEntry): void {
  if (!editing) return;
  learned.set(pinKey(e.pin), e.label);
  change(addPinToRow(draft, editing, e.pin));
}

// ---- save ---------------------------------------------------------------------------------------
async function save(): Promise<void> {
  if (saving) return;
  saving = true;
  try {
    await homeLayout.save(draft);
    toast.show("Home updated");
    onsaved();
    onclose();
  } catch (err) {
    toast.show(
      err instanceof ApiError && err.isNetwork ? "You're offline" : "Couldn't save. Try again.",
    );
  } finally {
    saving = false;
  }
}

async function reset(): Promise<void> {
  confirmReset = false;
  try {
    await homeLayout.reset();
    toast.show("Home reset");
    onsaved();
    onclose();
  } catch {
    toast.show("Couldn't reset. Try again.");
  }
}

function back(): void {
  if (picking) picking = false;
  else editing = null;
}

function drop(onto: string): void {
  if (!dragId || dragId === onto) return;
  change(
    moveRow(
      draft,
      dragId,
      draft.rows.findIndex((r) => r.id === onto),
    ),
  );
  dragId = null;
}
</script>

<Sheet
  {open}
  title={picking ? "Add to row" : editingRow ? rowTitle(editingRow) : "Customize Home"}
  onclose={onclose}
>
  {#if picking}
    <button class="link" onclick={back}><Icon name="back" size={18} /> Back</button>
    <input
      class="field"
      type="search"
      placeholder="Search books, music, podcasts, libraries"
      aria-label="Search to add"
      bind:value={q}
    />
    <ul class="list" aria-label="Results">
      {#each entries as e (pinKey(e.pin))}
        <li class="item">
          <span class="grow">
            <span class="name">{e.label}</span>
            <span class="sub">{e.sub}</span>
          </span>
          <button
            class="small"
            disabled={(editingRow?.pins?.length ?? 0) >= MAX_PINS}
            aria-label={`Add ${e.label}`}
            onclick={() => pick(e)}>Add</button
          >
        </li>
      {/each}
      {#if entries.length === 0}<li class="none">Nothing to add. Try another search.</li>{/if}
    </ul>
  {:else if editingRow}
    <button class="link" onclick={back}><Icon name="back" size={18} /> All rows</button>
    <ul class="list" aria-label="Pins">
      {#each editingRow.pins ?? [] as p, i (pinKey(p))}
        <li class="item">
          <span class="grow name">{label(p)}</span>
          <button
            class="icon"
            aria-label={`Move ${label(p)} up`}
            disabled={i === 0}
            onclick={() => change(movePin(draft, editingRow.id, i, i - 1))}
            ><span class="up"><Icon name="chevron" size={18} /></span></button
          >
          <button
            class="icon"
            aria-label={`Move ${label(p)} down`}
            disabled={i === (editingRow.pins?.length ?? 0) - 1}
            onclick={() => change(movePin(draft, editingRow.id, i, i + 1))}
            ><span class="dn"><Icon name="chevron" size={18} /></span></button
          >
          <button
            class="icon"
            aria-label={`Remove ${label(p)}`}
            onclick={() => change(removePinFromRow(draft, editingRow.id, p))}
            ><Icon name="trash" size={18} /></button
          >
        </li>
      {/each}
      {#if (editingRow.pins ?? []).length === 0}
        <li class="none">Nothing pinned yet.</li>
      {/if}
    </ul>
    <button
      class="btn-secondary wide"
      disabled={(editingRow.pins?.length ?? 0) >= MAX_PINS}
      onclick={() => (picking = true)}>Add</button
    >
  {:else}
    <ul class="list" aria-label="Home rows">
      {#each draft.rows as r, i (r.id)}
        <li
          class="rowitem"
          class:hidden={r.hidden}
          draggable="true"
          ondragstart={() => (dragId = r.id)}
          ondragover={(ev) => ev.preventDefault()}
          ondrop={() => drop(r.id)}
        >
          <div class="top">
            <span class="handle" aria-hidden="true"><Icon name="drag" size={18} /></span>
            <span class="grow">
              <input
                class="rename"
                aria-label={`Name of ${rowTitle(r)}`}
                value={rowTitle(r)}
                placeholder={defaultTitle(r)}
                maxlength="60"
                onchange={(ev) => change(renameRow(draft, r.id, ev.currentTarget.value))}
              />
              <span class="sub">{KIND_LABEL[r.kind]}</span>
            </span>
            <button
              class="icon"
              aria-label={`Move ${rowTitle(r)} up`}
              disabled={i === 0}
              onclick={() => change(shiftRow(draft, r.id, -1))}
              ><span class="up"><Icon name="chevron" size={18} /></span></button
            >
            <button
              class="icon"
              aria-label={`Move ${rowTitle(r)} down`}
              disabled={i === draft.rows.length - 1}
              onclick={() => change(shiftRow(draft, r.id, 1))}
              ><span class="dn"><Icon name="chevron" size={18} /></span></button
            >
          </div>
          <div class="ctl">
            <button
              class="small"
              aria-pressed={!r.hidden}
              aria-label={`${r.hidden ? "Show" : "Hide"} ${rowTitle(r)}`}
              onclick={() => change(toggleHidden(draft, r.id))}
              ><Icon name="eye" size={16} /> {r.hidden ? "Hidden" : "Shown"}</button
            >
            {#if r.kind !== "pinned"}
              <span class="stepper" role="group" aria-label={`Items in ${rowTitle(r)}`}>
                <button
                  class="icon"
                  aria-label={`Fewer items in ${rowTitle(r)}`}
                  disabled={effectiveLimit(r) <= 1}
                  onclick={() => change(stepLimit(draft, r.id, -1))}>−</button
                >
                <output aria-label={`Items in ${rowTitle(r)}`}>{effectiveLimit(r)}</output>
                <button
                  class="icon"
                  aria-label={`More items in ${rowTitle(r)}`}
                  disabled={effectiveLimit(r) >= MAX_LIMIT}
                  onclick={() => change(stepLimit(draft, r.id, 1))}>+</button
                >
              </span>
            {:else}
              <button class="small" onclick={() => (editing = r.id)}
                >Pins ({r.pins?.length ?? 0})</button
              >
              <button
                class="small danger"
                aria-label={`Delete ${rowTitle(r)}`}
                onclick={() => change(removeRow(draft, r.id))}>Delete</button
              >
            {/if}
          </div>
        </li>
      {/each}
    </ul>

    {#if adding}
      <ul class="list" aria-label="Row types">
        {#each ADD_KINDS as k (k)}
          <li>
            <button
              class="kind"
              onclick={() => {
                change(addRow(draft, k));
                adding = false;
              }}>{KIND_LABEL[k]}</button
            >
          </li>
        {/each}
      </ul>
    {:else}
      <button class="btn-secondary wide" disabled={!canAddRow(draft)} onclick={() => (adding = true)}
        >Add row</button
      >
    {/if}

    {#if confirmReset}
      <p class="confirm">Put Home back the way it was? Your rows and pins are removed.</p>
      <div class="foot">
        <button class="btn-secondary" onclick={() => (confirmReset = false)}>Cancel</button>
        <button class="btn-danger" onclick={reset}>Reset</button>
      </div>
    {:else}
      <div class="foot">
        <button class="btn-secondary" onclick={() => (confirmReset = true)}>Reset to default</button>
        <button class="btn-primary" disabled={!dirty || saving} onclick={save}>Save</button>
      </div>
    {/if}
  {/if}
</Sheet>

<style>
  .list {
    list-style: none;
    margin: 8px 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .rowitem {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px;
    background: var(--surface-2);
  }
  .rowitem.hidden {
    opacity: 0.6;
  }
  .top,
  .ctl,
  .item {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ctl {
    margin-top: 6px;
    flex-wrap: wrap;
  }
  .item {
    min-height: 48px;
    border-bottom: 1px solid var(--border);
  }
  .grow {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .handle {
    color: var(--muted);
    cursor: grab;
  }
  .rename {
    background: transparent;
    border: 0;
    font-size: 15px;
    font-weight: 600;
    color: inherit;
    min-height: 32px;
    width: 100%;
  }
  .name {
    font-size: 15px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: 12px;
    color: var(--muted);
  }
  .icon {
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .icon:disabled {
    opacity: 0.35;
  }
  .up {
    display: flex;
    transform: rotate(180deg);
  }
  .dn {
    display: flex;
  }
  .small {
    min-height: 40px;
    padding: 0 12px;
    border-radius: 20px;
    border: 1px solid var(--border);
    font-size: 13px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .small.danger {
    color: var(--danger, #e5484d);
  }
  .stepper {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    margin-left: auto;
  }
  .stepper output {
    min-width: 24px;
    text-align: center;
    font-weight: 600;
  }
  .kind {
    width: 100%;
    min-height: 44px;
    text-align: left;
    padding: 0 8px;
    border-bottom: 1px solid var(--border);
    font-size: 14px;
  }
  .wide {
    width: 100%;
    margin-top: 8px;
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 44px;
    color: var(--accent-text);
    font-weight: 600;
  }
  .field {
    width: 100%;
    min-height: 44px;
    margin-top: 4px;
  }
  .none,
  .confirm {
    color: var(--muted);
    font-size: 14px;
    padding: 12px 0;
  }
  .foot {
    display: flex;
    gap: 8px;
    justify-content: space-between;
    margin-top: 16px;
  }
</style>
