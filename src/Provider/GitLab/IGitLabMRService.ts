import { MergeRequestNoteSchema, MergeRequestDiffVersionsSchema } from '@gitbeaker/core';
import { Diff } from '../../Git/@types/PatchTypes';

export interface GitLabDiscussionNotePosition {
  new_path?: string;
  new_line?: number | null;
  old_path?: string;
}

export interface GitLabDiscussionNote {
  id: number;
  type?: string;
  body: string;
  system: boolean;
  author: { id: number };
  position?: GitLabDiscussionNotePosition;
  resolvable?: boolean;
  resolved?: boolean;
}

export interface GitLabDiscussion {
  id: string;
  individual_note: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  notes?: GitLabDiscussionNote[];
}

export interface IGitLabMRService {
  createNote(note: string): Promise<void>;
  listAllNotes(): Promise<MergeRequestNoteSchema[]>;
  deleteNote(noteId: number): Promise<void>;
  listAllDiscussions(): Promise<GitLabDiscussion[]>;
  deleteBotAuthoredNotesInDiscussion(
    discussionId: string,
    botUserId: number,
  ): Promise<void>;
  resolveDiscussion(discussionId: string): Promise<void>;
  getCurrentUserId(): Promise<number>;
  diff(): Promise<Diff[]>;
  getLatestVersion(): Promise<MergeRequestDiffVersionsSchema>;
  createMRDiscussion(
    latestVersion: MergeRequestDiffVersionsSchema,
    file: string,
    line: number,
    body: string,
  ): Promise<void>;
}
