import { randomInt } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CODE_LENGTH = 5;
const CODE_PATTERN = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`, "i");
export const CODE_RULE = `A code is ${CODE_LENGTH} characters from ${ALPHABET}`;

// 36^5 is about 60 million codes, all equally likely.
export function generateCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

// Returns the code in lowercase, as it is stored, or undefined when it is not valid.
export function parseCode(input: string): string | undefined {
  return CODE_PATTERN.test(input) ? input.toLowerCase() : undefined;
}
