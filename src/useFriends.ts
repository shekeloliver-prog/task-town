import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from './supabase';
import type { Cheer, FriendName, Gift, Given } from './friends';
import type { Understood } from './quickAdd';
import type { Task } from './types';
import type { BoardData, Notice } from './useBoard';
import type { ProgressData } from './useProgress';

const NONE: never[] = [];

/** Cheering and giving tasks. A task you give leaves your board, and comes back when the friend does not want it. */
export function useFriends(score: ProgressData, board: BoardData) {
  const { ask, problem, progress } = score;
  const { release, changed, setNotice } = board;
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  /** If the answer gets lost, the next try uses the same id, so nothing is given twice. */
  const trying = useRef(new Map<string, string>());

  /** The message with "Undo" for the task you just gave. After the answer it is too late to undo. */
  const offer = useRef<{ id: string; notice: Notice } | null>(null);
  useEffect(() => {
    if (progress?.answers?.some((a) => a.id === offer.current?.id)) setNotice((now) => (now === offer.current?.notice ? null : now));
  }, [progress?.answers, setNotice]);

  const takeBack = useCallback(async (id: string) => {
    if (!(await ask('take_back', { id }))) return false;
    changed('board');
    return true;
  }, [ask, changed]);

  const send = useCallback(async (key: string, friend: FriendName, args: object) => {
    const id = trying.current.get(key) ?? crypto.randomUUID();
    trying.current.set(key, id);
    if (!(await ask('give_task', { id, friend: friend.id, ...args }))) return null;
    trying.current.delete(key);
    return id;
  }, [ask]);

  /** A task from your board. */
  const give = useCallback(async (task: Task, friend: FriendName) => {
    problem.current = null;
    const done = await release(task, () => send(`${task.id} ${friend.id}`, friend, { from_board: task.id }));
    if (!done) return false;
    const undo = () => { setNotice(null); void takeBack(done).then((ok) => { if (!ok) setNotice({ text: 'That did not work. Check your connection.' }); }); };
    const notice = { text: `Sent "${task.title}" to ${friend.name}`, action: { label: 'Undo', run: undo } };
    setNotice(notice);
    offer.current = { id: done, notice };
    setTimeout(() => setNotice((now) => (now === notice ? null : now)), 9000);
    return true;
  }, [problem, release, send, setNotice, takeBack]);

  /** A new task that never was on your board. */
  const giveNew = useCallback(async ({ title, size, due_date, due_time }: Pick<Understood, 'title' | 'size' | 'due_date' | 'due_time'>, friend: FriendName) =>
    (await send(`${title} ${friend.id}`, friend, { task: { title, size, due_date, due_time } })) !== null, [send]);

  const answer = useCallback(async (gift: Gift, take: boolean) => {
    if (!(await ask('answer_task', { id: gift.id, take }))) return false;
    if (take) changed('board');
    return true;
  }, [ask, changed]);

  /** Resolves to what went wrong, or null. */
  const cheer = useCallback(async (friend: string, what: string): Promise<string | null> => {
    const { error } = await supabase.rpc('cheer', { friend, what });
    return error ? error.message || 'offline' : null;
  }, []);

  const seenNews = useCallback((cheers: readonly Cheer[], answers: readonly Given[]) => {
    setSeen((all) => new Set([...all, ...cheers.map((c) => c.id), ...answers.map((a) => a.id + a.status)]));
    if (cheers.length) void supabase.rpc('seen_cheers', { ids: cheers.map((c) => c.id) }).then(() => {});
    if (answers.length) void supabase.rpc('seen_answers', { ids: answers.map((a) => a.id) }).then(() => {});
  }, []);

  const cheers = useMemo(() => (progress?.cheers ?? NONE).filter((c) => !seen.has(c.id)), [progress?.cheers, seen]);
  const answers = useMemo(() => (progress?.answers ?? NONE).filter((a) => !seen.has(a.id + a.status)), [progress?.answers, seen]);
  return { list: progress?.friends ?? NONE, inbox: progress?.inbox ?? NONE, cheers, answers, give, giveNew, takeBack, answer, cheer, seenNews, problem, refresh: score.refresh };
}
export type FriendsData = ReturnType<typeof useFriends>;
