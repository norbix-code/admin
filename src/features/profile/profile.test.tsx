// @vitest-environment jsdom
// "Profile saved." must stay on screen until the user edits again. A save makes
// the saved values the form's new baseline (form.initialize) and the profile is
// read again; neither is an edit by the user, so neither may clear the message.
//
// The data hooks are mocked (RTK Query cannot fetch under jsdom here), with the
// two things of the real ones that matter: the mutation keeps isSuccess until
// reset(), and a save is followed by a new record from the server.
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';

interface GeneralInfo {
  firstName: string;
  lastName: string;
  primaryEmail: string;
  phone: string;
  blockAllMarketingMessages: boolean;
}

const server = vi.hoisted(() => ({
  generalInfo: {} as unknown,
  refetch: () => {},
  fail: false,
}));

vi.mock('@/app/hooks', () => ({ useAppSelector: () => 'usr_1' }));

vi.mock('@/services/norbix', () => ({
  useGetUserQuery: () => {
    const [data, setData] = useState({
      user: { id: 'usr_1', generalInfo: server.generalInfo },
    });
    server.refetch = () =>
      setData({
        user: {
          id: 'usr_1',
          generalInfo: { ...(server.generalInfo as object) },
        },
      });
    return { data, isLoading: false, isError: false };
  },
  useUpdateUserMutation: () => {
    const [status, setStatus] = useState('idle');
    const update = (body: { userGeneralInfo: GeneralInfo }) => ({
      unwrap: async () => {
        setStatus('pending');
        await Promise.resolve();
        if (server.fail) {
          setStatus('error');
          throw new Error('refused');
        }
        server.generalInfo = body.userGeneralInfo;
        setStatus('success');
      },
    });
    return [
      update,
      {
        isLoading: status === 'pending',
        isSuccess: status === 'success',
        isError: status === 'error',
        reset: () => setStatus('idle'),
      },
    ];
  },
}));

const { Profile } = await import('./profile');

const SAVED = 'Profile saved.';
const FAILED = 'Could not save profile. Please retry.';
const saveButton = () =>
  screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = async () => {
  await act(async () => {
    fireEvent.click(saveButton());
  });
};

beforeEach(() => {
  server.fail = false;
  server.generalInfo = {
    firstName: 'Grace',
    lastName: 'Hopper',
    primaryEmail: 'grace@example.com',
    phone: '',
    blockAllMarketingMessages: false,
  };
});
afterEach(cleanup);

describe('the profile form', () => {
  it('keeps "Profile saved." after the save and after the profile is read again', async () => {
    render(<Profile />);
    type('First name', 'Ada');
    await save();

    // The save is over: nothing left to save.
    expect(saveButton().disabled).toBe(true);
    expect(screen.queryByText(SAVED)).not.toBeNull();

    await act(async () => server.refetch());
    expect(screen.queryByText(SAVED)).not.toBeNull();
  });

  it('clears "Profile saved." when the user edits again', async () => {
    render(<Profile />);
    type('First name', 'Ada');
    await save();
    type('Last name', 'Lovelace');
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it('keeps a refusal until the user edits again', async () => {
    server.fail = true;
    render(<Profile />);
    type('First name', 'Ada');
    await save();
    expect(screen.queryByText(FAILED)).not.toBeNull();
    type('First name', 'Ada M.');
    expect(screen.queryByText(FAILED)).toBeNull();
  });
});
