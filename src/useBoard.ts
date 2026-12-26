import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from './supabase';
import { landingPosition } from './logic';
import type { Status } from './columns';
import type { Reward } from './town';
import { findGood, type Thing } from './goods';
import type { Category, List, Step, Task } from './types';

const TASK_FIELDS =
  'id,title,size,due_date,due_time,repeats,previous_id,category_id,notes,checklist,status,position,completed_at,created_at,focus_seconds,given_by';

/** Supabase returns at most 1000 rows at a time, and finished tasks add up over the years. */
async function everything<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const all: T[] = [];
  for (;;) {
    const { data, error } = await page(all.length, all.length + 999);
    if (error || !data) return null;
    all.push(...data);
    if (data.length < 1000) return all;
  }
}

/** A change to a task. A changed checklist comes with the list it started from, so that steps added
 *  on another screen in the meantime are kept. */
export type Patch = Partial<Task> & { stepsBase?: Step[] };

/** Two changes after each other, as one. */
const join = (first: Patch | undefined, then: Patch | undefined): Patch =>
  ({ ...first, ...then, ...(first?.stepsBase && { stepsBase: first.stepsBase }) });

export type Notice = { text: string; action?: { label: string; run: () => void }; unsaved?: boolean };

/**
 * All tasks and categories. Changes show on screen at once and are saved in the background.
 * A change that fails to save is kept in `unsaved` and sent again every few seconds, so nothing you
 * type is lost while the page is open.
 * `onScore` runs after a saved change that can earn or take back XP, `onScoreElsewhere` after such
 * a change on another screen.
 */
export function useBoard(onScore: () => void, onScoreElsewhere: () => void) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [noXp, setNoXp] = useState<string[]>([]);
  const [lists, setLists] = useState<List[]>([]);
  const [things, setThings] = useState<Thing[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(0);
  const [failing, setFailing] = useState(false);

  const latest = useRef<Task[]>([]);
  const unsaved = useRef(new Map<string, Patch>());
  const isNew = useRef(new Set<string>());
  const queue = useRef(new Map<string, Promise<void>>());
  const inFlight = useRef(0);
  const edits = useRef(0);
  const held = useRef(false);
  const loading = useRef(false);
  /** Parts that changed on another screen and still have to be fetched. */
  const due = useRef({ board: false, score: false });
  const timer = useRef<number>(undefined);
  const retry = useRef<number>(undefined);
  const fetchDue = useRef(() => {});

  /** Fetches what is due after a short pause. Does nothing while you drag or while something is
   *  being saved: `track` and `hold` call it again when that is over. */
  const catchUp = useCallback((delay = 150) => {
    clearTimeout(timer.current);
    if (due.current.board || due.current.score) timer.current = window.setTimeout(() => fetchDue.current(), delay);
  }, []);

  const show = useCallback((next: Task[]) => {
    latest.current = next;
    setTasks(next);
  }, []);

  const track = useCallback((n: number) => {
    inFlight.current += n;
    setSaving(inFlight.current);
    if (!inFlight.current) catchUp();
  }, [catchUp]);

  const tryAgainSoon = useCallback(() => {
    setFailing(true);
    clearTimeout(retry.current);
    retry.current = window.setTimeout(() => void flushAll(true), 8000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Sends what is waiting for one task. `quiet` does not repeat the message if it fails again. */
  const flush = useCallback((id: string, quiet = false) => {
    const send = async () => {
      const patch = unsaved.current.get(id);
      if (!patch) return;
      unsaved.current.delete(id);
      track(1);
      const creating = isNew.current.has(id);
      const { stepsBase, ...task } = patch;
      const { checklist, ...rest } = task;
      const failed: Patch = {};
      const fresh: Partial<Task> = {}; // what the database made of it
      const save = async (fields: Partial<Task>) => {
        const put = (values: Partial<Task>) => (creating
          ? supabase.from('tasks').upsert({ id, ...values })
          : supabase.from('tasks').update(values).eq('id', id)).select('completed_at,category_id').maybeSingle();
        const answer = await put(fields);
        // 23503: its category was deleted in the meantime. The task itself must still be saved.
        return answer.error?.code === '23503' && fields.category_id ? put({ ...fields, category_id: null }) : answer;
      };
      if (creating) {
        const { data, error } = await save(task);
        Object.assign(error ? failed : fresh, error ? patch : data);
      } else {
        // The checklist goes first: finishing a repeating task copies the saved one to the next task.
        if (checklist) {
          const { data, error } = await supabase.rpc('save_steps', { task: id, base: stepsBase ?? [], mine: checklist });
          if (error) Object.assign(failed, patch);
          else if (data) fresh.checklist = data as Step[];
        }
        if (!Object.keys(failed).length && Object.keys(rest).length) {
          const { data, error } = await save(rest);
          Object.assign(error ? failed : fresh, error ? rest : data);
        }
      }
      // Finishing a repeating task, or undoing that, also adds or removes the next one.
      if (rest.status && latest.current.find((t) => t.id === id)?.repeats) due.current.board = true;
      track(-1);
      if (!failed.status && !failed.size && (creating ? rest.status === 'completed' : rest.status || rest.size)) onScore();
      if (Object.keys(failed).length) {
        unsaved.current.set(id, join(failed, unsaved.current.get(id)));
        tryAgainSoon();
        if (!quiet) {
          const run = () => { setNotice(null); void flushAll(); };
          setNotice({ text: 'Not saved yet. Check your connection.', action: { label: 'Try again', run }, unsaved: true });
        }
        return;
      }
      isNew.current.delete(id);
      if (!unsaved.current.size) {
        setFailing(false);
        setNotice((now) => (now?.unsaved ? null : now));
      }
      if (Object.keys(fresh).length && !unsaved.current.has(id)) {
        show(latest.current.map((t) => (t.id === id ? { ...t, ...fresh } : t)));
      }
    };
    const next = (queue.current.get(id) ?? Promise.resolve()).then(send);
    queue.current.set(id, next);
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flushAll = useCallback(async (quiet = false) => {
    await Promise.all([...unsaved.current.keys()].map((id) => flush(id, quiet)));
  }, [flush]);

  const load = useCallback(async () => {
    if (unsaved.current.size) await flushAll();
    due.current.board = true;
    if (unsaved.current.size || inFlight.current || held.current || loading.current) return;
    due.current.board = false;
    loading.current = true;
    const startedAt = edits.current;
    const [t, r, c, n, l, g] = await Promise.all([
      everything<Task>((from, to) => supabase.from('tasks').select(TASK_FIELDS).order('id').range(from, to).overrideTypes<Task[], { merge: false }>()),
      everything<Reward>((from, to) => supabase.from('rewards').select('task_id,xp,neighborhood,placed_at').order('task_id').range(from, to)),
      supabase.from('categories').select('id,name,color').order('created_at'),
      everything<{ task_id: string }>((from, to) => supabase.from('strikes').select('task_id').order('task_id').range(from, to)),
      supabase.from('lists').select('id,name,items').order('created_at'),
      supabase.from('things').select('id,kind,price,x,y,flipped,worn').order('bought_at').order('id'),
    ]);
    loading.current = false;
    if (!t || !r || !n || c.error) {
      setState((s) => (s === 'ready' ? s : 'failed'));
      due.current.board = true;
      catchUp(10_000);
      return;
    }
    // Something changed here while the answer was on its way: keep the newer version on screen.
    if (edits.current === startedAt) {
      show(t.map((task) => ({ ...task, due_time: task.due_time?.slice(0, 5) ?? null })));
      setRewards(r);
      setNoXp(n.map((s) => s.task_id));
      setCategories(c.data);
      if (l.data) setLists(l.data);
      if (g.data) setThings(g.data);
    } else {
      due.current.board = true;
    }
    setState('ready');
    catchUp();
  }, [catchUp, flushAll, show]);

  fetchDue.current = () => {
    if (unsaved.current.size || inFlight.current || held.current) return;
    if (due.current.score) {
      due.current.score = false;
      onScoreElsewhere();
      due.current.board = true; // XP that was given back also gives back buildings
    }
    if (due.current.board) void load();
  };

  /** Another screen changed something. */
  const changed = useCallback((part: 'board' | 'score') => {
    due.current[part] = true;
    catchUp();
  }, [catchUp]);

  /** Keeps the board still while a card is being dragged. */
  const hold = useCallback((on: boolean) => {
    held.current = on;
    if (!on) catchUp();
  }, [catchUp]);

  useEffect(() => {
    load();
    const refresh = () => document.visibilityState === 'visible' && load();
    const warn = (e: BeforeUnloadEvent) => {
      if (unsaved.current.size || inFlight.current) e.preventDefault();
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('beforeunload', warn);
    return () => {
      clearTimeout(timer.current);
      clearTimeout(retry.current);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('beforeunload', warn);
    };
  }, [load]);

  const update = useCallback((id: string, patch: Patch) => {
    edits.current++;
    const { stepsBase: _, ...visible } = patch;
    show(latest.current.map((t) => (t.id === id ? { ...t, ...visible } : t)));
    unsaved.current.set(id, join(unsaved.current.get(id), patch));
    void flush(id);
  }, [flush, show]);

  /** Changes the screen only. Used while a card is being dragged. */
  const preview = useCallback((next: Task[]) => {
    edits.current++;
    show(next);
  }, [show]);

  const insert = useCallback((task: Task) => {
    edits.current++;
    show([...latest.current, task]);
    isNew.current.add(task.id);
    unsaved.current.set(task.id, task);
    void flush(task.id);
  }, [flush, show]);

  const add = useCallback((task: Pick<Task, 'title'> & Partial<Task>) => {
    insert({
      id: crypto.randomUUID(), size: 'medium', due_date: null, due_time: null, repeats: null, previous_id: null, category_id: null,
      notes: '', checklist: [], status: 'not_started',
      position: landingPosition(latest.current, 'not_started'),
      completed_at: null, focus_seconds: 0, created_at: new Date().toISOString(), ...task,
    });
  }, [insert]);

  const move = useCallback((id: string, status: Status) => {
    update(id, { status, position: landingPosition(latest.current, status) });
  }, [update]);

  /** Resolves when everything sent for this task so far was answered. */
  const saved = useCallback((id: string) => queue.current.get(id) ?? Promise.resolve(), []);

  const remove = useCallback(async (task: Task) => {
    edits.current++;
    show(latest.current.filter((t) => t.id !== task.id));
    const takeUnsaved = () => {
      const patch = unsaved.current.get(task.id);
      unsaved.current.delete(task.id);
      return patch;
    };
    const waiting = takeUnsaved();
    await queue.current.get(task.id);
    const failed = takeUnsaved(); // older than `waiting`: it was already on its way
    track(1);
    const { error } = await supabase.from('tasks').delete().eq('id', task.id);
    track(-1);
    if (error) {
      edits.current++;
      show([...latest.current, task]);
      if (waiting || failed) {
        unsaved.current.set(task.id, join(failed, waiting));
        tryAgainSoon();
      }
      setNotice({ text: 'The task could not be deleted. Check your connection.' });
      return;
    }
    if (!unsaved.current.size) setFailing(false);
    setNotice({
      text: task.given_by && task.status !== 'completed' ? `Gave "${task.title}" back to ${task.given_by}` : `Deleted "${task.title}"`,
      action: { label: 'Undo', run: () => { setNotice(null); insert(task); } },
    });
  }, [insert, show, track, tryAgainSoon]);

  /** Takes a task off this screen when `send` gave it to somebody else. Everything typed is saved first. */
  const release = useCallback(async <T,>(task: Task, send: () => Promise<T | null>): Promise<T | null> => {
    await queue.current.get(task.id);
    if (unsaved.current.has(task.id)) return null;
    track(1);
    const sent = await send();
    if (sent !== null) {
      edits.current++;
      show(latest.current.filter((t) => t.id !== task.id));
    }
    track(-1);
    return sent;
  }, [show, track]);

  const saveCategory = useCallback(async (category: Category, creating: boolean) => {
    const { id, name, color } = category;
    track(1);
    const { error } = creating
      ? await supabase.from('categories').insert({ id, name, color })
      : await supabase.from('categories').update({ name, color }).eq('id', id);
    track(-1);
    if (error) {
      setNotice({ text: 'The category was not saved. Check your connection.' });
      return false;
    }
    edits.current++;
    setCategories((all) => (creating ? [...all.filter((c) => c.id !== id), category] : all.map((c) => (c.id === id ? category : c))));
    return true;
  }, [track]);

  const removeCategory = useCallback(async (id: string) => {
    track(1);
    const { error } = await supabase.from('categories').delete().eq('id', id);
    track(-1);
    if (error) return setNotice({ text: 'The category could not be deleted. Check your connection.' });
    edits.current++;
    setCategories((all) => all.filter((c) => c.id !== id));
    show(latest.current.map((t) => (t.category_id === id ? { ...t, category_id: null } : t)));
  }, [show, track]);

  /** Resolves to false when it could not be saved. */
  const saveList = useCallback(async (list: List) => {
    track(1);
    const { error } = await supabase.from('lists').upsert(list);
    track(-1);
    if (error) return false;
    edits.current++;
    setLists((all) => (all.some((l) => l.id === list.id) ? all.map((l) => (l.id === list.id ? list : l)) : [...all, list]));
    return true;
  }, [track]);

  const removeList = useCallback(async (id: string) => {
    track(1);
    const { error } = await supabase.from('lists').delete().eq('id', id);
    track(-1);
    if (error) return false;
    edits.current++;
    setLists((all) => all.filter((l) => l.id !== id));
    return true;
  }, [track]);

  /** Changes what you own on this screen, after the shop did it. */
  const changeThings = useCallback((change: (all: Thing[]) => Thing[]) => {
    edits.current++;
    setThings(change);
  }, []);

  const placing = useRef(new Map<string, Promise<unknown>>());
  /** Puts something in the park, moves or turns it, or puts it back in the box. */
  const placeThing = useCallback(async (thing: Thing, spot: Pick<Thing, 'x' | 'y' | 'flipped'>) => {
    const put = (to: Pick<Thing, 'x' | 'y' | 'flipped'>) => changeThings((all) => all.map((t) => (t.id === thing.id ? { ...t, x: to.x, y: to.y, flipped: to.flipped } : t)));
    put(spot);
    track(1);
    // Quick moves are saved one after another, so an older place never replaces a newer one.
    const save = async () => (await supabase.from('things').update({ x: spot.x, y: spot.y, flipped: spot.flipped }).eq('id', thing.id)).error;
    const saving = (placing.current.get(thing.id) ?? Promise.resolve()).then(save, save);
    placing.current.set(thing.id, saving);
    const error = await saving;
    track(-1);
    if (!error) return;
    put(thing);
    setNotice({ text: `The ${(findGood(thing.kind)?.name ?? 'thing').toLowerCase()} could not be moved. Check your connection.` });
  }, [changeThings, track]);

  return {
    things, changeThings, placeThing,
    tasks, categories, lists, rewards, noXp, state, notice, setNotice, saving: saving > 0, failing,
    load, changed, hold, add, update, preview, move, saved, remove, release, saveCategory, removeCategory, saveList, removeList,
  };
}

export type BoardData = ReturnType<typeof useBoard>;
