// All open reminders of the vault, kept up to date from the notes.
import { TaskLine, dueTime, parseTaskLine, reminderKey } from "./format";

export interface Reminder {
  path: string;
  /** 0-based line number in the note. */
  line: number;
  /** The whole line as it was read, used to check nothing changed before editing it. */
  raw: string;
  task: TaskLine;
  due: Date;
}

const LIST_MARKERS = /^\s*(?:(?:[-*+]|\d+[.)])\s+)+/;
/** The start of a code block. "```code``` text" is code inside a line, not a block. */
const FENCE_START = /^(\s*)(`{3,}(?!.*`)|~{3,})/;
/** A heading, a quote or a line: text without indentation that does not go on with the paragraph above it. */
const NEW_BLOCK = /^\s*(?:#{1,6}(?:\s|$)|>|([-*_])(?:\s*\1){2,}\s*$)/;
const FOOTNOTE = /^\[\^[^\]]+\]:/;
const FENCE_END = /^(\s*)(`{3,}|~{3,})\s*$/;

/** Width in columns; a tab goes to the next multiple of four. */
function columnsOf(s: string): number {
  let col = 0;
  for (const c of s) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return col;
}

/** Reminders of one note's text (open tasks only). */
export function remindersIn(path: string, content: string, defaultHour: number, defaultMinute: number): Reminder[] {
  const out: Reminder[] = [];
  const lines = content.split("\n");
  let fence: { mark: string; column: number } | null = null;
  let items: number[] = []; // the columns at which the text of the list items around this line starts
  let paragraph = false; // whether the line above is text that this line can go on with
  for (const [line, raw] of lines.entries()) {
    if (raw.trim() === "") {
      paragraph = false;
      continue;
    }
    const indent = columnsOf(/^\s*/.exec(raw)?.[0] ?? "");
    // A code block inside a list item ends with the item, even without its end mark.
    if (fence !== null && indent >= fence.column) {
      // The end: only the same mark, at least as long as the opening one, not indented by four or more.
      const end = FENCE_END.exec(raw);
      if (end && end[2][0] === fence.mark[0] && end[2].length >= fence.mark.length && indent <= fence.column + 3) fence = null;
      continue;
    }
    fence = null;
    const markers = LIST_MARKERS.exec(raw)?.[0] ?? "";
    const start = FENCE_START.exec(raw.slice(markers.length));
    const block = start !== null || NEW_BLOCK.test(raw) || FOOTNOTE.test(raw);
    // Text right below the text of a list item still belongs to the item, even without indentation.
    if (!paragraph || markers || block) items = items.filter((column) => column <= indent);
    if (markers) items.push(columnsOf(markers));
    else if (FOOTNOTE.test(raw)) items = [4]; // the rest of a footnote is indented by four
    paragraph = !start && !NEW_BLOCK.test(raw);
    const column = items[items.length - 1] ?? 0;
    // Indented by four or more, the mark is text of an indented code block.
    if (start && (markers || indent <= column + 3)) {
      fence = { mark: start[2], column };
      continue;
    }
    if (!raw.includes("⏰")) continue;
    const task = parseTaskLine(raw.replace(/\r$/, ""), defaultHour, defaultMinute);
    if (!task || task.done || !task.due) continue;
    out.push({ path, line, raw: raw.replace(/\r$/, ""), task, due: dueTime(task.due) });
  }
  return out;
}

/**
 * After a note was edited: a reminder whose text changed but whose date and time did not stays notified.
 * Returns whether anything was carried over.
 */
export function carryNotified(notified: Record<string, number>, before: Reminder[], after: Reminder[]): boolean {
  const keyOf = (r: Reminder) => reminderKey(r.path, r.task);
  const now = new Set(after.map(keyOf));
  const gone = before.filter((r) => !now.has(keyOf(r)) && notified[keyOf(r)] !== undefined);
  const old = new Set(before.map(keyOf));
  let carried = false;
  for (const r of after) {
    if (old.has(keyOf(r)) || notified[keyOf(r)] !== undefined) continue;
    const i = gone.findIndex((g) => g.due.getTime() === r.due.getTime() && g.task.due?.allDay === r.task.due?.allDay);
    if (i < 0) continue;
    notified[keyOf(r)] = r.due.getTime();
    gone.splice(i, 1);
    carried = true;
  }
  return carried;
}

export class ReminderStore {
  private byPath = new Map<string, Reminder[]>();

  set(path: string, reminders: Reminder[]): void {
    if (reminders.length === 0) this.byPath.delete(path);
    else this.byPath.set(path, reminders);
  }

  /** The reminders of one note. */
  of(path: string): Reminder[] {
    return this.byPath.get(path) ?? [];
  }

  delete(path: string): void {
    this.byPath.delete(path);
  }

  rename(oldPath: string, newPath: string): void {
    const list = this.byPath.get(oldPath);
    if (!list) return;
    this.byPath.delete(oldPath);
    this.byPath.set(newPath, list.map((r) => ({ ...r, path: newPath })));
  }

  /** Work out the due times again with a new default time (for reminders written with a date only). */
  retime(defaultHour: number, defaultMinute: number): void {
    for (const [path, list] of this.byPath) {
      const next: Reminder[] = [];
      for (const r of list) {
        const task = parseTaskLine(r.raw, defaultHour, defaultMinute);
        if (task?.due) next.push({ ...r, task, due: dueTime(task.due) });
      }
      this.set(path, next);
    }
  }

  /** Every reminder, earliest first. */
  all(): Reminder[] {
    return [...this.byPath.values()].flat().sort((a, b) => a.due.getTime() - b.due.getTime() || a.path.localeCompare(b.path) || a.line - b.line);
  }
}

export type Group = "overdue" | "today" | "tomorrow" | "week" | "later";

/** Which heading a reminder goes under in the list. */
export function groupOf(due: Date, now: Date, allDay = false): Group {
  // A date-only reminder belongs to its whole day; it is overdue only once that day is over.
  if (allDay ? due.toDateString() !== now.toDateString() && due.getTime() < now.getTime() : due.getTime() < now.getTime()) return "overdue";
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime() - start.getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  if (days < 7) return "week";
  return "later";
}
