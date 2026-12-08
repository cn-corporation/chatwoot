import axios from 'axios';
import { actions } from '../../draftMessages';
import types from '../../../mutation-types';

const commit = vi.fn();
global.axios = axios;
vi.mock('axios');

describe('#actions', () => {
  describe('#set', () => {
    it('sends correct actions', async () => {
      await actions.set(
        { commit, state: { records: {} } },
        { key: 'draft-32-REPLY', message: 'Hey how ' }
      );
      expect(commit.mock.calls).toEqual([
        [
          types.SET_DRAFT_MESSAGES,
          {
            key: 'draft-32-REPLY',
            message: 'Hey how ',
          },
        ],
      ]);
    });

    it('with an empty message removes an existing key', async () => {
      const state = { records: { 'draft-32-REPLY': 'x' } };
      await actions.set(
        { commit, state },
        { key: 'draft-32-REPLY', message: '' }
      );
      await actions.set(
        { commit, state },
        { key: 'draft-32-REPLY', message: '   ' }
      );
      expect(commit.mock.calls).toEqual([
        [types.REMOVE_DRAFT_MESSAGES, { key: 'draft-32-REPLY' }],
        [types.REMOVE_DRAFT_MESSAGES, { key: 'draft-32-REPLY' }],
      ]);
    });

    it('with an empty message and no stored key commits nothing', async () => {
      await actions.set(
        { commit, state: { records: {} } },
        { key: 'draft-32-REPLY', message: '' }
      );
      expect(commit.mock.calls).toEqual([]);
    });
  });

  describe('#delete', () => {
    it('commits REMOVE_DRAFT_MESSAGES', async () => {
      await actions.delete(
        { commit, state: { records: {} } },
        { key: 'draft-32-REPLY' }
      );
      expect(commit.mock.calls).toEqual([
        [types.REMOVE_DRAFT_MESSAGES, { key: 'draft-32-REPLY' }],
      ]);
    });
  });

  describe('#setReplyEditorMode', () => {
    it('sends correct actions', async () => {
      await actions.setReplyEditorMode(
        {
          commit,
          state: {
            draftMessages: {},
          },
        },
        { mode: 'reply' }
      );
      expect(commit.mock.calls).toEqual([
        [
          types.SET_REPLY_EDITOR_MODE,
          {
            mode: 'reply',
          },
        ],
      ]);
    });
  });
});
