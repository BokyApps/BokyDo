import {
  DEFAULT_PREFERENCES,
  type Command,
  type CommandResult,
  type SyncRequest,
  type SyncResponse,
  type Task,
} from '@bokydo/shared';
import { describe, expect, it, vi } from 'vitest';
import { applyServerResponse, emptyState } from './state.js';
import { SyncStore, type SyncSnapshot } from './store.js';

const USER = {
  id: 'u1',
  username: 'alice',
  isAdmin: false,
  inboxProjectId: 'inbox',
  preferences: DEFAULT_PREFERENCES,
  timeZone: 'UTC',
};
const INBOX = {
  id: 'inbox',
  name: 'Inbox',
  color: 'charcoal' as const,
  parentId: null,
  childOrder: 'a0',
  viewStyle: 'list' as const,
  isInbox: true,
  isArchived: false,
  isFavorite: false,
  role: 'owner' as const,
  workspaceId: null,
  folderId: null,
  visibility: 'restricted' as const,
  updatedAt: '',
};
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const addTask = (id: string, content: string): Command => ({
  type: 'task_add',
  uuid: uuid(),
  args: { id, content },
});

function response(partial: Partial<SyncResponse> = {}): SyncResponse {
  return {
    cursor: '1',
    fullSync: false,
    user: USER,
    projects: [],
    sections: [],
    tasks: [],
    labels: [],
    filters: [],
    comments: [],
    removed: {
      projects: [],
      sections: [],
      tasks: [],
      labels: [],
      filters: [],
      comments: [],
      reminders: [],
    },
    collaborators: [],
    members: [],
    invitations: [],
    notifications: [],
    unreadNotifications: 0,
    workspaces: [],
    workspaceMembers: [],
    folders: [],
    reminders: [],
    results: {},
    ...partial,
  };
}

function serverTask(id: string, content: string): Task {
  return {
    id,
    projectId: 'inbox',
    sectionId: null,
    parentId: null,
    content,
    description: '',
    priority: 4,
    due: null,
    deadline: null,
    durationMinutes: null,
    labels: [],
    assigneeId: null,
    assignedById: null,
    childOrder: 'a0',
    isCompleted: false,
    completedAt: null,
    createdById: 'u1',
    createdAt: '',
    updatedAt: '',
  };
}

/** A transport whose responses the test resolves by hand. */
function manualTransport() {
  const calls: {
    request: SyncRequest;
    resolve: (r: SyncResponse) => void;
    reject: (e: unknown) => void;
  }[] = [];
  return {
    calls,
    transport: {
      sync: (request: SyncRequest) =>
        new Promise<SyncResponse>((resolve, reject) => calls.push({ request, resolve, reject })),
    },
  };
}

async function ready() {
  const t = manualTransport();
  const timers: (() => void)[] = [];
  const rejected: [Command, CommandResult][] = [];
  const store = new SyncStore(t.transport, {
    onRejected: (c, r) => rejected.push([c, r]),
    setTimer: (fn) => timers.push(fn),
  });
  const first = store.pull();
  t.calls[0]!.resolve(response({ fullSync: true, projects: [INBOX] }));
  await first;
  return { store, ...t, timers, rejected };
}

describe('SyncStore', () => {
  it('shows a new task immediately, before the server answers', async () => {
    const { store, calls } = await ready();
    store.enqueue(addTask('t1', 'Buy milk'));
    expect(store.state.tasks.get('t1')).toMatchObject({ content: 'Buy milk', projectId: 'inbox' });
    expect(store.pendingCount).toBe(1);
    const call = calls.at(-1)!;
    call.resolve(
      response({
        tasks: [serverTask('t1', 'Buy milk')],
        results: { [(call.request.commands![0] as Command).uuid]: { ok: true } },
      }),
    );
    await store.whenIdle();
    expect(store.pendingCount).toBe(0);
  });

  it('rolls back a rejected command and reports it', async () => {
    const { store, calls, rejected } = await ready();
    const command = addTask('t1', 'Nope');
    store.enqueue(command);
    expect(store.state.tasks.has('t1')).toBe(true);
    calls
      .at(-1)!
      .resolve(response({ results: { [command.uuid]: { ok: false, error: 'forbidden' } } }));
    await store.whenIdle();
    expect(store.state.tasks.has('t1')).toBe(false);
    expect(rejected).toEqual([[command, { ok: false, error: 'forbidden' }]]);
  });

  it('rebases commands queued while a batch is in flight', async () => {
    const { store, calls } = await ready();
    const first = addTask('t1', 'first');
    store.enqueue(first);
    const second = addTask('t2', 'second');
    store.enqueue(second); // queued behind the in-flight batch
    calls
      .at(-1)!
      .resolve(
        response({ tasks: [serverTask('t1', 'first')], results: { [first.uuid]: { ok: true } } }),
      );
    await new Promise((r) => setTimeout(r, 0));
    expect(store.state.tasks.has('t1')).toBe(true);
    expect(store.state.tasks.get('t2')).toMatchObject({ content: 'second' });
    expect(calls.at(-1)!.request.commands).toEqual([second]);
  });

  it('keeps commands through network failures and retries with the same UUIDs', async () => {
    const { store, calls, timers } = await ready();
    const command = addTask('t1', 'offline');
    store.enqueue(command);
    calls.at(-1)!.reject(new Error('network down'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.state.tasks.has('t1')).toBe(true);
    expect(store.pendingCount).toBe(1);
    timers.shift()!();
    expect(calls.at(-1)!.request.commands).toEqual([command]);
  });

  it('merges remote changes and drops everything under a removed project', async () => {
    const { store, calls } = await ready();
    const shared = { ...INBOX, id: 'p2', name: 'Shared', isInbox: false, role: 'editor' as const };
    let pull = store.pull();
    calls.at(-1)!.resolve(
      response({
        projects: [shared],
        tasks: [{ ...serverTask('t9', 'theirs'), projectId: 'p2' }],
      }),
    );
    await pull;
    expect(store.state.tasks.has('t9')).toBe(true);
    pull = store.pull();
    calls.at(-1)!.resolve(
      response({
        removed: {
          projects: ['p2'],
          sections: [],
          tasks: [],
          labels: [],
          filters: [],
          comments: [],
          reminders: [],
        },
      }),
    );
    await pull;
    expect(store.state.projects.has('p2')).toBe(false);
    expect(store.state.tasks.has('t9')).toBe(false);
  });

  it('applies cascades optimistically', async () => {
    const { store } = await ready();
    store.enqueue(addTask('parent', 'p'));
    store.enqueue({
      type: 'task_add',
      uuid: uuid(),
      args: { id: 'child', parentId: 'parent', content: 'c' },
    });
    store.enqueue({ type: 'task_complete', uuid: uuid(), args: { id: 'parent' } });
    expect(store.state.tasks.get('child')!.isCompleted).toBe(true);
    store.enqueue({ type: 'task_delete', uuid: uuid(), args: { id: 'parent' } });
    expect(store.state.tasks.has('child')).toBe(false);
  });

  it('rolls recurring tasks forward instead of completing them', async () => {
    const { store } = await ready();
    store.enqueue({
      type: 'task_add',
      uuid: uuid(),
      args: {
        id: 'daily',
        content: 'Stretch',
        due: {
          date: '2000-01-01',
          time: null,
          timezone: null,
          string: 'every day',
          recurrence: { rrule: 'FREQ=DAILY', anchor: 'scheduled' },
        },
      },
    });
    store.enqueue({
      type: 'task_add',
      uuid: uuid(),
      args: { id: 'step', parentId: 'daily', content: 'Warm up' },
    });
    store.enqueue({ type: 'task_complete', uuid: uuid(), args: { id: 'step' } });
    store.enqueue({ type: 'task_complete', uuid: uuid(), args: { id: 'daily' } });
    const daily = store.state.tasks.get('daily')!;
    expect(daily.isCompleted).toBe(false);
    expect(daily.due!.date > '2000-01-01').toBe(true);
    expect(daily.due!.string).toBe('every day');
    expect(store.state.tasks.get('step')!.isCompleted).toBe(false);
  });

  it('notifies subscribers', async () => {
    const { store, calls } = await ready();
    const listener = vi.fn();
    store.subscribe(listener);
    store.enqueue(addTask('t1', 'x'));
    expect(listener).toHaveBeenCalled();
    calls.at(-1)!.resolve(response());
    await store.whenIdle();
  });

  it('hydrates a stored snapshot and retries its queue with the same cursor', async () => {
    const t = manualTransport();
    const store = new SyncStore(t.transport, { setTimer: () => undefined });
    const restored = applyServerResponse(
      emptyState(),
      response({ fullSync: true, projects: [INBOX], tasks: [serverTask('t9', 'restored')] }),
    );
    const queued = addTask('t1', 'queued');
    store.hydrate({ state: restored, queue: [queued], cursor: '7' });
    expect(store.state.tasks.get('t9')).toMatchObject({ content: 'restored' });
    expect(store.state.tasks.get('t1')).toMatchObject({ content: 'queued' });
    expect(store.pendingCount).toBe(1);
    void store.pull();
    expect(t.calls[0]!.request.cursor).toBe('7');
    expect(t.calls[0]!.request.commands).toEqual([queued]);
  });

  it('reports a snapshot after each enqueue and each confirmed sync', async () => {
    const t = manualTransport();
    const snapshots: SyncSnapshot[] = [];
    const store = new SyncStore(t.transport, {
      onPersist: (snapshot) => snapshots.push(snapshot),
      setTimer: () => undefined,
    });
    const first = store.pull();
    t.calls[0]!.resolve(response({ fullSync: true, projects: [INBOX] }));
    await first;
    const queued = addTask('t1', 'x');
    store.enqueue(queued);
    expect(snapshots.at(-1)!.queue).toEqual([queued]);
    t.calls
      .at(-1)!
      .resolve(
        response({ tasks: [serverTask('t1', 'x')], results: { [queued.uuid]: { ok: true } } }),
      );
    await store.whenIdle();
    expect(snapshots.at(-1)!.queue).toEqual([]);
    expect(snapshots.at(-1)!.state.tasks.has('t1')).toBe(true);
  });
});

describe('workspace reducers', () => {
  const run = async (...commands: Omit<Command, 'uuid'>[]) => {
    const { store } = await ready();
    for (const c of commands) store.enqueue({ ...c, uuid: uuid() } as Command);
    return store.state;
  };

  it('creates a workspace with me as owner, and its projects inherit it', async () => {
    const s = await run(
      { type: 'workspace_add', args: { id: 'w1', name: 'Acme' } },
      { type: 'folder_add', args: { id: 'f1', workspaceId: 'w1', name: 'Ops' } },
      {
        type: 'project_add',
        args: { id: 'p1', name: 'Roadmap', workspaceId: 'w1', folderId: 'f1' },
      },
      { type: 'project_add', args: { id: 'p2', name: 'Sub', parentId: 'p1' } },
    );
    expect(s.workspaces).toEqual([{ id: 'w1', name: 'Acme', role: 'owner' }]);
    expect(s.workspaceMembers).toEqual([{ workspaceId: 'w1', userId: 'u1', role: 'owner' }]);
    expect(s.projects.get('p1')).toMatchObject({
      workspaceId: 'w1',
      folderId: 'f1',
      visibility: 'workspace',
    });
    expect(s.projects.get('p2')).toMatchObject({ workspaceId: 'w1' });
  });

  it('unfiles projects when their folder goes, and drops everything with the workspace', async () => {
    const s = await run(
      { type: 'workspace_add', args: { id: 'w1', name: 'Acme' } },
      { type: 'folder_add', args: { id: 'f1', workspaceId: 'w1', name: 'Ops' } },
      {
        type: 'project_add',
        args: { id: 'p1', name: 'Roadmap', workspaceId: 'w1', folderId: 'f1' },
      },
      { type: 'folder_delete', args: { id: 'f1' } },
    );
    expect(s.folders).toEqual([]);
    expect(s.projects.get('p1')?.folderId).toBeNull();
    const gone = await run(
      { type: 'workspace_add', args: { id: 'w1', name: 'Acme' } },
      { type: 'project_add', args: { id: 'p1', name: 'Roadmap', workspaceId: 'w1' } },
      { type: 'task_add', args: { id: 't1', content: 'x', projectId: 'p1' } },
      { type: 'workspace_delete', args: { id: 'w1' } },
    );
    expect(gone.workspaces).toEqual([]);
    expect(gone.projects.has('p1')).toBe(false);
    expect(gone.tasks.has('t1')).toBe(false);
  });

  it('moves a project and its sub-projects between workspaces as restricted', async () => {
    const s = await run(
      { type: 'workspace_add', args: { id: 'w1', name: 'Acme' } },
      { type: 'project_add', args: { id: 'p1', name: 'Side' } },
      { type: 'project_add', args: { id: 'p2', name: 'Sub', parentId: 'p1' } },
      { type: 'project_move_workspace', args: { id: 'p1', workspaceId: 'w1' } },
    );
    for (const id of ['p1', 'p2'])
      expect(s.projects.get(id)).toMatchObject({ workspaceId: 'w1', visibility: 'restricted' });
  });
});

describe('preferences reducer', () => {
  it('merges a one-field notifications patch without dropping the rest', async () => {
    const { store } = await ready();
    store.enqueue({
      type: 'user_update_preferences',
      uuid: uuid(),
      args: { notifications: { channels: { reminder: { email: true } } } },
    } as Command);
    const n = store.state.user!.preferences.notifications;
    expect(n.channels.reminder).toEqual({ email: true, push: true });
    expect(n.channels.assigned).toEqual(DEFAULT_PREFERENCES.notifications.channels.assigned);
    expect(n.digest).toEqual(DEFAULT_PREFERENCES.notifications.digest);
  });
});

describe('incremental structural sharing', () => {
  it('reuses untouched maps on single-task delta while still dropping cascade orphans on removals', () => {
    const task: Task = {
      id: 't1',
      projectId: 'inbox',
      sectionId: null,
      parentId: null,
      content: 'One',
      description: '',
      priority: 4,
      due: null,
      deadline: null,
      durationMinutes: null,
      labels: [],
      assigneeId: null,
      assignedById: null,
      childOrder: 'a0',
      isCompleted: false,
      completedAt: null,
      createdById: 'u1',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const sub: Task = { ...task, id: 't2', parentId: 't1', content: 'Sub' };
    const s0 = applyServerResponse(
      emptyState(),
      response({ fullSync: true, projects: [INBOX], tasks: [task] }),
    );
    const s1 = applyServerResponse(s0, response({ tasks: [sub] }));
    expect(s1.projects).toBe(s0.projects);
    expect(s1.labels).toBe(s0.labels);
    expect(s1.tasks).not.toBe(s0.tasks);
    expect(s1.tasks.get('t2')?.parentId).toBe('t1');
    expect(s0.tasks.has('t2')).toBe(false);

    // Deleting parent task in delta cascades to child subtask without mutating s1.
    const s2 = applyServerResponse(
      s1,
      response({
        removed: {
          projects: [],
          sections: [],
          tasks: ['t1'],
          labels: [],
          filters: [],
          comments: [],
          reminders: [],
        },
      }),
    );
    expect(s2.tasks.has('t1')).toBe(false);
    expect(s2.tasks.has('t2')).toBe(false);
    expect(s1.tasks.has('t2')).toBe(true);
  });
});
