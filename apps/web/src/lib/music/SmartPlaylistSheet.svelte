<script lang="ts">
import type { PlaylistSummary, SmartPreviewResponse, SmartRules } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { artistsLine, songCount } from "../format";
import Sheet from "../ui/Sheet.svelte";
import { toast } from "../ui/toast.svelte";
import SmartRuleRow from "./SmartRuleRow.svelte";
import {
  applyTemplate,
  checkDraft,
  draftFromRules,
  type EditorDraft,
  LIMIT_MAX,
  MAX_RULES,
  newDraft,
  newRule,
  plainError,
  SORT_FIELDS,
  TEMPLATES,
} from "./smart-rules";

/**
 * Create or edit a smart playlist: name, match, rule rows, sort, limit and a live preview. Pass
 * `playlist` to edit (pre-filled with its rules); leave it null to create.
 */
let {
  open = $bindable(false),
  playlist = null,
  onsaved,
}: {
  open?: boolean;
  playlist?: { id: string; name: string; rules?: SmartRules } | null;
  /** The playlist was created or changed. */
  onsaved?: (p: PlaylistSummary) => void;
} = $props();

const PREVIEW_ROWS = 5;

let draft = $state<EditorDraft>(newDraft());
let submitted = $state(false);
let busy = $state(false);
let saveError = $state<string | null>(null);
let preview = $state<SmartPreviewResponse | null>(null);
let previewing = $state(false);
let previewError = $state<string | null>(null);

const editing = $derived(!!playlist);
const check = $derived(checkDraft(draft));
/** Changes only when the rules the server would see change (not on a rename). */
const rulesKey = $derived(JSON.stringify(check.rules));
const libraries = $derived((session.musicLibraries ?? []).map((l) => ({ id: l.id, name: l.name })));

function init() {
  submitted = false;
  busy = false;
  saveError = null;
  preview = null;
  previewError = null;
  draft =
    playlist?.rules !== undefined
      ? draftFromRules(playlist.name, playlist.rules)
      : { ...newDraft(), name: playlist?.name ?? "" };
}

let wasOpen = false;
$effect(() => {
  if (open && !wasOpen) untrack(init);
  wasOpen = open;
});

// Live preview: one call 400 ms after the last edit, only for rules that are valid.
$effect(() => {
  void rulesKey;
  if (!open) return;
  const rules = untrack(() => check.rules);
  previewError = null;
  if (!rules) {
    preview = null;
    previewing = false;
    return;
  }
  previewing = true;
  const ctrl = new AbortController();
  const timer = setTimeout(async () => {
    try {
      const r = await api.previewSmartPlaylist(rules, ctrl.signal);
      if (ctrl.signal.aborted) return;
      preview = r;
    } catch (err) {
      if (ctrl.signal.aborted) return;
      preview = null;
      previewError = plainError(err, "Couldn't preview these rules.");
    }
    previewing = false;
  }, 400);
  return () => {
    clearTimeout(timer);
    ctrl.abort();
  };
});

function addRule() {
  if (draft.rules.length >= MAX_RULES) return;
  draft.rules = [...draft.rules, newRule("genre")];
}

function removeRule(id: number) {
  if (draft.rules.length <= 1) return;
  draft.rules = draft.rules.filter((r) => r.id !== id);
}

async function save(e: Event) {
  e.preventDefault();
  submitted = true;
  saveError = null;
  const c = check;
  if (busy || c.name || !c.rules) return;
  const name = draft.name.trim();
  busy = true;
  try {
    let saved: PlaylistSummary;
    if (playlist) {
      saved = await api.updatePlaylist(playlist.id, { name, rules: c.rules });
      toast.show(`Saved ${name}`);
    } else {
      saved = await api.createSmartPlaylist(name, c.rules);
      toast.show(`Created ${name}`);
    }
    open = false;
    onsaved?.(saved);
  } catch (err) {
    saveError = plainError(err, "Couldn't save the playlist.");
  } finally {
    busy = false;
  }
}
</script>

<Sheet
  {open}
  title={editing ? "Edit rules" : "New smart playlist"}
  onclose={() => (open = false)}
>
  <form class="form" onsubmit={save} novalidate>
    {#if !editing}
      <div class="tpls" role="group" aria-label="Starter templates">
        {#each TEMPLATES as t (t.id)}
          <button type="button" class="tpl" onclick={() => (draft = applyTemplate(draft, t))}>
            {t.label}
          </button>
        {/each}
      </div>
    {/if}

    <div>
      <label class="lbl" for="sp-name">Playlist name</label>
      <input
        id="sp-name"
        class="input"
        class:invalid={submitted && !!check.name}
        type="text"
        maxlength="100"
        autocomplete="off"
        aria-describedby={submitted && check.name ? "sp-name-err" : undefined}
        bind:value={draft.name}
      />
      {#if submitted && check.name}
        <p class="err" id="sp-name-err" role="alert">{check.name}</p>
      {/if}
    </div>

    <fieldset class="match">
      <legend class="lbl">Match</legend>
      <label><input type="radio" name="sp-match" value="all" bind:group={draft.match} /> All rules</label>
      <label><input type="radio" name="sp-match" value="any" bind:group={draft.match} /> Any rule</label>
    </fieldset>

    <div class="rules">
      {#each draft.rules as rule, i (rule.id)}
        <SmartRuleRow
          {rule}
          n={i + 1}
          onchange={(next) => (draft.rules = draft.rules.map((r) => (r.id === next.id ? next : r)))}
          error={submitted ? (check.ruleErrors[i] ?? null) : null}
          {libraries}
          canRemove={draft.rules.length > 1}
          onremove={() => removeRule(rule.id)}
        />
      {/each}
      <button
        type="button"
        class="btn-secondary"
        disabled={draft.rules.length >= MAX_RULES}
        onclick={addRule}
      >
        Add rule
      </button>
    </div>

    <div class="sort">
      <div class="col">
        <label class="lbl" for="sp-sort">Sort by</label>
        <select id="sp-sort" class="input" bind:value={draft.sortField}>
          {#each SORT_FIELDS as s (s.field)}<option value={s.field}>{s.label}</option>{/each}
        </select>
      </div>
      <div class="col">
        <label class="lbl" for="sp-order">Order</label>
        <select
          id="sp-order"
          class="input"
          disabled={draft.sortField === "random"}
          bind:value={draft.sortOrder}
        >
          <option value="asc">Ascending</option>
          <option value="desc">Descending</option>
        </select>
      </div>
    </div>

    <div>
      <label class="lbl" for="sp-limit">Limit (songs, up to {LIMIT_MAX})</label>
      <input
        id="sp-limit"
        class="input"
        class:invalid={submitted && !!check.limit}
        type="number"
        min="1"
        max={LIMIT_MAX}
        inputmode="numeric"
        value={draft.limit}
        oninput={(e) => (draft.limit = e.currentTarget.value)}
        aria-describedby={submitted && check.limit ? "sp-limit-err" : undefined}
      />
      {#if submitted && check.limit}
        <p class="err" id="sp-limit-err" role="alert">{check.limit}</p>
      {/if}
    </div>

    <section class="preview" aria-label="Preview" aria-live="polite">
      {#if previewError}
        <p class="err" role="alert">{previewError}</p>
      {:else if !check.rulesValid}
        <p class="note">Finish the rules to see a preview.</p>
      {:else if preview}
        <p class="count">
          {preview.total === 0 ? "No songs match" : `${songCount(preview.total)} match`}
        </p>
        <ol class="tracks">
          {#each preview.tracks.slice(0, PREVIEW_ROWS) as t (t.id)}
            <li><span class="tt">{t.title}</span> <span class="ta">{artistsLine(t.artists)}</span></li>
          {/each}
        </ol>
        {#if preview.total > PREVIEW_ROWS}
          <p class="note">and {preview.total - PREVIEW_ROWS} more</p>
        {/if}
      {:else if previewing}
        <p class="note" aria-busy="true">Checking…</p>
      {/if}
    </section>

    {#if saveError}<p class="err" role="alert">{saveError}</p>{/if}

    <div class="save">
      <button type="submit" class="btn-primary" disabled={busy}>
        {editing ? "Save rules" : "Create"}
      </button>
    </div>
  </form>
</Sheet>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .lbl {
    display: block;
    margin: 8px 0 6px;
    font-size: 13px;
    color: var(--muted);
    padding: 0;
  }
  .tpls {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .tpl {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 18px;
    background: var(--chip);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
  }
  .match {
    border: 0;
    margin: 0;
    padding: 0;
    display: flex;
    gap: 20px;
    flex-wrap: wrap;
    align-items: center;
    font-size: 15px;
  }
  .match legend {
    width: 100%;
  }
  .match label {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
  }
  .rules {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .sort {
    display: flex;
    gap: 12px;
  }
  .col {
    flex: 1;
    min-width: 0;
  }
  .preview {
    padding: 12px;
    border-radius: 12px;
    background: var(--chip);
  }
  .count {
    margin: 0 0 6px;
    font-weight: 700;
    font-size: 14px;
  }
  .tracks {
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 13px;
  }
  .tracks li {
    padding: 2px 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ta {
    color: var(--muted);
  }
  .note {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
  }
  .err {
    margin: 8px 0 0;
    font-size: 13px;
    color: var(--danger-text);
  }
  .save {
    position: sticky;
    bottom: -20px;
    padding: 8px 0 20px;
    margin-bottom: -20px;
    background: var(--surface);
  }
</style>
