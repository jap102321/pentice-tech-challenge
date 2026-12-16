export const CHANNELS = ["sms", "email"] as const;
export type Channel = (typeof CHANNELS)[number];

export interface Contact {
  readonly channel: Channel;
  readonly address: string;
}

const PATTERNS: Record<Channel, RegExp> = {
  email: /^[^@\s]+@[^@\s]+$/,
  sms: /^\+[1-9]\d{6,14}$/, // E.164
};
export const CONTACT_RULE =
  'A guest contact is channel "email" with an address like ana@example.com, or channel "sms" with a number like +573001234567';

// Takes the old form too, a plain string: with an "@" it is an email, without it an SMS number. Checks nothing.
export function toContact(guest: string | Contact): Contact {
  if (typeof guest === "string") return toContact({ channel: guest.includes("@") ? "email" : "sms", address: guest });
  const { channel, address } = guest;
  return { channel, address: channel === "email" ? address.toLowerCase() : address };
}

// Returns the contact as it is stored, or undefined when it is not valid.
export function parseContact(guest: string | Contact): Contact | undefined {
  const contact = toContact(guest);
  return isValid(contact) ? contact : undefined;
}

export const sameContact = (a: Contact, b: Contact) => a.channel === b.channel && a.address === b.address;

// "ana@example.com" -> "a***@example.com", "+573001234567" -> "+57***67".
export function maskContact(contact: Contact): Contact {
  const { channel, address } = contact;
  // An address from an old store file can be anything, even too short for the rules below.
  if (!isValid(contact)) return { channel, address: `${address.slice(0, 1)}***` };
  if (channel === "email") return { channel, address: `${address[0]}***${address.slice(address.indexOf("@"))}` };
  return { channel, address: `${address.slice(0, 3)}***${address.slice(-2)}` };
}

const isValid = ({ channel, address }: Contact) => PATTERNS[channel].test(address);
