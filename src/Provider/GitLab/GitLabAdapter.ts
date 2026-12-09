import { VCSAdapter } from '../@interfaces/VCSAdapter';
import { Diff } from '../../Git/@types/PatchTypes';
import { Log } from '../../Logger';
import {
  GitLabDiscussion,
  GitLabDiscussionNote,
  IGitLabMRService,
} from './IGitLabMRService';
import { MergeRequestDiffVersionsSchema } from '@gitbeaker/core';
import { IAnalyzerBot } from '../../AnalyzerBot/@interfaces/IAnalyzerBot';
import { Comment } from '../../AnalyzerBot/@types/CommentTypes';

interface TrackedInlineThread {
  discussionId: string;
  firstNoteId: number;
  resolvable: boolean;
  resolved: boolean;
  notes: Array<{ id: number; author: { id: number } }>;
}

export class GitLabAdapter implements VCSAdapter {
  private latestMrVersion: MergeRequestDiffVersionsSchema;
  private tokenUserId: number;
  private existingComments: Set<string> = new Set();
  private existingCommentIds: Map<string, number> = new Map();
  private existingInlineThreads: Map<string, TrackedInlineThread[]> = new Map();

  constructor(private readonly mrService: IGitLabMRService) {}

  async init(): Promise<void> {
    const [latestVersion, userId, notes, discussions] = await Promise.all([
      this.mrService.getLatestVersion(),
      this.mrService.getCurrentUserId(),
      this.mrService.listAllNotes(),
      this.mrService.listAllDiscussions(),
    ]);

    this.latestMrVersion = latestVersion;
    this.tokenUserId = userId;

    notes
      .filter(
        (note: { author: { id: number }; system: boolean; type?: string }) =>
          note.author.id === userId && !note.system && note.type !== 'DiffNote',
      )
      .forEach((note: { id: number; body: string }) => {
        this.existingComments.add(note.body);
        this.existingCommentIds.set(note.body, note.id);
      });

    for (const discussion of discussions) {
      this.trackCodecoachInlineThread(discussion, userId);
    }

    Log.debug(`Found ${this.existingComments.size} existing CodeCoach comments`);
  }

  private trackCodecoachInlineThread(discussion: GitLabDiscussion, userId: number): void {
    if (discussion.individual_note) {
      return;
    }

    const firstNote = discussion.notes?.[0];
    if (!this.isCodecoachInlineFirstNote(firstNote, userId)) {
      return;
    }

    const commentKey = this.threadCommentKey(firstNote);
    const thread: TrackedInlineThread = {
      discussionId: discussion.id,
      firstNoteId: firstNote.id,
      resolvable: discussion.resolvable ?? firstNote.resolvable ?? false,
      resolved: discussion.resolved ?? firstNote.resolved ?? false,
      notes: (discussion.notes ?? []).map((n) => ({ id: n.id, author: n.author })),
    };

    const existing = this.existingInlineThreads.get(commentKey) ?? [];
    existing.push(thread);
    this.existingInlineThreads.set(commentKey, existing);
    this.existingComments.add(commentKey);
  }

  private isCodecoachInlineFirstNote(
    note: GitLabDiscussionNote | undefined,
    userId: number,
  ): note is GitLabDiscussionNote {
    return (
      note !== undefined &&
      note.type === 'DiffNote' &&
      !note.system &&
      note.author.id === userId
    );
  }

  private threadCommentKey(note: GitLabDiscussionNote): string {
    const file = note.position?.new_path ?? '';
    const newLine = note.position?.new_line;
    const line = newLine === null || newLine === undefined ? 0 : newLine;
    return this.generateCommentKey(file, line, note.body);
  }

  private generateCommentKey(file: string, line: number, text: string): string {
    return `${file}:${line}:${this.normalizeInlineCommentBody(text)}`;
  }

  private normalizeInlineCommentBody(text: string): string {
    return text.replace(/\s+$/, '');
  }

  private isBotOnlyThread(thread: TrackedInlineThread, botUserId: number): boolean {
    return thread.notes.every((note) => note.author.id === botUserId);
  }

  async createComment(comment: string): Promise<void> {
    if (!this.existingComments.has(comment)) {
      await this.mrService.createNote(comment);
      this.existingComments.add(comment);
      Log.debug('Created new comment');
    } else {
      Log.debug('Skipped creating duplicate comment');
    }
  }

  async createReviewComment(text: string, file: string, line: number): Promise<void> {
    const commentKey = this.generateCommentKey(file, line, text);

    if (!this.existingComments.has(commentKey)) {
      await this.mrService.createMRDiscussion(this.latestMrVersion, file, line, text);
      this.existingComments.add(commentKey);
      Log.debug('Created new review comment');
    } else {
      Log.debug('Skipped creating duplicate review comment');
    }
  }

  async wrapUp(analyzer: IAnalyzerBot): Promise<boolean> {
    return analyzer.isSuccess();
  }

  getName(): string {
    return 'GitLab';
  }

  getLatestCommitSha(): string {
    return this.latestMrVersion.head_commit_sha;
  }

  diff(): Promise<Diff[]> {
    return this.mrService.diff();
  }

  async removeExistingComments(currentComments: Comment[]): Promise<void> {
    const currentIssueKeys = this.createCurrentIssueKeys(currentComments);
    const commentsToDelete = this.prepareCommentsForDeletion(currentIssueKeys);

    if (commentsToDelete.length > 0) {
      await this.executeCommentDeletions(commentsToDelete);
    } else {
      Log.debug('No outdated comments to delete');
    }
  }

  private createCurrentIssueKeys(currentComments: Comment[]): Set<string> {
    const currentIssueKeys = new Set<string>();
    currentComments.forEach((comment) => {
      const key = this.generateCommentKey(comment.file, comment.line, comment.text);
      currentIssueKeys.add(key);
    });
    return currentIssueKeys;
  }

  private prepareCommentsForDeletion(currentIssueKeys: Set<string>): Promise<void>[] {
    const commentsToDelete: Promise<void>[] = [];

    this.existingCommentIds.forEach((commentId, commentText) => {
      if (!currentIssueKeys.has(commentText)) {
        this.addCommentDeletion(commentId, commentText, commentsToDelete);
      }
    });

    this.existingInlineThreads.forEach((threads, commentKey) => {
      const sorted = [...threads].sort((a, b) => a.firstNoteId - b.firstNoteId);

      if (currentIssueKeys.has(commentKey)) {
        this.enqueueDuplicateThreadCleanup(sorted, commentsToDelete);
      } else {
        for (const thread of sorted) {
          this.enqueueOutdatedThreadCleanup(thread, commentsToDelete);
        }
        this.existingComments.delete(commentKey);
        this.existingInlineThreads.delete(commentKey);
      }
    });

    return commentsToDelete;
  }

  private enqueueDuplicateThreadCleanup(
    sortedThreads: TrackedInlineThread[],
    commentsToDelete: Promise<void>[],
  ): void {
    for (const thread of sortedThreads.slice(1)) {
      if (this.isBotOnlyThread(thread, this.tokenUserId)) {
        commentsToDelete.push(
          this.mrService.deleteBotAuthoredNotesInDiscussion(
            thread.discussionId,
            this.tokenUserId,
          ),
        );
      } else {
        this.enqueueResolve(thread, commentsToDelete);
      }
    }
  }

  private enqueueOutdatedThreadCleanup(
    thread: TrackedInlineThread,
    commentsToDelete: Promise<void>[],
  ): void {
    if (this.isBotOnlyThread(thread, this.tokenUserId)) {
      commentsToDelete.push(
        this.mrService.deleteBotAuthoredNotesInDiscussion(
          thread.discussionId,
          this.tokenUserId,
        ),
      );
      return;
    }

    if (thread.resolved) {
      return;
    }

    this.enqueueResolve(thread, commentsToDelete);
  }

  private enqueueResolve(
    thread: TrackedInlineThread,
    commentsToDelete: Promise<void>[],
  ): void {
    if (thread.resolvable && !thread.resolved) {
      commentsToDelete.push(this.mrService.resolveDiscussion(thread.discussionId));
    }
  }

  private addCommentDeletion(
    commentId: number,
    commentText: string,
    commentsToDelete: Promise<void>[],
  ): void {
    if (commentId && typeof commentId === 'number') {
      commentsToDelete.push(this.mrService.deleteNote(commentId));
    } else {
      Log.warn(`Invalid comment ID found: ${commentId}, skipping deletion`);
    }
    this.existingComments.delete(commentText);
    this.existingCommentIds.delete(commentText);
  }

  private async executeCommentDeletions(
    commentsToDelete: Promise<void>[],
  ): Promise<void> {
    const results = await this.performDeletions(commentsToDelete);
    this.logDeletionResults(results, commentsToDelete.length);
  }

  private async performDeletions(
    commentsToDelete: Promise<void>[],
  ): Promise<{ succeeded: number; failed: number }> {
    let succeeded = 0;
    let failed = 0;

    for (const deletePromise of commentsToDelete) {
      try {
        await deletePromise;
        succeeded++;
      } catch (error: unknown) {
        failed++;
        const message = error instanceof Error ? error.message : String(error);
        Log.warn('Failed to delete or resolve during comment cleanup', {
          error: message,
        });
      }
    }

    return { succeeded, failed };
  }

  private logDeletionResults(
    results: { succeeded: number; failed: number },
    totalComments: number,
  ): void {
    if (results.failed > 0) {
      Log.warn(
        `Deleted ${results.succeeded}/${totalComments} outdated comments, ${results.failed} failed`,
      );
    } else {
      Log.debug(`Deleted ${results.succeeded} outdated comments`);
    }
  }
}
