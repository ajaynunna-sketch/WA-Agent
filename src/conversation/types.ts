import type { Command } from '../commands/commands.js';
import type { ItemVerb } from './shortcuts.js';

export type OwnerAction =
  | { t: 'digest'; sinceHours?: number }
  // digestId: set when the numbers belong to a specific digest. confirm: "done" on several items asks for a yes first.
  | { t: 'items'; numbers: number[]; verb: ItemVerb; digestId?: number; confirm?: boolean }
  | { t: 'question'; text: string }
  | { t: 'feedback'; text: string }
  | { t: 'setting'; text: string } // parsed with the existing parseCommand
  | { t: 'persona'; text: string }
  | { t: 'help' } | { t: 'confirm' } | { t: 'cancel' } | { t: 'undo' }
  | { t: 'list_groups' } | { t: 'show_learned' }
  | { t: 'calls'; sinceHours: number; label: string } // missed calls in a window, from the stored call records
  | { t: 'ack' } // "thanks", "👍": nothing to send
  | { t: 'command'; cmd: Command }; // a numbered command from a shortcut ("forget rule 2", "mute 4")
