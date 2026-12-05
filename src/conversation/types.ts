import type { Command } from '../commands/commands.js';
import type { ContactLabelT } from '../profile/profile.js';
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
  | { t: 'whos_who' } // the numbered list of the people chatted with most, to tag by number
  | { t: 'calls'; sinceHours: number; label: string } // missed calls in a window, from the stored call records
  | { t: 'ack' } // "thanks", "👍": nothing to send
  | { t: 'command'; cmd: Command } // a numbered command from a shortcut ("forget rule 2", "mute 4")
  // "Ravi and Suresh are my team": names resolved against the saved contacts. label null: each from its role.
  | { t: 'assign'; people: { name: string; role?: string }[]; label: ContactLabelT | null }
  // One resolved contact, e.g. the owner's answer to "Which Ravi?".
  | { t: 'tag_contact'; name: string; phone: string; lid: string | null; label: ContactLabelT; role?: string };
