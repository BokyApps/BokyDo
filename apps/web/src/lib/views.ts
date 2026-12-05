import type { Project, Section, Task } from '@bokydo/shared';
import type { SyncState } from '@bokydo/sync-client';

export const byOrder = <T extends { childOrder: string }>(a: T, b: T) =>
  a.childOrder < b.childOrder ? -1 : a.childOrder > b.childOrder ? 1 : 0;
const bySectionOrder = (a: Section, b: Section) =>
  a.sectionOrder < b.sectionOrder ? -1 : a.sectionOrder > b.sectionOrder ? 1 : 0;

const siblingKey = (projectId: string, sectionId: string | null, parentId: string | null) =>
  `${projectId}\0${sectionId ?? ''}\0${parentId ?? ''}`;

interface SyncIndexes {
  liveTasks: Task[];
  tasksByProject: Map<string, Task[]>;
  childrenByParent: Map<string, Task[]>;
  subtaskProgressByParent: Map<string, { done: number; total: number }>;
  sectionsByProject: Map<string, Section[]>;
  openCountByProject: Map<string, number>;
  openCountByLabel: Map<string, number>;
  openSiblingsByGroup: Map<string, Task[]>;
  commentCountByTask: Map<string, number> | null;
}

const indexesByState = new WeakMap<SyncState, SyncIndexes>();
const EMPTY_TASKS: readonly Task[] = [];

function getIndexes(state: SyncState): SyncIndexes {
  let cached = indexesByState.get(state);
  if (cached) return cached;

  const live: Task[] = [];
  const tasksByProject = new Map<string, Task[]>();
  const childrenByParent = new Map<string, Task[]>();
  const subtaskProgressByParent = new Map<string, { done: number; total: number }>();
  const sectionsByProject = new Map<string, Section[]>();
  const openCountByProject = new Map<string, number>();
  const openCountByLabel = new Map<string, number>();
  const openSiblingsByGroup = new Map<string, Task[]>();

  for (const s of state.sections.values()) {
    if (s.isArchived) continue;
    let list = sectionsByProject.get(s.projectId);
    if (!list) sectionsByProject.set(s.projectId, (list = []));
    list.push(s);
  }
  for (const list of sectionsByProject.values()) list.sort(bySectionOrder);

  for (const t of state.tasks.values()) {
    let byProj = tasksByProject.get(t.projectId);
    if (!byProj) tasksByProject.set(t.projectId, (byProj = []));
    byProj.push(t);

    if (t.parentId) {
      let kids = childrenByParent.get(t.parentId);
      if (!kids) childrenByParent.set(t.parentId, (kids = []));
      kids.push(t);
    }

    if (!t.isCompleted) {
      const sk = siblingKey(t.projectId, t.sectionId, t.parentId);
      let sibs = openSiblingsByGroup.get(sk);
      if (!sibs) openSiblingsByGroup.set(sk, (sibs = []));
      sibs.push(t);
    }

    const p = state.projects.get(t.projectId);
    if (p && !p.isArchived) {
      live.push(t);
      if (!t.isCompleted) {
        openCountByProject.set(t.projectId, (openCountByProject.get(t.projectId) ?? 0) + 1);
        if (t.labels.length === 1) {
          const first = t.labels[0];
          if (first) {
            const ln = first.toLowerCase();
            openCountByLabel.set(ln, (openCountByLabel.get(ln) ?? 0) + 1);
          }
        } else if (t.labels.length > 1) {
          const seen = new Set<string>();
          for (const l of t.labels) {
            const ln = l.toLowerCase();
            if (seen.has(ln)) continue;
            seen.add(ln);
            openCountByLabel.set(ln, (openCountByLabel.get(ln) ?? 0) + 1);
          }
        }
      }
    }
  }

  for (const [parentId, kids] of childrenByParent) {
    kids.sort(byOrder);
    let done = 0;
    for (const k of kids) if (k.isCompleted) done++;
    subtaskProgressByParent.set(parentId, { done, total: kids.length });
  }
  for (const sibs of openSiblingsByGroup.values()) sibs.sort(byOrder);

  cached = {
    liveTasks: live,
    tasksByProject,
    childrenByParent,
    subtaskProgressByParent,
    sectionsByProject,
    openCountByProject,
    openCountByLabel,
    openSiblingsByGroup,
    commentCountByTask: null,
  };
  indexesByState.set(state, cached);
  return cached;
}

export function commentCountOf(state: SyncState, taskId: string): number {
  const idx = getIndexes(state);
  if (!idx.commentCountByTask) {
    const counts = new Map<string, number>();
    for (const c of state.comments.values()) {
      if (c.taskId) counts.set(c.taskId, (counts.get(c.taskId) ?? 0) + 1);
    }
    idx.commentCountByTask = counts;
  }
  return idx.commentCountByTask.get(taskId) ?? 0;
}

export function openProjectCount(state: SyncState, projectId: string): number {
  return getIndexes(state).openCountByProject.get(projectId) ?? 0;
}

export function openLabelCount(state: SyncState, name: string): number {
  return getIndexes(state).openCountByLabel.get(name.toLowerCase()) ?? 0;
}

export function openSiblingsOf(state: SyncState, task: Task): readonly Task[] {
  return (
    getIndexes(state).openSiblingsByGroup.get(
      siblingKey(task.projectId, task.sectionId, task.parentId),
    ) ?? EMPTY_TASKS
  );
}

export interface ProjectNode {
  project: Project;
  children: ProjectNode[];
}

/** Non-inbox projects as a tree, ordered. */
export function projectTree(state: SyncState, archived = false): ProjectNode[] {
  const all = [...state.projects.values()]
    .filter((p) => !p.isInbox && p.isArchived === archived)
    .sort(byOrder);
  const ids = new Set(all.map((p) => p.id));
  const build = (parentId: string | null): ProjectNode[] =>
    all
      .filter((p) =>
        parentId === null ? !p.parentId || !ids.has(p.parentId) : p.parentId === parentId,
      )
      .map((project) => ({ project, children: build(project.id) }));
  return build(null);
}

export function flattenTree(
  nodes: ProjectNode[],
  depth = 0,
): { project: Project; depth: number }[] {
  return nodes.flatMap((n) => [
    { project: n.project, depth },
    ...flattenTree(n.children, depth + 1),
  ]);
}

/** Tasks the user can act on: live project, not archived. */
export function liveTasks(state: SyncState): Task[] {
  return getIndexes(state).liveTasks.slice();
}

export const isOpen = (t: Task) => !t.isCompleted;

export function sectionsOf(state: SyncState, projectId: string): Section[] {
  return (getIndexes(state).sectionsByProject.get(projectId) ?? []).slice();
}

export function childrenOf(state: SyncState, parentId: string): Task[] {
  return (getIndexes(state).childrenByParent.get(parentId) ?? []).slice();
}

export function subtaskProgress(
  state: SyncState,
  taskId: string,
): { done: number; total: number } | null {
  return getIndexes(state).subtaskProgressByParent.get(taskId) ?? null;
}

/** Top-level open tasks of a project, grouped by section (null = no section). */
export function projectTasks(
  state: SyncState,
  projectId: string,
  showCompleted = false,
): Map<string | null, Task[]> {
  const idx = getIndexes(state);
  const groups = new Map<string | null, Task[]>([[null, []]]);
  for (const s of idx.sectionsByProject.get(projectId) ?? []) groups.set(s.id, []);
  for (const t of idx.tasksByProject.get(projectId) ?? EMPTY_TASKS) {
    if (t.parentId || (!showCompleted && t.isCompleted)) continue;
    const key = t.sectionId && groups.has(t.sectionId) ? t.sectionId : null;
    groups.get(key)?.push(t);
  }
  for (const list of groups.values()) list.sort(byOrder);
  return groups;
}

export type SortMode = 'manual' | 'date' | 'priority' | 'name';
export type GroupMode = 'none' | 'project' | 'priority' | 'date' | 'label';

export function sortTasks(
  tasks: Task[],
  mode: SortMode,
  projectOrder?: Map<string, number>,
): Task[] {
  const due = (t: Task) => (t.due ? `${t.due.date} ${t.due.time ?? '99:99'}` : '9999');
  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const cmp: Record<SortMode, (a: Task, b: Task) => number> = {
    manual: (a, b) =>
      (projectOrder
        ? (projectOrder.get(a.projectId) ?? 0) - (projectOrder.get(b.projectId) ?? 0)
        : 0) || byOrder(a, b),
    date: (a, b) => cmpStr(due(a), due(b)) || a.priority - b.priority,
    priority: (a, b) => a.priority - b.priority || cmpStr(due(a), due(b)),
    name: (a, b) => a.content.localeCompare(b.content),
  };
  return [...tasks].sort(cmp[mode]);
}

export function projectOrderIndex(state: SyncState): Map<string, number> {
  const ordered = [
    state.user?.inboxProjectId,
    ...flattenTree(projectTree(state)).map((x) => x.project.id),
  ];
  return new Map(ordered.filter((x): x is string => Boolean(x)).map((id, i) => [id, i]));
}

/** Today view: overdue and due today (top-level and sub-tasks alike, as in Todoist). */
export function todayTasks(state: SyncState, today: string) {
  const open = getIndexes(state).liveTasks.filter(isOpen);
  return {
    overdue: open.filter((t) => t.due && t.due.date < today),
    today: open.filter((t) => t.due?.date === today),
  };
}

export function tasksDueBetween(state: SyncState, from: string, to: string): Task[] {
  return getIndexes(state).liveTasks.filter(
    (t) => isOpen(t) && t.due && t.due.date >= from && t.due.date <= to,
  );
}

export function labelTasks(state: SyncState, name: string): Task[] {
  const n = name.toLowerCase();
  return getIndexes(state).liveTasks.filter(
    (t) => isOpen(t) && t.labels.some((l) => l.toLowerCase() === n),
  );
}

/** Every label name in use (personal labels plus names on shared tasks). */
export function allLabelNames(state: SyncState): string[] {
  const names = new Map<string, string>();
  for (const l of state.labels.values()) names.set(l.name.toLowerCase(), l.name);
  for (const t of state.tasks.values())
    for (const l of t.labels) if (!names.has(l.toLowerCase())) names.set(l.toLowerCase(), l);
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export function groupTasks(
  tasks: Task[],
  mode: GroupMode,
  state: SyncState,
  today: string,
): { key: string; title: string; tasks: Task[] }[] {
  if (mode === 'none') return [{ key: 'all', title: '', tasks }];
  const groups = new Map<string, { title: string; tasks: Task[] }>();
  const add = (key: string, title: string, t: Task) => {
    const g = groups.get(key) ?? { title, tasks: [] };
    g.tasks.push(t);
    groups.set(key, g);
  };
  for (const t of tasks) {
    if (mode === 'project') add(t.projectId, state.projects.get(t.projectId)?.name ?? 'Project', t);
    else if (mode === 'priority')
      add(`p${t.priority}`, t.priority === 4 ? 'No priority' : `Priority ${t.priority}`, t);
    else if (mode === 'date') {
      // One "Overdue" group ('!' sorts before dates, '~' after).
      if (!t.due) add('~', 'No date', t);
      else if (t.due.date < today) add('!overdue', 'Overdue', t);
      else add(t.due.date, t.due.date, t);
    } else if (mode === 'label') {
      if (t.labels.length === 0) add('~', 'No label', t);
      for (const l of t.labels) add(l.toLowerCase(), `@${l}`, t);
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, g]) => ({ key, ...g }));
}
