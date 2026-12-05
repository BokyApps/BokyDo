import { addDays, zonedInstant, type LocalNow } from '@bokydo/nlp';
import { globMatch, globMatcher, hasWildcard } from './glob.js';
import type { FilterNode, FilterQuery, Term } from './parse.js';

/**
 * Name-based terms resolved to IDs against the projects and sections the user can see. Both the
 * in-memory evaluator and the server's SQL compiler run on this resolved tree, so `#Work` can
 * only ever mean projects already in the caller's visible set.
 */
export type ResolvedTerm =
  | Exclude<
      Term,
      | { t: 'project' }
      | { t: 'section' }
      | { t: 'shared' }
      | { t: 'workspace' }
      | { t: 'assignedToName' }
      | { t: 'assignedByName' }
    >
  | { t: 'assigneeIds'; ids: ReadonlySet<string> }
  | { t: 'assignerIds'; ids: ReadonlySet<string> }
  | { t: 'projectIds'; ids: ReadonlySet<string> }
  | { t: 'sectionIds'; ids: ReadonlySet<string> }
  | { t: 'anySection' };

export type ResolvedNode =
  | { op: 'and' | 'or'; left: ResolvedNode; right: ResolvedNode }
  | { op: 'not'; child: ResolvedNode }
  | { op: 'term'; term: ResolvedTerm };

export interface ResolvedQuery {
  text: string;
  node: ResolvedNode;
}

export interface Catalog {
  projects: readonly {
    id: string;
    name: string;
    parentId: string | null;
    workspaceId?: string | null;
  }[];
  sections: readonly { id: string; name: string; projectId: string }[];
  /** People the user shares projects with (for `assigned to: name`). */
  users?: readonly { id: string; username: string }[];
  /** Projects with more than one member (for `shared`). */
  sharedProjectIds?: ReadonlySet<string>;
  /** Teams the user belongs to (for `workspace:`). */
  workspaces?: readonly { id: string; name: string }[];
}

/** What `workspace:` calls projects outside any team. */
export const PERSONAL_WORKSPACE = 'My Projects';

export interface Resolution {
  queries: ResolvedQuery[];
  /** Names that matched nothing ("No project named Wrok"): shown, but not an error. */
  warnings: string[];
}

export function resolveFilter(queries: readonly FilterQuery[], catalog: Catalog): Resolution {
  const warnings = new Set<string>();
  let children: Map<string, string[]> | null = null;
  const getChildren = () => {
    if (children) return children;
    children = new Map();
    for (const p of catalog.projects) {
      if (!p.parentId) continue;
      const list = children.get(p.parentId);
      if (list) list.push(p.id);
      else children.set(p.parentId, [p.id]);
    }
    return children;
  };
  const withDescendants = (ids: Set<string>) => {
    const childMap = getChildren();
    const queue = [...ids];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      for (const child of childMap.get(id) ?? []) {
        if (ids.has(child)) continue;
        ids.add(child);
        queue.push(child);
      }
    }
    return ids;
  };

  const resolveTerm = (term: Term): ResolvedTerm => {
    if (term.t === 'project') {
      const matches = globMatcher(term.pattern);
      const ids = new Set(catalog.projects.filter((p) => matches(p.name)).map((p) => p.id));
      if (ids.size === 0 && !hasWildcard(term.pattern))
        warnings.add(`No project named “${term.pattern}”`);
      return { t: 'projectIds', ids: term.sub ? withDescendants(ids) : ids };
    }
    if (term.t === 'section') {
      if (term.pattern === '*') return { t: 'anySection' };
      const matches = globMatcher(term.pattern);
      const ids = new Set(catalog.sections.filter((s) => matches(s.name)).map((s) => s.id));
      if (ids.size === 0 && !hasWildcard(term.pattern))
        warnings.add(`No section named “${term.pattern}”`);
      return { t: 'sectionIds', ids };
    }
    if (term.t === 'shared')
      return { t: 'projectIds', ids: new Set(catalog.sharedProjectIds ?? []) };
    if (term.t === 'workspace') {
      const matches = globMatcher(term.pattern);
      const teams = new Set(
        (catalog.workspaces ?? []).filter((w) => matches(w.name)).map((w) => w.id),
      );
      const personal = globMatch(term.pattern, PERSONAL_WORKSPACE);
      if (teams.size === 0 && !personal && !hasWildcard(term.pattern))
        warnings.add(`No team named “${term.pattern}”`);
      // Only teams you belong to: a project shared from another team isn't found by its name.
      return {
        t: 'projectIds',
        ids: new Set(
          catalog.projects
            .filter((p) => (p.workspaceId ? teams.has(p.workspaceId) : personal))
            .map((p) => p.id),
        ),
      };
    }
    if (term.t === 'assignedToName' || term.t === 'assignedByName') {
      const matches = globMatcher(term.pattern);
      const ids = new Set(
        (catalog.users ?? []).filter((u) => matches(u.username)).map((u) => u.id),
      );
      if (ids.size === 0 && !hasWildcard(term.pattern))
        warnings.add(`Nobody named “${term.pattern}” shares a project with you`);
      return { t: term.t === 'assignedToName' ? 'assigneeIds' : 'assignerIds', ids };
    }
    return term;
  };
  const resolve = (node: FilterNode): ResolvedNode => {
    if (node.op === 'term') return { op: 'term', term: resolveTerm(node.term) };
    if (node.op === 'not') return { op: 'not', child: resolve(node.child) };
    return { op: node.op, left: resolve(node.left), right: resolve(node.right) };
  };
  return {
    queries: queries.map((q) => ({ text: q.text, node: resolve(q.node) })),
    warnings: [...warnings],
  };
}

/** The fields a filter reads (a subset of the wire `Task`). */
export interface FilterTask {
  projectId: string;
  sectionId: string | null;
  parentId: string | null;
  content: string;
  priority: number;
  due: { date: string; time: string | null; recurrence: unknown } | null;
  deadline: string | null;
  labels: readonly string[];
  assigneeId: string | null;
  assignedById: string | null;
  /** ISO timestamp. */
  createdAt: string;
}

export interface EvalContext {
  /** The user's local date and time. */
  now: LocalNow;
  userId: string;
  /** For `created:` terms: which calendar day a creation timestamp falls on. */
  timeZone: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    if (formatters.size >= 256) formatters.clear();
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function localDate(iso: string, timeZone: string): string {
  return getDateFormatter(timeZone).format(new Date(iso));
}

function localDateMs(ms: number, timeZone: string): string {
  return getDateFormatter(timeZone).format(new Date(ms));
}

const inRange = (d: string | null, from: string | null, to: string | null) =>
  d !== null && (from === null || d >= from) && (to === null || d <= to);

/** Compile once, run per task. Glob results are cached per label name. */
export function matcher(node: ResolvedNode, ctx: EvalContext): (task: FilterTask) => boolean {
  const labelCache = new Map<string, Map<string, boolean>>();
  const compileLabel = (pattern: string) => {
    let cache = labelCache.get(pattern);
    if (!cache) labelCache.set(pattern, (cache = new Map()));
    const match = globMatcher(pattern);
    return (label: string) => {
      const key = label.toLowerCase();
      let hit = cache.get(key);
      if (hit === undefined) cache.set(key, (hit = match(label)));
      return hit;
    };
  };
  const today = ctx.now.date;
  const nowTime = ctx.now.time;
  const timeZone = ctx.timeZone;
  const userId = ctx.userId;

  let lastTask: FilterTask | null = null;
  let lastCreatedMs = NaN;
  const createdMsOf = (task: FilterTask): number => {
    if (task !== lastTask) {
      lastTask = task;
      lastCreatedMs = Date.parse(task.createdAt);
    }
    return lastCreatedMs;
  };

  const compileTerm = (x: ResolvedTerm): ((task: FilterTask) => boolean) => {
    switch (x.t) {
      case 'all':
        return () => true;
      case 'date': {
        const { from, to, field } = x;
        if (field === 'due') return (task) => inRange(task.due?.date ?? null, from, to);
        if (field === 'deadline') return (task) => inRange(task.deadline, from, to);
        if (from !== null && to !== null && from > to) return () => false;
        let useFast: boolean;
        let startMs = -Infinity;
        let endMs = Infinity;
        try {
          startMs = from !== null ? zonedInstant(from, '00:00', timeZone) : -Infinity;
          endMs = to !== null ? zonedInstant(addDays(to, 1), '00:00', timeZone) : Infinity;
          const startOk =
            from === null ||
            (Number.isFinite(startMs) &&
              startMs >= 0 &&
              localDateMs(startMs, timeZone) === from &&
              localDateMs(startMs - 1, timeZone) < from &&
              localDateMs(startMs + 10_800_000, timeZone) >= from);
          const endOk =
            to === null ||
            (Number.isFinite(endMs) &&
              endMs >= 86_400_000 &&
              localDateMs(endMs - 1, timeZone) <= to &&
              localDateMs(endMs, timeZone) > to &&
              localDateMs(endMs + 10_800_000, timeZone) > to);
          useFast = startOk && endOk;
        } catch {
          useFast = false;
        }
        if (useFast) {
          return (task) => {
            const ms = createdMsOf(task);
            if (!Number.isFinite(ms) || ms < 0) {
              return inRange(localDate(task.createdAt, timeZone), from, to);
            }
            return ms >= startMs && ms < endMs;
          };
        }
        return (task) => inRange(localDate(task.createdAt, timeZone), from, to);
      }
      case 'overdue':
        return (task) =>
          task.due !== null &&
          (task.due.date < today ||
            (task.due.date === today && task.due.time !== null && task.due.time < nowTime));
      case 'noDate':
        return (task) => task.due === null;
      case 'noTime':
        return (task) => task.due !== null && task.due.time === null;
      case 'recurring':
        return (task) =>
          task.due !== null && task.due.recurrence !== null && task.due.recurrence !== undefined;
      case 'noDeadline':
        return (task) => task.deadline === null;
      case 'priority': {
        const p = x.p;
        return (task) => task.priority === p;
      }
      case 'projectIds': {
        const ids = x.ids;
        return (task) => ids.has(task.projectId);
      }
      case 'sectionIds': {
        const ids = x.ids;
        return (task) => task.sectionId !== null && ids.has(task.sectionId);
      }
      case 'anySection':
        return (task) => task.sectionId !== null;
      case 'label': {
        const matchLabel = compileLabel(x.pattern);
        return (task) => {
          for (const label of task.labels) if (matchLabel(label)) return true;
          return false;
        };
      }
      case 'noLabels':
        return (task) => task.labels.length === 0;
      case 'assignedTo':
        if (x.who === 'nobody') return (task) => task.assigneeId === null;
        if (x.who === 'anyone') return (task) => task.assigneeId !== null;
        if (x.who === 'me') return (task) => task.assigneeId === userId;
        return (task) => task.assigneeId !== null && task.assigneeId !== userId;
      case 'assignedBy':
        if (x.who === 'me') return (task) => task.assignedById === userId;
        return (task) => task.assignedById !== null && task.assignedById !== userId;
      case 'assigneeIds': {
        const ids = x.ids;
        return (task) => task.assigneeId !== null && ids.has(task.assigneeId);
      }
      case 'assignerIds': {
        const ids = x.ids;
        return (task) => task.assignedById !== null && ids.has(task.assignedById);
      }
      case 'search': {
        const needle = x.text.toLowerCase();
        return (task) => task.content.toLowerCase().includes(needle);
      }
      case 'subtask':
        return (task) => task.parentId !== null;
    }
  };

  const compile = (n: ResolvedNode): ((task: FilterTask) => boolean) => {
    switch (n.op) {
      case 'term':
        return compileTerm(n.term);
      case 'not': {
        const child = compile(n.child);
        return (task) => !child(task);
      }
      case 'and': {
        const left = compile(n.left);
        const right = compile(n.right);
        return (task) => left(task) && right(task);
      }
      case 'or': {
        const left = compile(n.left);
        const right = compile(n.right);
        return (task) => left(task) || right(task);
      }
    }
  };
  return compile(node);
}
