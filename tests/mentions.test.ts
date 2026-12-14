import { describe, expect, it } from 'vitest';
import { resolveMentions } from '../src/whatsapp/mentions.js';
import type { SyncedContactRecord } from '../src/types.js';

const member = (jid: string, displayName: string, pushName = ''): SyncedContactRecord => ({
  jid,
  phone: '',
  displayName,
  pushName,
  handle: '',
  groupJidsJson: '[]',
  syncedAt: '',
  updatedAt: '',
});

const MEMBERS = [
  member('919810565576@s.whatsapp.net', 'Meena Sharma'),
  member('116750448390234@lid', 'Meena Sharma'), // the same person by private id
  member('917906894917@s.whatsapp.net', '~Anushka'),
  member('918888888888@s.whatsapp.net', 'Rahul Verma'),
  member('917777777777@s.whatsapp.net', 'Rahul Khanna'),
  member('917288963925@s.whatsapp.net', '+91 72889 63925'),
];

describe('real WhatsApp tags', () => {
  it('turns @Name into a tag of the one group member it means', () => {
    expect(resolveMentions('@Meena Sharma please share the March sheet.', MEMBERS)).toEqual({
      text: '@919810565576 please share the March sheet.',
      mentions: ['919810565576@s.whatsapp.net'],
    });
    expect(resolveMentions('Thanks @meena, and @Anushka!', MEMBERS)).toEqual({
      text: 'Thanks @919810565576, and @917906894917!',
      mentions: ['919810565576@s.whatsapp.net', '917906894917@s.whatsapp.net'],
    });
  });

  it('leaves it as text when the name is unclear or not in the group', () => {
    expect(resolveMentions('@Rahul can you check?', MEMBERS)).toEqual({ text: '@Rahul can you check?', mentions: [] });
    expect(resolveMentions('@Rahul Khanna can you check?', MEMBERS).mentions).toEqual(['917777777777@s.whatsapp.net']);
    expect(resolveMentions('@Saad please pay', MEMBERS)).toEqual({ text: '@Saad please pay', mentions: [] });
    expect(resolveMentions('mail me at a@b.com', MEMBERS).mentions).toEqual([]);
  });

  it('never tags the Owner', () => {
    const withOwner = [...MEMBERS, member('919999999999@s.whatsapp.net', 'Anush')];
    expect(resolveMentions('@Anush hi', withOwner, ['919999999999@s.whatsapp.net'])).toEqual({ text: '@Anush hi', mentions: [] });
  });
});
