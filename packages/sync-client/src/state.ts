import type {
  AppNotification,
  Collaborator,
  Folder,
  Workspace,
  WorkspaceMember,
  Comment,
  Filter,
  Label,
  PendingInvite,
  Project,
  ProjectMember,
  Reminder,
  Section,
  SyncResponse,
  SyncUser,
  Task,
} from '@bokydo/shared';

export interface SyncState {
  user: SyncUser | null;
  /** Server-authoritative and replaced whole on every sync. */
  collaborators: ReadonlyMap<string, Collaborator>;
  members: readonly ProjectMember[];
  invitations: readonly PendingInvite[];
  notifications: readonly AppNotification[];
  unreadNotifications: number;
  workspaces: readonly Workspace[];
  workspaceMembers: readonly WorkspaceMember[];
  folders: readonly Folder[];
  projects: ReadonlyMap<string, Project>;
  sections: ReadonlyMap<string, Section>;
  tasks: ReadonlyMap<string, Task>;
  labels: ReadonlyMap<string, Label>;
  filters: ReadonlyMap<string, Filter>;
  comments: ReadonlyMap<string, Comment>;
  /** The user's own reminders. */
  reminders: ReadonlyMap<string, Reminder>;
}

/** Mutable working copy used while applying a server response or replaying commands. */
export interface Draft {
  user: SyncUser | null;
  collaborators: ReadonlyMap<string, Collaborator>;
  members: ProjectMember[];
  invitations: readonly PendingInvite[];
  notifications: readonly AppNotification[];
  unreadNotifications: number;
  workspaces: readonly Workspace[];
  workspaceMembers: readonly WorkspaceMember[];
  folders: readonly Folder[];
  projects: Map<string, Project>;
  sections: Map<string, Section>;
  tasks: Map<string, Task>;
  labels: Map<string, Label>;
  filters: Map<string, Filter>;
  comments: Map<string, Comment>;
  reminders: Map<string, Reminder>;
}

export const emptyState = (): SyncState => ({
  user: null,
  collaborators: new Map(),
  members: [],
  invitations: [],
  notifications: [],
  unreadNotifications: 0,
  workspaces: [],
  workspaceMembers: [],
  folders: [],
  projects: new Map(),
  sections: new Map(),
  tasks: new Map(),
  labels: new Map(),
  filters: new Map(),
  comments: new Map(),
  reminders: new Map(),
});

export function draftOf(state: SyncState): Draft {
  return {
    user: state.user,
    collaborators: state.collaborators,
    members: [...state.members],
    invitations: state.invitations,
    notifications: state.notifications,
    unreadNotifications: state.unreadNotifications,
    workspaces: state.workspaces,
    workspaceMembers: state.workspaceMembers,
    folders: state.folders,
    projects: new Map(state.projects),
    sections: new Map(state.sections),
    tasks: new Map(state.tasks),
    labels: new Map(state.labels),
    filters: new Map(state.filters),
    comments: new Map(state.comments),
    reminders: new Map(state.reminders),
  };
}

/** Merge a server response into confirmed state. */
export function applyServerResponse(state: SyncState, res: SyncResponse): SyncState {
  const collaborators = new Map<string, Collaborator>();
  for (const c of res.collaborators) collaborators.set(c.id, c);

  if (res.fullSync) {
    const d = draftOf(emptyState());
    d.user = res.user;
    d.collaborators = collaborators;
    d.members = [...res.members];
    d.invitations = res.invitations;
    d.notifications = res.notifications;
    d.unreadNotifications = res.unreadNotifications;
    d.workspaces = res.workspaces;
    d.workspaceMembers = res.workspaceMembers;
    d.folders = res.folders;
    for (const p of res.projects) d.projects.set(p.id, p);
    for (const s of res.sections) d.sections.set(s.id, s);
    for (const t of res.tasks) d.tasks.set(t.id, t);
    for (const l of res.labels) d.labels.set(l.id, l);
    for (const f of res.filters) d.filters.set(f.id, f);
    for (const c of res.comments) d.comments.set(c.id, c);
    for (const r of res.reminders) d.reminders.set(r.id, r);
    for (const id of res.removed.projects) d.projects.delete(id);
    for (const id of res.removed.sections) d.sections.delete(id);
    for (const id of res.removed.tasks) d.tasks.delete(id);
    for (const id of res.removed.labels) d.labels.delete(id);
    for (const id of res.removed.filters) d.filters.delete(id);
    for (const id of res.removed.comments) d.comments.delete(id);
    for (const id of res.removed.reminders) d.reminders.delete(id);
    dropOrphans(d);
    return d;
  }

  let projects = state.projects as Map<string, Project>;
  let sections = state.sections as Map<string, Section>;
  let tasks = state.tasks as Map<string, Task>;
  let labels = state.labels as Map<string, Label>;
  let filters = state.filters as Map<string, Filter>;
  let comments = state.comments as Map<string, Comment>;
  let reminders = state.reminders as Map<string, Reminder>;

  let projectsCloned = false;
  let sectionsCloned = false;
  let tasksCloned = false;
  let labelsCloned = false;
  let filtersCloned = false;
  let commentsCloned = false;
  let remindersCloned = false;

  const wProjects = () =>
    projectsCloned ? projects : ((projectsCloned = true), (projects = new Map(projects)));
  const wSections = () =>
    sectionsCloned ? sections : ((sectionsCloned = true), (sections = new Map(sections)));
  const wTasks = () => (tasksCloned ? tasks : ((tasksCloned = true), (tasks = new Map(tasks))));
  const wLabels = () =>
    labelsCloned ? labels : ((labelsCloned = true), (labels = new Map(labels)));
  const wFilters = () =>
    filtersCloned ? filters : ((filtersCloned = true), (filters = new Map(filters)));
  const wComments = () =>
    commentsCloned ? comments : ((commentsCloned = true), (comments = new Map(comments)));
  const wReminders = () =>
    remindersCloned ? reminders : ((remindersCloned = true), (reminders = new Map(reminders)));

  if (res.projects.length > 0 || res.removed.projects.length > 0) {
    const m = wProjects();
    for (const p of res.projects) m.set(p.id, p);
    for (const id of res.removed.projects) m.delete(id);
  }
  if (res.sections.length > 0 || res.removed.sections.length > 0) {
    const m = wSections();
    for (const s of res.sections) m.set(s.id, s);
    for (const id of res.removed.sections) m.delete(id);
  }
  if (res.tasks.length > 0 || res.removed.tasks.length > 0) {
    const m = wTasks();
    for (const t of res.tasks) m.set(t.id, t);
    for (const id of res.removed.tasks) m.delete(id);
  }
  if (res.labels.length > 0 || res.removed.labels.length > 0) {
    const m = wLabels();
    for (const l of res.labels) m.set(l.id, l);
    for (const id of res.removed.labels) m.delete(id);
  }
  if (res.filters.length > 0 || res.removed.filters.length > 0) {
    const m = wFilters();
    for (const f of res.filters) m.set(f.id, f);
    for (const id of res.removed.filters) m.delete(id);
  }
  if (res.comments.length > 0 || res.removed.comments.length > 0) {
    const m = wComments();
    for (const c of res.comments) m.set(c.id, c);
    for (const id of res.removed.comments) m.delete(id);
  }
  if (res.reminders.length > 0 || res.removed.reminders.length > 0) {
    const m = wReminders();
    for (const r of res.reminders) m.set(r.id, r);
    for (const id of res.removed.reminders) m.delete(id);
  }

  let needsFullOrphanPass =
    res.removed.projects.length > 0 ||
    res.removed.sections.length > 0 ||
    res.removed.tasks.length > 0;

  if (!needsFullOrphanPass) {
    for (const s of res.sections) {
      if (!projects.has(s.projectId)) {
        needsFullOrphanPass = true;
        break;
      }
    }
  }
  if (!needsFullOrphanPass) {
    for (const t of res.tasks) {
      if (
        !projects.has(t.projectId) ||
        (t.sectionId && !sections.has(t.sectionId)) ||
        (t.parentId && !tasks.has(t.parentId))
      ) {
        needsFullOrphanPass = true;
        break;
      }
    }
  }

  if (needsFullOrphanPass) {
    const d: Draft = {
      user: res.user,
      collaborators,
      members: [...res.members],
      invitations: res.invitations,
      notifications: res.notifications,
      unreadNotifications: res.unreadNotifications,
      workspaces: res.workspaces,
      workspaceMembers: res.workspaceMembers,
      folders: res.folders,
      projects,
      sections: wSections(),
      tasks: wTasks(),
      labels,
      filters,
      comments: wComments(),
      reminders: wReminders(),
    };
    dropOrphans(d);
    return d;
  }

  for (const c of res.comments) {
    if (!projects.has(c.projectId) || (c.taskId && !tasks.has(c.taskId))) wComments().delete(c.id);
  }
  for (const r of res.reminders) {
    if (!tasks.has(r.taskId)) wReminders().delete(r.id);
  }

  return {
    user: res.user,
    collaborators,
    members: [...res.members],
    invitations: res.invitations,
    notifications: res.notifications,
    unreadNotifications: res.unreadNotifications,
    workspaces: res.workspaces,
    workspaceMembers: res.workspaceMembers,
    folders: res.folders,
    projects,
    sections,
    tasks,
    labels,
    filters,
    comments,
    reminders,
  };
}

/** `SyncState` with its maps flattened to entry arrays, so it can be stored as JSON or cloned. */
export interface SerializedState {
  user: SyncUser | null;
  collaborators: [string, Collaborator][];
  members: readonly ProjectMember[];
  invitations: readonly PendingInvite[];
  notifications: readonly AppNotification[];
  unreadNotifications: number;
  workspaces: readonly Workspace[];
  workspaceMembers: readonly WorkspaceMember[];
  folders: readonly Folder[];
  projects: [string, Project][];
  sections: [string, Section][];
  tasks: [string, Task][];
  labels: [string, Label][];
  filters: [string, Filter][];
  comments: [string, Comment][];
  reminders: [string, Reminder][];
}

export function serializeState(state: SyncState): SerializedState {
  return {
    user: state.user,
    collaborators: [...state.collaborators],
    members: state.members,
    invitations: state.invitations,
    notifications: state.notifications,
    unreadNotifications: state.unreadNotifications,
    workspaces: state.workspaces,
    workspaceMembers: state.workspaceMembers,
    folders: state.folders,
    projects: [...state.projects],
    sections: [...state.sections],
    tasks: [...state.tasks],
    labels: [...state.labels],
    filters: [...state.filters],
    comments: [...state.comments],
    reminders: [...state.reminders],
  };
}

export function deserializeState(data: SerializedState): SyncState {
  return {
    user: data.user,
    collaborators: new Map(data.collaborators),
    members: data.members,
    invitations: data.invitations,
    notifications: data.notifications,
    unreadNotifications: data.unreadNotifications,
    workspaces: data.workspaces,
    workspaceMembers: data.workspaceMembers,
    folders: data.folders,
    projects: new Map(data.projects),
    sections: new Map(data.sections),
    tasks: new Map(data.tasks),
    labels: new Map(data.labels),
    filters: new Map(data.filters),
    comments: new Map(data.comments),
    reminders: new Map(data.reminders),
  };
}

/** A project that disappeared takes its sections and tasks with it (the server sends only the project). */
export function dropOrphans(d: Draft): void {
  for (const [id, s] of d.sections) if (!d.projects.has(s.projectId)) d.sections.delete(id);
  for (const [id, t] of d.tasks) {
    if (!d.projects.has(t.projectId) || (t.sectionId && !d.sections.has(t.sectionId)))
      d.tasks.delete(id);
  }
  // Sub-tasks whose parent vanished (deleted elsewhere) go too.
  let removed = true;
  while (removed) {
    removed = false;
    for (const [id, t] of d.tasks) {
      if (t.parentId && !d.tasks.has(t.parentId)) {
        d.tasks.delete(id);
        removed = true;
      }
    }
  }
  // Comments go with their task or project.
  for (const [id, c] of d.comments)
    if (!d.projects.has(c.projectId) || (c.taskId && !d.tasks.has(c.taskId))) d.comments.delete(id);
  for (const [id, r] of d.reminders) if (!d.tasks.has(r.taskId)) d.reminders.delete(id);
}
