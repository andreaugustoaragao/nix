import test from "node:test";
import assert from "node:assert/strict";
import { reconcileTaskSelection, resolvePopOutAction, resolveSubmitTarget } from "./state.js";

test("starting an accounts task while editing a development URL keeps selection pinned and never redirects accounts", () => {
  const devTask = {
    task: "dev-1",
    profile: "development",
    state: "active",
    pages: { main: "PAGE_DEV" },
    assistance: null,
  };
  const accountsTask = {
    task: "acct-1",
    profile: "accounts",
    state: "active",
    pages: { main: "PAGE_ACCT" },
    assistance: null,
  };

  const pinnedTarget = { task: devTask.task, page: "main" };

  // Poll arrives while urlInput is focused: accounts task started concurrently.
  const whileFocused = reconcileTaskSelection({
    allTasks: [devTask, accountsTask],
    prevKnown: new Set([devTask.task]),
    selectedTaskId: devTask.task,
    selectedPage: "main",
    urlFocused: true,
  });

  assert.equal(whileFocused.selectedTaskId, devTask.task);
  assert.equal(whileFocused.selectedPage, "main");
  assert.equal(whileFocused.switched, false);

  // Even if selection had somehow moved, submit uses pinnedTarget and never targets acct-1.
  const submitTarget = resolveSubmitTarget({
    tasks: [devTask, accountsTask],
    pinnedTarget,
    selectedTaskId: accountsTask.task,
    selectedPage: "main",
  });
  assert.deepEqual(submitTarget, { mode: "navigate", task: devTask.task, page: "main" });
  assert.notEqual(submitTarget.task, accountsTask.task);
});

test("if pinned development task became unavailable while editing, submit starts development rather than hijacking accounts", () => {
  const finishedDev = {
    task: "dev-1",
    profile: "development",
    state: "finished",
    pages: { main: "PAGE_DEV" },
    assistance: null,
  };
  const accountsTask = {
    task: "acct-1",
    profile: "accounts",
    state: "active",
    pages: { main: "PAGE_ACCT" },
    assistance: null,
  };

  const submitTarget = resolveSubmitTarget({
    tasks: [finishedDev, accountsTask],
    pinnedTarget: { task: finishedDev.task, page: "main" },
    selectedTaskId: accountsTask.task,
    selectedPage: "main",
  });
  assert.deepEqual(submitTarget, { mode: "start", profile: "development" });
});

test("unfocused poll auto-selects newly started active task", () => {
  const devTask = {
    task: "dev-1",
    profile: "development",
    state: "kept",
    pages: { main: "PAGE_DEV" },
    assistance: null,
  };
  const newTask = {
    task: "dev-2",
    profile: "development",
    state: "active",
    pages: { main: "PAGE_DEV2" },
    assistance: null,
  };

  const next = reconcileTaskSelection({
    allTasks: [devTask, newTask],
    prevKnown: new Set([devTask.task]),
    selectedTaskId: devTask.task,
    selectedPage: "main",
    urlFocused: false,
  });
  assert.equal(next.selectedTaskId, newTask.task);
  assert.equal(next.switched, true);
});

test("resolvePopOutAction blocks during assistance instead of cancelling it, uses show when active, and toggles otherwise", () => {
  assert.deepEqual(resolvePopOutAction({ task: null, page: "main" }), {
    kind: "toggle",
    profile: "accounts",
  });
  assert.deepEqual(
    resolvePopOutAction({
      task: { task: "acct-1", state: "assisting", pages: { login: "P1" }, assistance: { prompt: "Sign in" } },
      page: "main",
    }),
    {
      kind: "blocked",
      reason: "Browser assistance is active; finish or cancel assistance explicitly first.",
    },
  );
  assert.deepEqual(
    resolvePopOutAction({
      task: { task: "acct-2", state: "active", pages: { main: "P1", oauth: "P2" }, assistance: null },
      page: "oauth",
    }),
    { kind: "show", task: "acct-2", page: "oauth" },
  );
});
