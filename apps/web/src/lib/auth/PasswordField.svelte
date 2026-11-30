<script lang="ts">
/**
 * Labelled password input with a show/hide toggle.
 * Props: id, label, value (bindable), autocomplete ("current-password" | "new-password"),
 * placeholder, invalid, describedby.
 */
import Icon from "$lib/ui/Icon.svelte";

let {
  id,
  label,
  value = $bindable(""),
  autocomplete = "current-password",
  placeholder = "Password",
  invalid = false,
  describedby,
}: {
  id: string;
  label: string;
  value?: string;
  autocomplete?: "current-password" | "new-password";
  placeholder?: string;
  invalid?: boolean;
  describedby?: string;
} = $props();

let shown = $state(false);
</script>

<div class="field">
  <label for={id}>{label}</label>
  <div class="wrap">
    <input
      {id}
      class="input"
      class:invalid
      type={shown ? "text" : "password"}
      {autocomplete}
      {placeholder}
      aria-describedby={describedby}
      bind:value
    />
    <button
      type="button"
      class="toggle"
      aria-label={shown ? "Hide password" : "Show password"}
      aria-pressed={shown}
      onclick={() => (shown = !shown)}
    >
      <Icon name={shown ? "eye-off" : "eye"} />
    </button>
  </div>
</div>

<style>
  .wrap {
    position: relative;
  }
  .wrap .input {
    padding-right: 52px;
  }
  .toggle {
    position: absolute;
    right: 0;
    top: 2px;
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    border-radius: 10px;
  }
</style>
