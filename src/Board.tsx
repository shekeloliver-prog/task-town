import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, MouseSensor, TouchSensor, closestCorners, useDroppable, useSensor, useSensors,
  type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { COLUMNS, type Status } from './columns';
import { between, dateOf, inColumn, longDay } from './logic';
import { nextDue } from './repeat';
import { TodayChip, TodayDialog } from './Today';
import type { User } from '@supabase/supabase-js';
import { continueWithGoogle, onWeb, supabase } from './supabase';
import { useBoard, type BoardData } from './useBoard';
import { deviceTimeZone, useProgress } from './useProgress';
import { useSync } from './useSync';
import { celebrateTask, play, setSound, soundIsOn } from './celebrate';
import { dayIn, XP } from './progress';
import { Stats } from './Motivation';
import { useLevels } from './useLevels';
import { LEVELS } from './levels';
import { LevelBanner, WelcomeDialog } from './LevelUp';
import { BlockedBanner, NoticedToast } from './FairPlay';
import { PeopleDialog } from './People';
import { ActiveLevel, LevelLook, LevelOverlay, safeMode } from './LevelParts';
import { BuildingDialog, Tabs, TownBand, TownPage, type Page } from './Town';
import { QuestChip, QuestsDialog } from './Quests';
import { MyProgress } from './MyProgress';
import { CalendarPage } from './CalendarPage';
import { QuickAdd } from './QuickAdd';
import { ListsDialog } from './Lists';
import { FocusBar, FocusDialog } from './Focus';
import { CoinChip, ShopDialog, type Shelf } from './Shop';
import { LivePet, PetDialog } from './Pet';
import { MonsterChip, MonsterDialog } from './Monster';
import { Park } from './Park';
import { useShop } from './useShop';
import { FriendNews, GiftBanner, GiftsDialog, TeamChip } from './Friends';
import { whyNot } from './friends';
import { useFriends } from './useFriends';
import { useFocus } from './useFocus';
import { buildTown, weekBegan } from './town';
import { Card } from './Card';
import { TaskDialog } from './TaskDialog';
import { Categories } from './Categories';
import type { Category, Task } from './types';

/** The calendar, the town and the progress page are pages of their own, so the back button of a phone returns to the board. */
function usePage() {
  const read = (): Page => (['calendar', 'town', 'progress'].includes(history.state?.page) ? history.state.page : 'board');
  const [page, setPage] = useState(read);
  useEffect(() => {
    const moved = () => setPage(read());
    addEventListener('popstate', moved);
    return () => removeEventListener('popstate', moved);
  }, []);
  const go = (to: Page) => {
    if (to === page) return;
    if (to === 'board') return history.back();
    if (page === 'board') history.pushState({ page: to }, '');
    else history.replaceState({ page: to }, '');
    setPage(to);
    scrollTo(0, 0);
  };
  return { page, go };
}

/** Where the pet walks above the board, in percent. */
const BAND = { left: 8, right: 92, top: 0, bottom: 0, reach: 30 };

/** Draws the board again every minute, so a task turns late when its time has passed. */
function useEveryMinute() {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
}

export function Board({ user }: { user: User }) {
  const score = useProgress(user.id);
  const board = useBoard(score.refreshAfterMine, score.refreshQuietly);
  useSync(user.id, board.changed);
  const levels = useLevels(score);
  const focus = useFocus(score, board);
  const shop = useShop(score, board);
  const friends = useFriends(score, board);
  const look = safeMode ? undefined : LEVELS.get(score.progress?.active ?? 1);
  const [sound, changeSound] = useState(soundIsOn);
  const { tasks, categories } = board;
  useEveryMinute();
  const [filter, setFilter] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [managing, setManaging] = useState(false);
  const [todayOpen, setTodayOpen] = useState(false);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [questsOpen, setQuestsOpen] = useState(false);
  const [listsOpen, setListsOpen] = useState(false);
  const [shelf, setShelf] = useState<Shelf | null>(null); // the shop is open
  const [petOpen, setPetOpen] = useState(false);
  const [monsterOpen, setMonsterOpen] = useState(false);
  const [arrange, setArrange] = useState(false);
  const [giftsOpen, setGiftsOpen] = useState(false);
  const [toFriends, setToFriends] = useState(false); // which part of the progress page to show first
  const [dragging, setDragging] = useState<Task | null>(null);
  const before = useRef<Task[]>([]);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 8 } }),
  );

  const activeFilter = categories.some((c) => c.id === filter) ? filter : null;
  const { progress } = score;
  const zone = progress?.time_zone ?? deviceTimeZone;
  const weekStart = weekBegan(progress?.today ?? dayIn(zone), progress?.week_start ?? 0);
  /** The weekly clear: tasks finished before this week are no longer on the board, only in the town. */
  const onBoard = useMemo(
    () => tasks.filter((t) => t.status !== 'completed' || !t.completed_at || dayIn(zone, new Date(t.completed_at)) >= weekStart),
    [tasks, zone, weekStart],
  );
  const visible = useMemo(
    () => (activeFilter ? onBoard.filter((t) => t.category_id === activeFilter) : onBoard),
    [onBoard, activeFilter],
  );
  const newest = progress?.unlocked ?? 1;
  /** Finished tasks that gave no XP: those with a strike, and those that only count as finished. */
  const strikes = useMemo(() => new Set([...board.noXp, ...(progress?.strikes ?? []).map((s) => s.task_id)]), [board.noXp, progress?.strikes]);
  const without = useMemo(() => new Set([...strikes, ...board.rewards.filter((r) => r.xp === 0).map((r) => r.task_id)]), [strikes, board.rewards]);
  const town = useMemo(() => buildTown(tasks, board.rewards, newest, strikes), [tasks, board.rewards, newest, strikes]);
  const { page, go } = usePage();
  const [visitId, setVisitId] = useState<string | null>(null);
  const visited = town.find((b) => b.id === visitId);
  const [added, setAdded] = useState(0); // finished since you last looked at the town, for the phone
  const open = tasks.find((t) => t.id === openId);
  const { setNotice } = board;
  const goneElsewhere = openId !== null && !open;
  useEffect(() => {
    if (!goneElsewhere) return;
    setOpenId(null);
    setNotice({ text: 'This task was deleted on another screen.' });
  }, [goneElsewhere, setNotice]);

  function onDragStart({ active }: DragStartEvent) {
    board.hold(true);
    before.current = tasks;
    setDragging(tasks.find((t) => t.id === active.id) ?? null);
  }

  /** Works out where the card would land: which column, and between which neighbours. */
  function place(event: DragOverEvent | DragEndEvent): Task | null {
    const { active, over } = event;
    const task = tasks.find((t) => t.id === active.id);
    if (!task || !over) return null;
    const overColumn = COLUMNS.find((c) => c.id === over.id);
    const overTask = tasks.find((t) => t.id === over.id);
    if (overTask?.id === task.id) return task;
    const status: Status = overColumn?.id ?? overTask!.status;
    const others = inColumn(visible, status).filter((t) => t.id !== task.id);
    if (!overTask) {
      return task.status === status ? task : { ...task, status, position: between(others.at(-1)) };
    }
    const index = others.findIndex((t) => t.id === overTask.id);
    const top = active.rect.current.translated?.top ?? 0;
    const below = task.status === status
      ? task.position < overTask.position
      : top > over.rect.top + over.rect.height / 2;
    const at = below ? index + 1 : index;
    return { ...task, status, position: between(others[at - 1], others[at]) };
  }

  function onDragOver(event: DragOverEvent) {
    const next = place(event);
    const current = tasks.find((t) => t.id === event.active.id);
    if (next && current && next.status !== current.status) {
      board.preview(tasks.map((t) => (t.id === next.id ? next : t)));
    }
  }

  function onDragEnd(event: DragEndEvent) {
    const next = place(event);
    const original = before.current.find((t) => t.id === event.active.id);
    setDragging(null);
    board.hold(false);
    if (!next || !original) return board.preview(before.current);
    if (next.status !== original.status || next.position !== original.position) {
      board.update(next.id, { status: next.status, position: next.position });
      if (next.status === 'completed' && original.status !== 'completed') finished(next);
    }
  }

  function finished(task: Task) {
    celebrateTask(task.id, progress?.xp_blocked_at ? 0 : XP[task.size]);
    setAdded((n) => n + 1);
    try { look?.onFinish?.(task); } catch (e) { console.error(e); }
    if (task.repeats && task.due_date) {
      const next = longDay(nextDue(task.repeats, task.due_date, progress?.today ?? dateOf(new Date())));
      const notice = { text: `The next "${task.title}" is due ${next}` };
      setNotice(notice);
      setTimeout(() => setNotice((now) => (now === notice ? null : now)), 7000);
    }
  }

  function move(task: Task, status: Status) {
    board.move(task.id, status);
    if (status === 'completed' && task.status !== 'completed') finished(task);
  }

  async function download() {
    const [{ data: days }, { data: more }] = await Promise.all([
      supabase.from('days').select('day,goal,finished,result').order('day'), supabase.rpc('my_progress')]);
    const content = JSON.stringify({
      app: 'Task Town', saved_at: new Date().toISOString(), categories, tasks, lists: board.lists, things: board.things, progress: score.progress, days, town: board.rewards, badges: more?.badges, focus: more?.focus,
    }, null, 2);
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `task-town-${new Date().toLocaleDateString('sv')}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  if (board.state === 'loading') return <p className="center">Opening your board...</p>;
  if (board.state === 'failed') {
    return (
      <div className="center">
        <p>Your tasks could not be loaded. They are safe. Check your connection and try again.</p>
        <button className="primary" onClick={board.load}>Try again</button>
      </div>
    );
  }

  const view = score.progress && { tasks, categories, progress: score.progress };
  const visit = (to: Page) => { if (to === 'town') setAdded(0); setArrange(false); setToFriends(false); go(to); };
  const goToTown = () => visit('town');
  const timing = focus.running || focus.moment?.is === 'break';

  return (
    <ActiveLevel value={look}>
    <div className={`app${timing ? ' timing' : ''}`} data-level={look?.number ?? 1}>
      <header>
        <div className="top">
          <h1>Task Town</h1>
          <Stats data={score} levels={levels} />
        </div>
        <nav className="filters" aria-label="Today and categories">
          <TodayChip tasks={tasks} onOpen={() => setTodayOpen(true)} />
          <QuestChip quests={progress?.quests} onOpen={() => setQuestsOpen(true)} />
          <MonsterChip monster={progress?.monster} onOpen={() => setMonsterOpen(true)} />
          <CoinChip coins={progress?.coins} onOpen={() => setShelf('park')} />
          <TeamChip team={progress?.team} onOpen={() => { visit('progress'); setToFriends(true); }} />
          {categories.length > 0 && (
            <button className="chip" aria-pressed={!activeFilter} onClick={() => setFilter(null)}>All</button>
          )}
          {categories.map((c) => (
            <button key={c.id} className="chip" aria-pressed={activeFilter === c.id}
              onClick={() => setFilter(activeFilter === c.id ? null : c.id)}>
              <i style={{ background: c.color }} /><span dir="auto">{c.name}</span>
            </button>
          ))}
          <button className="chip dashed" onClick={() => setManaging(true)}>
            {categories.length ? 'Edit categories' : 'Add categories'}
          </button>
        </nav>
        <span className="saved" role="status">{board.saving ? 'Saving...' : board.failing ? 'Not saved yet' : 'Saved'}</span>
        <button className="quiet" aria-pressed={sound}
          onClick={() => { setSound(!sound); changeSound(!sound); play('task'); }}>
          {sound ? 'Sound on' : 'Sound off'}
        </button>
        <button className="quiet" onClick={download}>Download my data</button>
        {progress?.is_head && (
          <button className="quiet" onClick={() => setPeopleOpen(true)}>People{progress.reports ? <b className="badge" aria-label={`, ${progress.reports} blocked`}>{progress.reports}</b> : null}</button>
        )}
        <span className="who" title={user.email}>{user.email}</span>
        {onWeb && user.app_metadata.providers?.includes('google') && (
          <button className="quiet" onClick={() => continueWithGoogle()}>Switch account</button>
        )}
        <button className="quiet" onClick={() => supabase.auth.signOut({ scope: 'local' })}>Log out</button>
      </header>
      <BlockedBanner p={progress} />
      {progress?.is_head && !!progress.reports && (
        <div className="level-banner blocked" role="status">
          <p>{progress.reports === 1 ? "Somebody's XP is blocked." : `The XP of ${progress.reports} people is blocked.`} Some of their tasks looked made up only for points.</p>
          <button className="primary" onClick={() => setPeopleOpen(true)}>See who</button>
        </div>
      )}
      <GiftBanner inbox={friends.inbox} onOpen={() => setGiftsOpen(true)} />
      <LevelBanner data={levels} />
      {levels.opened !== null && <WelcomeDialog level={levels.opened} onClose={levels.closeOpened} />}
      <LevelLook />
      {page === 'board' && <TownBand town={town} categories={categories} onOpen={setVisitId} newest={newest} onGo={visit}
        pet={progress?.pet && <LivePet p={progress} pet={progress.pet} unit="%" size={92} area={BAND} />} onPet={progress?.pet === null ? () => setPetOpen(true) : undefined} />}
      {page === 'town' && progress && (
        <TownPage town={town} categories={categories} onOpen={setVisitId} progress={progress} onBack={() => go('board')}
          filter={categories.find((c) => c.id === activeFilter)} onWeekStart={score.setWeekStart}
          park={<Park p={progress} shop={shop} arrange={arrange} onArrange={setArrange} onShop={() => setShelf('park')} onPet={() => setPetOpen(true)} />} />
      )}
      {page === 'calendar' && progress && (
        <CalendarPage board={board} tasks={activeFilter ? tasks.filter((t) => t.category_id === activeFilter) : tasks} category={activeFilter} progress={progress} without={without}
          onOpen={setOpenId} onMove={move} onBack={() => go('board')} />
      )}
      {page === 'progress' && progress && <MyProgress p={progress} friends={friends} toFriends={toFriends} onBack={() => go('board')} />}

      <DndContext sensors={sensors} collisionDetection={closestCorners}
        onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd}
        onDragCancel={() => { setDragging(null); board.hold(false); board.preview(before.current); }}>
        <main className="board" hidden={page !== 'board'}>
          {COLUMNS.map((column) => (
            <Column key={column.id} {...column} tasks={inColumn(visible, column.id)} categories={categories}
              board={board} without={without} filter={activeFilter} onOpen={setOpenId} onMove={move} onFocus={focus.choose} focusing={focus.running?.taskId}
              older={column.id === 'completed' ? tasks.length - onBoard.length : 0} onTown={goToTown} weekStart={progress?.week_start ?? 0} onLists={() => setListsOpen(true)} />
          ))}
        </main>
        <DragOverlay>
          {dragging && <Card task={dragging} category={categories.find((c) => c.id === dragging.category_id)} lifted />}
        </DragOverlay>
      </DndContext>

      <Tabs page={page} added={added} onGo={visit} />
      <FocusBar data={focus} task={tasks.find((t) => t.id === focus.running?.taskId)} />

      {visited && progress && (
        <BuildingDialog building={visited} category={categories.find((c) => c.id === visited.task?.category_id)} progress={progress} xp={without.has(visited.id) ? 0 : undefined}
          onEdit={() => { setVisitId(null); setOpenId(visited.id); }} onClose={() => setVisitId(null)} />
      )}
      {open && (
        <TaskDialog key={open.id} task={open} categories={categories} weekStart={progress?.week_start ?? 0} onClose={() => setOpenId(null)}
          onChange={(patch) => board.update(open.id, patch)} onFocus={() => { setOpenId(null); setTodayOpen(false); focus.choose(open.id); }}
          onDelete={() => { setOpenId(null); board.remove(open); }}
          friends={friends.list} onGive={async (friend) => { if (!(await friends.give(open, friend))) return whyNot(friends.problem.current); setOpenId(null); return null; }} />
      )}
      {focus.open && <FocusDialog key={focus.moment?.is ?? 'running'} data={focus} tasks={tasks} onFinish={(task) => move(task, 'completed')} />}
      {questsOpen && progress && <QuestsDialog p={progress} onClose={() => setQuestsOpen(false)} onBadges={() => { setQuestsOpen(false); go('progress'); }} />}
      {monsterOpen && progress?.monster && <MonsterDialog p={progress} monster={progress.monster} onClose={() => setMonsterOpen(false)} />}
      {shelf && progress && (
        <ShopDialog key={shelf} p={progress} shop={shop} shelf={shelf} onClose={() => setShelf(null)}
          onPark={() => { setShelf(null); setAdded(0); setFilter(null); go('town'); setArrange(true); scrollTo(0, 0); }} onPet={() => { setShelf(null); setPetOpen(true); }} />
      )}
      {petOpen && progress && <PetDialog p={progress} shop={shop} onChoose={score.choosePet} onShop={() => { setPetOpen(false); setShelf('pet'); }} onClose={() => setPetOpen(false)} />}
      {todayOpen && !open && (
        <TodayDialog tasks={tasks} categories={categories} onOpen={setOpenId} onMove={move} onClose={() => setTodayOpen(false)} />
      )}
      {peopleOpen && <PeopleDialog news={progress?.reports ?? 0} onChanged={score.refresh} onClose={() => setPeopleOpen(false)} />}
      {giftsOpen && <GiftsDialog data={friends} onClose={() => setGiftsOpen(false)} />}
      {listsOpen && <ListsDialog board={board} category={activeFilter} weekStart={progress?.week_start ?? 0} onClose={() => setListsOpen(false)} />}
      {managing && <Categories board={board} onClose={() => setManaging(false)} />}
      <div className="toasts">
        <FriendNews data={friends} />
        {!board.notice && score.noticed && <NoticedToast noticed={score.noticed} onClose={score.closeNoticed} />}
        {board.notice && (
          <div className="toast" role="status">
            <span dir="auto">{board.notice.text}</span>
            {board.notice.action && <button onClick={board.notice.action.run}>{board.notice.action.label}</button>}
            <button aria-label="Close message" onClick={() => board.setNotice(null)}>✕</button>
          </div>
        )}
      </div>
      {view && <LevelOverlay view={view} />}
    </div>
    </ActiveLevel>
  );
}

const EMPTY: Record<Status, string> = {
  not_started: 'Nothing waiting. Add your next task above.',
  in_progress: 'Drag a task here when you start it.',
  needs_approval: 'Work that is ready for your own final check goes here.',
  completed: 'Finished tasks land here.',
};

type ColumnProps = {
  id: Status; name: string; tasks: Task[]; categories: Category[]; board: BoardData; without: ReadonlySet<string>;
  filter: string | null; onOpen: (id: string) => void; onMove: (task: Task, status: Status) => void;
  older: number; onTown: () => void; onFocus: (id: string) => void; focusing?: string;
  weekStart: number; onLists: () => void;
};

function Column({ id, name, tasks, categories, board, without, filter, onOpen, onMove, older, onTown, onFocus, focusing, weekStart, onLists }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <section ref={setNodeRef} className={`column ${id}${isOver ? ' over' : ''}`} aria-label={name}>
      <h2>{name}<span>{tasks.length}</span></h2>
      {id === 'not_started' && <QuickAdd onAdd={board.add} categories={categories} category={filter} weekStart={weekStart} onLists={onLists} />}
      <SortableContext items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
        <ul>
          {tasks.map((task) => (
            <SortableCard key={task.id} task={task} xp={without.has(task.id) ? 0 : undefined} category={categories.find((c) => c.id === task.category_id)}
              onOpen={() => onOpen(task.id)} onMove={(status) => onMove(task, status)} onFocus={() => onFocus(task.id)} focusing={focusing === task.id} />
          ))}
        </ul>
      </SortableContext>
      {tasks.length === 0 && <p className="empty">{filter ? 'No tasks in this category.' : EMPTY[id]}</p>}
      {older > 0 && (
        <button className="link older" onClick={onTown}>{older.toLocaleString('en')} finished before this week, in your town</button>
      )}
    </section>
  );
}

type SortableProps = { task: Task; category?: Category; xp?: number; onOpen: () => void; onMove: (s: Status) => void; onFocus: () => void; focusing: boolean };

function SortableCard(props: SortableProps) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: props.task.id });
  return (
    <li ref={setNodeRef} {...listeners} data-task={props.task.id} className={isDragging ? 'ghost' : undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}>
      <Card {...props} />
    </li>
  );
}
