import { describe, expect, it } from 'vitest';
import {
  createSyncedPreferences,
  deserializePreferences,
  getSyncedPreferenceValues,
  mergeSyncedPreferences,
  serializePreferences,
} from './preferences.js';

describe('synced preferences', () => {
  it('serializes only synced account preferences', () => {
    const preferences = createSyncedPreferences(
      {
        timeFormat: '24h',
        firstDayOfWeek: 'sunday',
        defaultReminder: '30',
        defaultTimezone: 'Europe/Amsterdam',
      },
      {
        timeFormat: 10,
        firstDayOfWeek: 11,
        defaultReminder: 12,
        defaultTimezone: 13,
        dayStartHour: 14,
        dayEndHour: 15,
      },
      99,
    );

    const serialized = serializePreferences(preferences);
    const restored = deserializePreferences(serialized);

    expect(serialized).not.toContain('notificationSound');
    expect(getSyncedPreferenceValues(restored)).toEqual({
      timeFormat: '24h',
      firstDayOfWeek: 'sunday',
      defaultReminder: '30',
      defaultTimezone: 'Europe/Amsterdam',
      dateFormat: 'system',
      feedbackPromptFirstSeenAt: 0,
      feedbackPromptLastShownAt: 0,
      feedbackPromptOff: false,
      dayStartHour: 7,
      dayEndHour: 23,
      lastSeenReleaseNotes: '',
      tasksCompletedExpanded: false,
      tasksCancelledExpanded: false,
    });
    expect(restored.updatedAt).toBe(99);
  });

  it('reads a missing dismissal as unset, and a merge with a separate item that has one keeps it', () => {
    const seen = createSyncedPreferences({ lastSeenReleaseNotes: '0.5.24-beta' }, {}, 10);
    const legacy = deserializePreferences(JSON.stringify({
      schemaVersion: 1,
      updatedAt: 20,
      fields: { timeFormat: { value: '24h', updatedAt: 20 } },
    }));
    expect(legacy.fields.lastSeenReleaseNotes).toEqual({ value: '', updatedAt: 0 });
    for (const items of [[seen, legacy], [legacy, seen]]) {
      const merged = deserializePreferences(serializePreferences(mergeSyncedPreferences(items)));
      expect(merged.fields.lastSeenReleaseNotes).toEqual({ value: '0.5.24-beta', updatedAt: 10 });
      expect(merged.fields.timeFormat).toEqual({ value: '24h', updatedAt: 20 });
    }
    const next = createSyncedPreferences({ lastSeenReleaseNotes: '0.5.25-beta' }, {}, 30);
    expect(mergeSyncedPreferences([next, seen]).fields.lastSeenReleaseNotes).toEqual(next.fields.lastSeenReleaseNotes);
  });

  it('normalizes invalid remote values to safe defaults', () => {
    const restored = deserializePreferences(JSON.stringify({
      schemaVersion: 1,
      updatedAt: 20,
      fields: {
        timeFormat: { value: 'military', updatedAt: 1 },
        firstDayOfWeek: { value: 'friday', updatedAt: 2 },
        defaultReminder: { value: '999', updatedAt: 3 },
        defaultTimezone: { value: '', updatedAt: 4 },
      },
    }));

    expect(getSyncedPreferenceValues(restored)).toEqual({
      timeFormat: '12h',
      firstDayOfWeek: 'monday',
      defaultReminder: '15',
      defaultTimezone: 'UTC',
      dateFormat: 'system',
      feedbackPromptFirstSeenAt: 0,
      feedbackPromptLastShownAt: 0,
      feedbackPromptOff: false,
      dayStartHour: 7,
      dayEndHour: 23,
      lastSeenReleaseNotes: '',
      tasksCompletedExpanded: false,
      tasksCancelledExpanded: false,
    });
  });

  it.each(['DD/MM/YYYY', 'MM/DD/YYYY', 'DD.MM.YYYY', 'YYYY/MM/DD', 'YYYY-MM-DD', 'system'] as const)(
    'accepts %s as a synced date format',
    (dateFormat) => {
      const preferences = createSyncedPreferences({ dateFormat }, {}, 42);

      expect(getSyncedPreferenceValues(preferences).dateFormat).toBe(dateFormat);
    },
  );

  it('accepts valid day bounds and falls back when start is not before end', () => {
    const valid = createSyncedPreferences({ dayStartHour: 7, dayEndHour: 19 }, {}, 42);
    expect(getSyncedPreferenceValues(valid)).toMatchObject({ dayStartHour: 7, dayEndHour: 19 });

    const invalid = createSyncedPreferences({ dayStartHour: 22, dayEndHour: 6 }, {}, 42);
    expect(getSyncedPreferenceValues(invalid)).toMatchObject({ dayStartHour: 7, dayEndHour: 23 });
  });

  it('merges by newest timestamp per field', () => {
    const first = createSyncedPreferences(
      {
        timeFormat: '24h',
        firstDayOfWeek: 'monday',
        defaultReminder: '15',
        defaultTimezone: 'UTC',
      },
      {
        timeFormat: 10,
        firstDayOfWeek: 10,
        defaultReminder: 10,
        defaultTimezone: 1,
      },
      10,
    );
    const second = createSyncedPreferences(
      {
        timeFormat: '12h',
        firstDayOfWeek: 'sunday',
        defaultReminder: '60',
        defaultTimezone: 'Europe/Amsterdam',
      },
      {
        timeFormat: 5,
        firstDayOfWeek: 20,
        defaultReminder: 20,
        defaultTimezone: 20,
      },
      20,
    );

    expect(getSyncedPreferenceValues(mergeSyncedPreferences([first, second]))).toEqual({
      timeFormat: '24h',
      firstDayOfWeek: 'sunday',
      defaultReminder: '60',
      defaultTimezone: 'Europe/Amsterdam',
      dateFormat: 'system',
      feedbackPromptFirstSeenAt: 0,
      feedbackPromptLastShownAt: 0,
      feedbackPromptOff: false,
      dayStartHour: 7,
      dayEndHour: 23,
      lastSeenReleaseNotes: '',
      tasksCompletedExpanded: false,
      tasksCancelledExpanded: false,
    });
  });

  describe('feedback card state', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('keeps the feedback state when an older client rewrites another field', () => {
      const recorded = createSyncedPreferences(
        { feedbackPromptFirstSeenAt: 1 * DAY, feedbackPromptLastShownAt: 20 * DAY, feedbackPromptOff: true },
        {},
        20 * DAY,
      );
      const legacy = deserializePreferences(JSON.stringify({
        schemaVersion: 1,
        updatedAt: 30 * DAY,
        fields: { timeFormat: { value: '24h', updatedAt: 30 * DAY } },
      }));
      expect(legacy.fields.feedbackPromptOff).toEqual({ value: false, updatedAt: 0 });

      for (const items of [[recorded, legacy], [legacy, recorded]]) {
        const merged = getSyncedPreferenceValues(deserializePreferences(serializePreferences(mergeSyncedPreferences(items))));
        expect(merged).toMatchObject({
          timeFormat: '24h',
          feedbackPromptFirstSeenAt: 1 * DAY,
          feedbackPromptLastShownAt: 20 * DAY,
          feedbackPromptOff: true,
        });
      }
    });

    it('carries the last-shown time and a later opt-out across devices', () => {
      const phone = createSyncedPreferences({ feedbackPromptFirstSeenAt: DAY, feedbackPromptLastShownAt: 40 * DAY }, { feedbackPromptFirstSeenAt: DAY }, 40 * DAY);
      const laptop = createSyncedPreferences({ feedbackPromptFirstSeenAt: DAY, feedbackPromptOff: true }, { feedbackPromptFirstSeenAt: DAY }, 41 * DAY);
      const merged = getSyncedPreferenceValues(mergeSyncedPreferences([phone, laptop]));
      expect(merged).toMatchObject({ feedbackPromptLastShownAt: 40 * DAY, feedbackPromptOff: true });
    });

    it('treats invalid remote feedback values as unset', () => {
      const restored = deserializePreferences(JSON.stringify({
        schemaVersion: 1,
        updatedAt: 5,
        fields: {
          feedbackPromptFirstSeenAt: { value: -1, updatedAt: 5 },
          feedbackPromptLastShownAt: { value: 'soon', updatedAt: 5 },
          feedbackPromptOff: { value: 'yes', updatedAt: 5 },
        },
      }));
      expect(getSyncedPreferenceValues(restored)).toMatchObject({
        feedbackPromptFirstSeenAt: 0,
        feedbackPromptLastShownAt: 0,
        feedbackPromptOff: false,
      });
    });
  });

  it('syncs which Tasks sections are open, newest change per section', () => {
    const laptop = createSyncedPreferences({ tasksCompletedExpanded: true }, { tasksCompletedExpanded: 30, tasksCancelledExpanded: 0 }, 1);
    const phone = createSyncedPreferences({ tasksCompletedExpanded: false, tasksCancelledExpanded: true }, { tasksCompletedExpanded: 10, tasksCancelledExpanded: 40 }, 1);

    const merged = deserializePreferences(serializePreferences(mergeSyncedPreferences([laptop, phone])));

    expect(getSyncedPreferenceValues(merged)).toMatchObject({ tasksCompletedExpanded: true, tasksCancelledExpanded: true });
  });

  it('keeps open Tasks sections when an older app version rewrites the item without them', () => {
    const current = createSyncedPreferences({ tasksCompletedExpanded: true }, { tasksCompletedExpanded: 30 }, 1);
    // An older version only knows the original fields and saves a newer item without the section fields.
    const olderRewrite = deserializePreferences(JSON.stringify({
      schemaVersion: 1,
      updatedAt: 50,
      fields: { timeFormat: { value: '24h', updatedAt: 50 } },
    }));

    const merged = getSyncedPreferenceValues(mergeSyncedPreferences([current, olderRewrite]));

    expect(merged.tasksCompletedExpanded).toBe(true);
    expect(merged.timeFormat).toBe('24h');
  });

  it('ignores a section value that is not a boolean', () => {
    const restored = deserializePreferences(JSON.stringify({
      schemaVersion: 1,
      updatedAt: 5,
      fields: { tasksCompletedExpanded: { value: 'yes', updatedAt: 5 } },
    }));

    expect(getSyncedPreferenceValues(restored).tasksCompletedExpanded).toBe(false);
  });
});
