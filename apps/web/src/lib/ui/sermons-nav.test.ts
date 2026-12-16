import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/state", () => ({ page: { url: new URL("http://x/"), params: {} } }));

import { session } from "$lib/auth/session.svelte";
import SideNav from "./SideNav.svelte";
import TabBar from "./TabBar.svelte";

function me(libraries: Record<string, unknown>[]) {
  return {
    id: "u1",
    username: "levi",
    displayName: "Levi",
    isAdmin: false,
    libraries,
    preferences: {},
  } as never;
}

beforeEach(() => {
  session.status = "signed-in";
});
afterEach(cleanup);

describe.each([
  ["SideNav", SideNav],
  ["TabBar", TabBar],
])("%s Sermons entry", (_name, Comp) => {
  it("is hidden without access to a sermons library", () => {
    session.me = me([
      { id: "b1", kind: "book", bookLayout: "folders" },
      { id: "b2", kind: "book" },
    ]);
    render(Comp);
    expect(screen.queryByRole("link", { name: /Sermons/ })).toBeNull();
    expect(screen.getByRole("link", { name: /Books/ })).toBeInTheDocument();
  });

  it("shows for a granted (not owned) sermons library", () => {
    session.me = me([{ id: "b3", kind: "sermon", bookLayout: "folders", owned: false }]);
    render(Comp);
    expect(screen.getByRole("link", { name: /Sermons/ })).toHaveAttribute("href", "/sermons");
  });
});
