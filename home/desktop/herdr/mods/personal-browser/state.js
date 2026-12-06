export function reconcileTaskSelection({ allTasks, prevKnown, selectedTaskId, selectedPage, urlFocused }) {
  const knownTaskIds = new Set(allTasks.map((t) => t.task));
  if (urlFocused) {
    return { knownTaskIds, selectedTaskId, selectedPage, switched: false };
  }

  const candidates = allTasks.filter((t) => t.state !== "finished");
  const curBefore = allTasks.find((t) => t.task === selectedTaskId) || null;
  const newlyActive = prevKnown
    ? candidates.find((t) => !prevKnown.has(t.task) && t.state === "active" && !t.assistance)
    : null;

  let nextId = selectedTaskId;
  let nextPage = selectedPage;
  let switched = false;

  if (newlyActive && !curBefore?.assistance) {
    nextId = newlyActive.task;
    const pageNames = Object.keys(newlyActive.pages || {});
    nextPage = pageNames.includes("main") ? "main" : (pageNames[0] || "main");
    switched = nextId !== selectedTaskId;
  } else if (!curBefore || curBefore.state === "finished") {
    const preferred =
      candidates.find((t) => t.state === "active" && !t.assistance) ||
      candidates.find((t) => t.state === "active") ||
      candidates[0] ||
      null;
    nextId = preferred?.task ?? null;
    const pageNames = Object.keys(preferred?.pages || {});
    nextPage = pageNames.includes("main") ? "main" : (pageNames[0] || "main");
    switched = nextId !== selectedTaskId;
  }

  const cur = allTasks.find((t) => t.task === nextId) || null;
  if (cur && !cur.pages?.[nextPage]) {
    const pageNames = Object.keys(cur.pages || {});
    if (pageNames.length) nextPage = pageNames[0];
  }

  return { knownTaskIds, selectedTaskId: nextId, selectedPage: nextPage, switched };
}

export function resolveSubmitTarget({ tasks, pinnedTarget, selectedTaskId, selectedPage, forceNew = false }) {
  if (forceNew) {
    return { mode: "start", profile: "development" };
  }
  const targetTaskId = pinnedTarget !== undefined ? pinnedTarget?.task : selectedTaskId;
  const targetPage = pinnedTarget !== undefined ? pinnedTarget?.page : selectedPage;
  if (!targetTaskId) {
    return { mode: "start", profile: "development" };
  }
  const task = tasks.find((t) => t.task === targetTaskId) || null;
  if (task && task.state === "active" && !task.assistance && task.pages?.[targetPage]) {
    return { mode: "navigate", task: task.task, page: targetPage };
  }
  return { mode: "start", profile: "development" };
}

export function resolvePopOutAction({ task, page }) {
  if (!task || task.state === "finished") {
    return { kind: "toggle", profile: "accounts" };
  }
  if (task.assistance || task.state === "assisting") {
    return {
      kind: "blocked",
      reason: "Browser assistance is active; finish or cancel assistance explicitly first.",
    };
  }
  const pageNames = Object.keys(task.pages || {});
  const resolvedPage = page && task.pages?.[page] ? page : (pageNames.includes("main") ? "main" : (pageNames[0] || "main"));
  return {
    kind: "show",
    task: task.task,
    page: resolvedPage,
  };
}
