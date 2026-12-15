import { randomInt } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CODE_LENGTH = 5;
const CODE_PATTERN = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`, "i");
export const CODE_RULE = `A code is ${CODE_LENGTH} characters from ${ALPHABET}`;

// 36^5 is about 60 million codes. randomInt is uniform, so no code is more likely than another.
export function generateCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

// Codes are stored in lowercase. Returns undefined when the input is not a valid code.
export function parseCode(input: string): string | undefined {
  return CODE_PATTERN.test(input) ? input.toLowerCase() : undefined;
}
