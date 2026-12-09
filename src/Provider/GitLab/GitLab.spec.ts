jest.mock('../../Config', () => ({
  configs: {
    vcs: 'gitlab',
    gitlabProjectId: 1,
    gitlabMrIid: 1,
    gitlabHost: 'https://gitlab.example.com',
    gitlabToken: 'token',
    buildLogFile: [],
    output: 'build.json',
    removeOldComment: false,
    failOnWarnings: false,
    suppressRules: [],
  },
}));

import { GitLabDiscussion, IGitLabMRService } from './IGitLabMRService';
import {
  mockTouchDiff,
  touchFileError,
  touchFileWarning,
  untouchedError,
  untouchedWarning,
} from '../mockData';
import { MergeRequestDiffVersionsSchema, MergeRequestNoteSchema } from '@gitbeaker/core';
import type { ConfigArgument } from '../../Config';
import { VCSEngine } from '../CommonVCS/VCSEngine';
import { GitLabAdapter } from './GitLabAdapter';
import { AnalyzerBot } from '../../AnalyzerBot/AnalyzerBot';
import { LintItem } from '../../Parser';
import { Log } from '../../Logger';
import { GitLabMRService } from './GitLabMRService';

const mockCurrentUserId = 123456;

function gitbeakerHttpError(message: string, status: number): Error {
  return Object.assign(new Error(message), {
    cause: { response: { status } },
  });
}
const otherUserId = 999001;

const mockNotes = [
  {
    id: 1,
    author: { id: mockCurrentUserId },
    system: true,
    body: 'system message',
  },
  {
    id: 2,
    author: { id: mockCurrentUserId },
    system: false,
    body: 'existing comment',
  },
] as MergeRequestNoteSchema[];

const mockVersionId = 3425234;
const mockVersion = {
  id: mockVersionId,
} as MergeRequestDiffVersionsSchema;

class MrServiceMock implements IGitLabMRService {
  createMRDiscussion = jest.fn().mockResolvedValue(undefined);
  createNote = jest.fn().mockResolvedValue(undefined);
  deleteNote = jest.fn().mockResolvedValue(undefined);
  listAllDiscussions = jest.fn().mockResolvedValue([]);
  deleteBotAuthoredNotesInDiscussion = jest.fn().mockResolvedValue(undefined);
  resolveDiscussion = jest.fn().mockResolvedValue(undefined);
  diff = jest.fn().mockResolvedValue([mockTouchDiff]);
  getCurrentUserId = jest.fn().mockResolvedValue(mockCurrentUserId);
  getLatestVersion = jest.fn().mockResolvedValue(mockVersion);
  listAllNotes = jest.fn().mockResolvedValue(mockNotes);
}

const configs = {
  removeOldComment: false,
  failOnWarnings: false,
  suppressRules: [] as Array<string>,
} as ConfigArgument;

function commentForLint(item: LintItem) {
  const bot = new AnalyzerBot({ suppressRules: [], failOnWarnings: false });
  bot.analyze([item], [mockTouchDiff]);
  const comment = bot.comments[0];
  return {
    ...comment,
    key: `${comment.file}:${comment.line}:${comment.text}`,
  };
}

function botDiffNoteDiscussion(options: {
  discussionId: string;
  noteId: number;
  file: string;
  line: number | null;
  body: string;
  resolved?: boolean;
  resolvable?: boolean;
  extraNotes?: GitLabDiscussion['notes'];
}): GitLabDiscussion {
  const firstNote = {
    id: options.noteId,
    type: 'DiffNote',
    system: false,
    body: options.body,
    author: { id: mockCurrentUserId },
    position: {
      new_path: options.file,
      new_line: options.line === null ? null : options.line,
    },
    resolvable: options.resolvable ?? true,
    resolved: options.resolved ?? false,
  };
  return {
    id: options.discussionId,
    individual_note: false,
    resolvable: options.resolvable ?? true,
    resolved: options.resolved ?? false,
    notes: [firstNote, ...(options.extraNotes ?? [])],
  };
}

function createGitLab(service: IGitLabMRService, configs: ConfigArgument) {
  return new VCSEngine(configs, new AnalyzerBot(configs), new GitLabAdapter(service));
}

describe('VCS: GitLab', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return true when there is no error', async () => {
    const service = new MrServiceMock();
    const gitLab = createGitLab(service, configs);

    const result = await gitLab.report([
      touchFileWarning,
      untouchedError,
      untouchedWarning,
    ]);

    expect(result).toBe(true);
  });

  it('should return false when there is some error', async () => {
    const service = new MrServiceMock();
    const gitLab = createGitLab(service, configs);

    const result = await gitLab.report([
      touchFileError,
      touchFileWarning,
      untouchedError,
      untouchedWarning,
    ]);

    expect(result).toBe(false);
  });

  it('should not create duplicate comments and should create new unique comments', async () => {
    const service = new MrServiceMock();
    const errorComment = commentForLint(touchFileError);
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-error',
        noteId: 4,
        file: errorComment.file,
        line: errorComment.line,
        body: errorComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileError, touchFileWarning]);

    expect(service.createMRDiscussion).toHaveBeenCalledTimes(1);
    expect(service.createMRDiscussion).toHaveBeenCalledWith(
      mockVersion,
      warningComment.file,
      warningComment.line,
      warningComment.text,
    );
  });

  it('should not comment if there is no relevant lint issue', async () => {
    const service = new MrServiceMock();
    const gitLab = createGitLab(service, configs);

    await gitLab.report([untouchedError, untouchedWarning]);

    expect(service.createMRDiscussion).not.toHaveBeenCalled();
    expect(service.createNote).not.toHaveBeenCalled();
  });

  it('should not create comments that already exist', async () => {
    const service = new MrServiceMock();
    const gitLab = createGitLab(service, configs);

    const existingSummaryComment =
      '## CodeCoach reports 1 issue\n:rotating_light: 0 error\n:warning: 1 warning';
    service.listAllNotes.mockResolvedValue([
      {
        id: 1,
        author: { id: mockCurrentUserId },
        system: false,
        body: existingSummaryComment,
      },
    ]);

    await gitLab.report([touchFileWarning]);
    expect(service.createNote).not.toHaveBeenCalled();
  });

  it('should remove existing comments when removeOldComment is enabled', async () => {
    const service = new MrServiceMock();
    const configsWithRemoveOldComment = { ...configs, removeOldComment: true };
    const gitLab = createGitLab(service, configsWithRemoveOldComment);

    await gitLab.report([touchFileWarning]);

    expect(service.listAllNotes).toHaveBeenCalled();
    expect(service.listAllDiscussions).toHaveBeenCalled();
  });

  it('matches inline threads when GitLab strips trailing whitespace from the note body', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);
    const bodyWithoutTrailingWhitespace = warningComment.text.replace(/\s+$/, '');

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-trimmed-body',
        noteId: 15,
        file: warningComment.file,
        line: warningComment.line,
        body: bodyWithoutTrailingWhitespace,
      }),
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileWarning]);

    expect(service.createMRDiscussion).not.toHaveBeenCalled();
  });

  it('does not repost a finding that already has a bot thread at the same file and line', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-1',
        noteId: 10,
        file: warningComment.file,
        line: warningComment.line,
        body: warningComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.createMRDiscussion).not.toHaveBeenCalled();
  });

  it('does not repost a finding whose bot thread a person resolved', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-resolved',
        noteId: 11,
        file: warningComment.file,
        line: warningComment.line,
        body: warningComment.text,
        resolved: true,
      }),
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileWarning]);

    expect(service.createMRDiscussion).not.toHaveBeenCalled();
  });

  it('keeps the oldest of several bot threads with the same file, line and body and deletes the rest', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-newer',
        noteId: 30,
        file: warningComment.file,
        line: warningComment.line,
        body: warningComment.text,
      }),
      botDiffNoteDiscussion({
        discussionId: 'disc-oldest',
        noteId: 10,
        file: warningComment.file,
        line: warningComment.line,
        body: warningComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.deleteBotAuthoredNotesInDiscussion).toHaveBeenCalledTimes(1);
    expect(service.deleteBotAuthoredNotesInDiscussion).toHaveBeenCalledWith(
      'disc-newer',
      mockCurrentUserId,
    );
    expect(service.createMRDiscussion).not.toHaveBeenCalled();
  });

  it('same body at two different lines is two threads, not one', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);
    const errorComment = commentForLint(touchFileError);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-line-11',
        noteId: 5,
        file: errorComment.file,
        line: errorComment.line,
        body: errorComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileError, touchFileWarning]);

    expect(service.createMRDiscussion).toHaveBeenCalledTimes(1);
    expect(service.createMRDiscussion).toHaveBeenCalledWith(
      mockVersion,
      warningComment.file,
      warningComment.line,
      warningComment.text,
    );
  });

  it("deletes an outdated thread when every note in it is the bot's", async () => {
    const service = new MrServiceMock();
    const outdated = commentForLint(touchFileError);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-outdated',
        noteId: 40,
        file: outdated.file,
        line: outdated.line,
        body: outdated.text,
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.deleteBotAuthoredNotesInDiscussion).toHaveBeenCalledWith(
      'disc-outdated',
      mockCurrentUserId,
    );
    expect(service.resolveDiscussion).not.toHaveBeenCalled();
  });

  it('resolves an outdated thread that another user replied to and deletes no note in it', async () => {
    const service = new MrServiceMock();
    service.listAllNotes.mockResolvedValue([]);
    const outdated = commentForLint(touchFileError);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-replied',
        noteId: 50,
        file: outdated.file,
        line: outdated.line,
        body: outdated.text,
        extraNotes: [
          {
            id: 51,
            type: 'DiffNote',
            system: false,
            body: 'human reply',
            author: { id: otherUserId },
          },
        ],
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.resolveDiscussion).toHaveBeenCalledWith('disc-replied');
    expect(service.deleteBotAuthoredNotesInDiscussion).not.toHaveBeenCalled();
    expect(service.deleteNote).not.toHaveBeenCalled();
  });

  it('leaves an outdated thread that is already resolved and has replies untouched', async () => {
    const service = new MrServiceMock();
    const outdated = commentForLint(touchFileError);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-done',
        noteId: 60,
        file: outdated.file,
        line: outdated.line,
        body: outdated.text,
        resolved: true,
        extraNotes: [
          {
            id: 61,
            type: 'DiffNote',
            system: false,
            body: 'human reply',
            author: { id: otherUserId },
          },
        ],
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.resolveDiscussion).not.toHaveBeenCalled();
    expect(service.deleteBotAuthoredNotesInDiscussion).not.toHaveBeenCalled();
  });

  it('treats a thread whose position has no new line as outdated', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-null-line',
        noteId: 70,
        file: warningComment.file,
        line: null,
        body: warningComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.deleteBotAuthoredNotesInDiscussion).toHaveBeenCalledWith(
      'disc-null-line',
      mockCurrentUserId,
    );
    expect(service.createMRDiscussion).toHaveBeenCalledTimes(1);
  });

  it('never deletes a note authored by another user', async () => {
    const service = new MrServiceMock();
    service.listAllNotes.mockResolvedValue([]);
    const outdated = commentForLint(touchFileError);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-human',
        noteId: 80,
        file: outdated.file,
        line: outdated.line,
        body: outdated.text,
        extraNotes: [
          {
            id: 81,
            type: 'DiffNote',
            system: false,
            body: 'human reply',
            author: { id: otherUserId },
          },
        ],
      }),
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.deleteNote).not.toHaveBeenCalled();
    expect(service.deleteBotAuthoredNotesInDiscussion).not.toHaveBeenCalled();
  });

  it('ignores threads started by another user and individual notes', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);

    service.listAllDiscussions.mockResolvedValue([
      {
        id: 'disc-other-user',
        individual_note: false,
        notes: [
          {
            id: 90,
            type: 'DiffNote',
            system: false,
            body: warningComment.text,
            author: { id: otherUserId },
            position: {
              new_path: warningComment.file,
              new_line: warningComment.line,
            },
          },
        ],
      },
      {
        id: 'disc-individual',
        individual_note: true,
        notes: [
          {
            id: 91,
            type: 'DiffNote',
            system: false,
            body: warningComment.text,
            author: { id: mockCurrentUserId },
            position: {
              new_path: warningComment.file,
              new_line: warningComment.line,
            },
          },
        ],
      },
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileWarning]);

    expect(service.createMRDiscussion).toHaveBeenCalledTimes(1);
  });

  it('does not treat inline notes as summary notes', async () => {
    const service = new MrServiceMock();
    const warningComment = commentForLint(touchFileWarning);
    const existingSummaryComment =
      '## CodeCoach reports 1 issue\n:rotating_light: 0 error\n:warning: 1 warning';

    service.listAllNotes.mockResolvedValue([
      {
        id: 100,
        author: { id: mockCurrentUserId },
        system: false,
        type: 'DiffNote',
        body: warningComment.text,
      },
      {
        id: 101,
        author: { id: mockCurrentUserId },
        system: false,
        body: existingSummaryComment,
      },
    ]);

    service.listAllDiscussions.mockResolvedValue([
      botDiffNoteDiscussion({
        discussionId: 'disc-inline',
        noteId: 100,
        file: warningComment.file,
        line: warningComment.line,
        body: warningComment.text,
      }),
    ]);

    const gitLab = createGitLab(service, configs);
    await gitLab.report([touchFileWarning]);

    expect(service.createNote).not.toHaveBeenCalled();
    expect(service.createMRDiscussion).not.toHaveBeenCalled();
  });

  it('logs id and status and counts a failure when a delete returns 403', async () => {
    const warnSpy = jest.spyOn(Log, 'warn').mockImplementation();
    const mrService = new GitLabMRService();
    ((mrService as unknown) as {
      api: { MergeRequestNotes: { remove: jest.Mock } };
    }).api = {
      MergeRequestNotes: {
        remove: jest.fn().mockRejectedValue(gitbeakerHttpError('Forbidden', 403)),
      },
    };

    await expect(mrService.deleteNote(403)).rejects.toThrow('Forbidden');
    const warnCalls = (warnSpy as jest.Mock).mock.calls as unknown[][];
    const deleteWarn = warnCalls.find((call) => call[0] === 'Failed to delete note 403');
    expect(deleteWarn?.[1]).toMatchObject({ status: 403 });

    const service = new MrServiceMock();
    service.deleteNote.mockRejectedValueOnce(gitbeakerHttpError('Forbidden', 403));
    service.listAllNotes.mockResolvedValue([
      {
        id: 403,
        author: { id: mockCurrentUserId },
        system: false,
        body: 'stale summary',
      },
    ]);

    const gitLab = createGitLab(service, { ...configs, removeOldComment: true });
    await gitLab.report([touchFileWarning]);

    expect(service.deleteNote).toHaveBeenCalledWith(403);
    warnSpy.mockRestore();
  });

  it('skips with a warning when a delete or resolve returns 404', async () => {
    const warnSpy = jest.spyOn(Log, 'warn').mockImplementation();
    const warnCalls = () => (warnSpy as jest.Mock).mock.calls as unknown[][];

    const resolveService = new GitLabMRService();
    ((resolveService as unknown) as {
      api: { MergeRequestDiscussions: { resolve: jest.Mock } };
    }).api = {
      MergeRequestDiscussions: {
        resolve: jest.fn().mockRejectedValue(gitbeakerHttpError('Not Found', 404)),
      },
    };
    await resolveService.resolveDiscussion('disc-missing-resolve');
    const resolveWarn = warnCalls().find(
      (call) => call[0] === 'Discussion disc-missing-resolve not found, skipping resolve',
    );
    expect(resolveWarn?.[1]).toMatchObject({ status: 404 });

    const showService = new GitLabMRService();
    ((showService as unknown) as {
      api: { MergeRequestDiscussions: { show: jest.Mock } };
    }).api = {
      MergeRequestDiscussions: {
        show: jest.fn().mockRejectedValue(gitbeakerHttpError('Not Found', 404)),
      },
    };
    await showService.deleteBotAuthoredNotesInDiscussion(
      'disc-missing-show',
      mockCurrentUserId,
    );
    const showWarn = warnCalls().find((call) =>
      String(call[0]).includes('disc-missing-show not found, skipping deletion'),
    );
    expect(showWarn?.[1]).toMatchObject({ status: 404 });

    const deleteService = new GitLabMRService();
    ((deleteService as unknown) as {
      api: { MergeRequestNotes: { remove: jest.Mock } };
    }).api = {
      MergeRequestNotes: {
        remove: jest.fn().mockRejectedValue(gitbeakerHttpError('Not Found', 404)),
      },
    };
    await deleteService.deleteNote(4041);
    const noteWarn = warnCalls().find(
      (call) => call[0] === 'Note 4041 not found, skipping deletion',
    );
    expect(noteWarn?.[1]).toMatchObject({ status: 404 });

    warnSpy.mockRestore();
  });

  describe('Error Handling for Comment Deletion', () => {
    it('should handle 404 errors gracefully when deleting notes', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      service.deleteNote.mockRejectedValueOnce(gitbeakerHttpError('Not Found', 404));

      service.listAllNotes.mockResolvedValue([
        {
          id: 999,
          author: { id: mockCurrentUserId },
          system: false,
          body: 'outdated comment',
        },
      ]);

      const gitLab = createGitLab(service, configsWithRemoveOldComment);

      await expect(gitLab.report([touchFileWarning])).resolves.toBe(true);
      expect(service.deleteNote).toHaveBeenCalled();
    });

    it('should handle 404 errors gracefully when deleting discussions', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      const outdated = commentForLint(touchFileError);
      service.listAllDiscussions.mockResolvedValue([
        botDiffNoteDiscussion({
          discussionId: 'discussion-123',
          noteId: 456,
          file: outdated.file,
          line: outdated.line,
          body: outdated.text,
        }),
      ]);

      const gitLab = createGitLab(service, configsWithRemoveOldComment);

      await expect(gitLab.report([touchFileWarning])).resolves.toBe(true);
      expect(service.deleteBotAuthoredNotesInDiscussion).toHaveBeenCalledWith(
        'discussion-123',
        mockCurrentUserId,
      );
    });

    it('should continue processing when some comment deletions fail', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      service.listAllNotes.mockResolvedValue([
        {
          id: 100,
          author: { id: mockCurrentUserId },
          system: false,
          body: 'comment that will fail',
        },
        {
          id: 200,
          author: { id: mockCurrentUserId },
          system: false,
          body: 'comment that will succeed',
        },
      ]);

      service.deleteNote
        .mockRejectedValueOnce(gitbeakerHttpError('Not Found', 404))
        .mockResolvedValueOnce(undefined);

      const gitLab = createGitLab(service, configsWithRemoveOldComment);

      await expect(gitLab.report([touchFileWarning])).resolves.toBe(true);
      expect(service.deleteNote).toHaveBeenCalledTimes(2);
    });

    it('should handle invalid comment IDs gracefully', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      service.listAllNotes.mockResolvedValue([
        {
          id: null,
          author: { id: mockCurrentUserId },
          system: false,
          body: 'comment with null id',
        },
        {
          id: 'invalid-string-id',
          author: { id: mockCurrentUserId },
          system: false,
          body: 'comment with string id',
        },
      ]);

      const gitLab = createGitLab(service, configsWithRemoveOldComment);

      await expect(gitLab.report([touchFileWarning])).resolves.toBe(true);
      expect(service.deleteNote).not.toHaveBeenCalled();
    });

    it('should handle discussion deletion with 404 errors on individual notes', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      const outdated = commentForLint(touchFileError);
      service.listAllDiscussions.mockResolvedValue([
        botDiffNoteDiscussion({
          discussionId: 'discussion-456',
          noteId: 10,
          file: outdated.file,
          line: outdated.line,
          body: outdated.text,
        }),
      ]);

      service.deleteBotAuthoredNotesInDiscussion.mockRejectedValueOnce(
        gitbeakerHttpError('Not Found', 404),
      );

      const gitLab = createGitLab(service, configsWithRemoveOldComment);

      await expect(gitLab.report([touchFileWarning])).resolves.toBe(true);
    });

    it('should log appropriate warnings for failed deletions', async () => {
      const service = new MrServiceMock();
      const configsWithRemoveOldComment = { ...configs, removeOldComment: true };

      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

      service.deleteNote.mockRejectedValueOnce(gitbeakerHttpError('Not Found', 404));

      service.listAllNotes.mockResolvedValue([
        {
          id: 123,
          author: { id: mockCurrentUserId },
          system: false,
          body: 'comment to delete',
        },
      ]);

      const gitLab = createGitLab(service, configsWithRemoveOldComment);
      await gitLab.report([touchFileWarning]);

      consoleSpy.mockRestore();
    });
  });

  describe('when failOnWarnings is true', () => {
    const warningConfigs = { ...configs, failOnWarnings: true };

    it('should return true when there is no error or warning', async () => {
      const service = new MrServiceMock();
      const gitLab = createGitLab(service, warningConfigs);

      const result = await gitLab.report([untouchedError, untouchedWarning]);
      expect(result).toBe(true);
    });

    it('should return false when there is some error', async () => {
      const service = new MrServiceMock();
      const gitLab = createGitLab(service, warningConfigs);

      const result = await gitLab.report([
        touchFileError,
        untouchedError,
        untouchedWarning,
      ]);
      expect(result).toBe(false);
    });

    it('should return false when there is some warnings', async () => {
      const service = new MrServiceMock();
      const gitLab = createGitLab(service, warningConfigs);

      const result = await gitLab.report([
        touchFileWarning,
        untouchedError,
        untouchedWarning,
      ]);
      expect(result).toBe(false);
    });
  });
});
