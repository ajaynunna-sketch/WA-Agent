import type { ItemVerb } from './shortcuts.js';

export type OwnerAction =
  | { t: 'digest'; sinceHours?: number }
  | { t: 'items'; numbers: number[]; verb: ItemVerb }
  | { t: 'question'; text: string }
  | { t: 'feedback'; text: string }
  | { t: 'setting'; text: string } // parsed with the existing parseCommand
  | { t: 'persona'; text: string }
  | { t: 'help' } | { t: 'confirm' } | { t: 'cancel' } | { t: 'undo' }
  | { t: 'list_groups' } | { t: 'show_learned' };
