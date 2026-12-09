import { Diff } from '../../Git/@types/PatchTypes';
import { getPatch } from '../../Git/utils/patchProcessor';
import { GitLabDiscussion, IGitLabMRService } from './IGitLabMRService';
import {
  MergeRequestNoteSchema,
  MergeRequestDiffVersionsSchema,
  DiscussionNotePositionOptions,
} from '@gitbeaker/core';
import * as Resources from '@gitbeaker/core';
import { Gitlab } from '@gitbeaker/rest';

import { configs } from '../../Config';
import { Log } from '../../Logger';

function httpStatusFromGitbeakerError(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('cause' in error)) {
    return undefined;
  }
  const cause = (error as { cause?: { response?: { status?: number } } }).cause;
  return cause?.response?.status;
}

function isNotFoundGitbeakerError(error: unknown): boolean {
  return httpStatusFromGitbeakerError(error) === 404;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GitLabMRService implements IGitLabMRService {
  private readonly projectId: number;
  private readonly mrIid: number;
  private readonly api: Resources.Gitlab;

  constructor() {
    this.projectId = configs.gitlabProjectId;
    this.mrIid = configs.gitlabMrIid;

    this.api = new Gitlab({
      host: configs.gitlabHost,
      token: configs.gitlabToken,
    });
  }

  // https://docs.gitlab.com/ee/api/discussions.html#create-new-merge-request-thread
  async createMRDiscussion(
    latestVersion: MergeRequestDiffVersionsSchema,
    file: string,
    line: number,
    body: string,
  ): Promise<void> {
    const position: DiscussionNotePositionOptions = {
      positionType: 'text',
      baseSha: latestVersion.base_commit_sha,
      startSha: latestVersion.start_commit_sha,
      headSha: latestVersion.head_commit_sha,
      oldPath: file,
      newPath: file,
      newLine: line.toString(),
    };

    await this.api.MergeRequestDiscussions.create(this.projectId, this.mrIid, body, {
      position,
    });
  }

  async getCurrentUserId(): Promise<number> {
    const user = await this.api.Users.showCurrentUser();
    return user.id;
  }

  async listAllNotes(): Promise<MergeRequestNoteSchema[]> {
    return await this.api.MergeRequestNotes.all(this.projectId, this.mrIid);
  }

  async deleteNote(noteId: number): Promise<void> {
    await this.deleteNoteWithErrorHandling(noteId);
  }

  private async deleteNoteWithErrorHandling(noteId: number): Promise<void> {
    try {
      await this.api.MergeRequestNotes.remove(this.projectId, this.mrIid, noteId);
    } catch (error: unknown) {
      if (isNotFoundGitbeakerError(error)) {
        Log.warn(`Note ${noteId} not found, skipping deletion`, {
          status: 404,
        });
        return;
      }
      Log.warn(`Failed to delete note ${noteId}`, {
        status: httpStatusFromGitbeakerError(error),
        error: errorMessage(error),
      });
      throw error;
    }
  }

  async listAllDiscussions(): Promise<GitLabDiscussion[]> {
    return (await this.api.MergeRequestDiscussions.all(
      this.projectId,
      this.mrIid,
    )) as GitLabDiscussion[];
  }

  async deleteBotAuthoredNotesInDiscussion(
    discussionId: string,
    botUserId: number,
  ): Promise<void> {
    const discussion = await this.getDiscussionOrSkipOnNotFound(discussionId, 'deletion');
    if (!discussion?.notes?.length) {
      return;
    }

    for (const note of discussion.notes) {
      if (note.author.id === botUserId) {
        await this.deleteNoteWithErrorHandling(note.id);
      }
    }
  }

  async resolveDiscussion(discussionId: string): Promise<void> {
    try {
      await this.api.MergeRequestDiscussions.resolve(
        this.projectId,
        this.mrIid,
        discussionId,
        true,
      );
    } catch (error: unknown) {
      if (isNotFoundGitbeakerError(error)) {
        Log.warn(`Discussion ${discussionId} not found, skipping resolve`, {
          status: 404,
        });
        return;
      }
      Log.warn(`Failed to resolve discussion ${discussionId}`, {
        status: httpStatusFromGitbeakerError(error),
        error: errorMessage(error),
      });
      throw error;
    }
  }

  private async getDiscussionOrSkipOnNotFound(
    discussionId: string,
    action: 'deletion' | 'resolve',
  ): Promise<GitLabDiscussion | undefined> {
    try {
      return (await this.api.MergeRequestDiscussions.show(
        this.projectId,
        this.mrIid,
        discussionId,
      )) as GitLabDiscussion;
    } catch (error: unknown) {
      if (this.logDiscussionShowNotFound(discussionId, action, error)) {
        return undefined;
      }
      Log.warn(`Failed to show discussion ${discussionId}`, {
        status: httpStatusFromGitbeakerError(error),
        error: errorMessage(error),
      });
      throw error;
    }
  }

  private logDiscussionShowNotFound(
    discussionId: string,
    action: 'deletion' | 'resolve',
    error: unknown,
  ): boolean {
    if (!isNotFoundGitbeakerError(error)) {
      return false;
    }
    const verb = action === 'deletion' ? 'skipping deletion' : 'skipping resolve';
    Log.warn(`Discussion ${discussionId} not found, ${verb}`, {
      status: 404,
    });
    return true;
  }

  // github can do someone fancy shit here we cant
  async createNote(note: string): Promise<void> {
    await this.api.MergeRequestNotes.create(this.projectId, this.mrIid, note);
  }

  async diff(): Promise<Diff[]> {
    const changes = await this.api.MergeRequests.allDiffs(this.projectId, this.mrIid);

    if (!changes) {
      return [];
    } else {
      return changes.map((d: { new_path: string; diff: string }) => ({
        file: d.new_path,
        patch: getPatch(d.diff),
      }));
    }
  }

  async getLatestVersion(): Promise<MergeRequestDiffVersionsSchema> {
    const versions = await this.api.MergeRequests.allDiffVersions(
      this.projectId,
      this.mrIid,
    );
    const collected = versions.filter((v: { state: string }) => v.state === 'collected');

    if (collected.length === 0) {
      Log.warn(
        'No collected version in this MR, will use SHA from the latest commit instead.',
      );
      return versions[0];
    }

    return collected[0];
  }
}
